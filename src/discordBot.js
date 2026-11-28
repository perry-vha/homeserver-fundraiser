const {
  getAllSettings,
  getEffectiveActiveYear,
  getLocalDateString,
  createDonation
} = require('./db');
const {
  getConfiguredPaymentMethods,
  buildPaymentUrls,
  parsePresetAmounts,
  generateQrPngBuffer
} = require('./payments');
const { createRateLimiter } = require('./auth');
const {
  DISCORD_API_BASE,
  escapeDiscordMarkdown,
  isValidDiscordBotToken,
  hasValidBotConfig,
  buildPinnedEmbed,
  notifyAdminPendingPledge
} = require('./discord');
const { sendAdminAlert } = require('./notify');

const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const INTERACTION_TIMEOUT_MS = 8000;
const FATAL_CLOSE_CODES = new Map([
  [4004, 'Invalid Discord Bot Token (authentication failed)'],
  [4010, 'Invalid Discord gateway shard'],
  [4011, 'Discord gateway sharding required'],
  [4012, 'Invalid Discord gateway API version'],
  [4013, 'Invalid Discord gateway intents'],
  [4014, 'Disallowed Discord gateway intents']
]);
const RESET_SESSION_CLOSE_CODES = new Set([4007, 4009]);

function formatMoney(amount, symbol = '$') {
  const num = Number(amount) || 0;
  return `${symbol}${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

/**
 * Parses user-typed monetary amounts from both US ("1,250.50") and EU ("25,50" / "1.250,50") locales.
 */
function parseUserAmount(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^[^\d.-]+/, '')
    .replace(/[^0-9.,-]/g, '');
  if (!cleaned) return '';
  const lastDot = cleaned.lastIndexOf('.');
  const lastComma = cleaned.lastIndexOf(',');
  if (lastComma > lastDot && lastComma >= cleaned.length - 3) {
    return cleaned.replace(/\./g, '').replace(',', '.');
  }
  return cleaned.replace(/,/g, '');
}

function getDiscordDisplayName(interaction) {
  const memberNick = interaction?.member?.nick;
  const user = interaction?.member?.user || interaction?.user;
  return String(memberNick || user?.global_name || user?.username || '').trim().slice(0, 100);
}

function getDiscordUserId(interaction) {
  const user = interaction?.member?.user || interaction?.user;
  return String(user?.id || '');
}

function extractModalValues(interaction) {
  const values = {};
  const rows = Array.isArray(interaction?.data?.components) ? interaction.data.components : [];
  for (const row of rows) {
    const comps = Array.isArray(row?.components) ? row.components : [];
    for (const comp of comps) {
      if (comp?.custom_id) {
        values[comp.custom_id] = String(comp.value ?? '');
      }
    }
  }
  return values;
}

async function buildChipInReplyPayload(settings, dashboardData, { methodId = '', amount = 0 } = {}) {
  const methods = getConfiguredPaymentMethods(settings);
  if (settings.payments_enabled === '0' || methods.length === 0) {
    return {
      data: {
        flags: 64,
        content: 'Direct contributions are currently disabled or no payment methods are configured.'
      },
      qrPngBuffer: null
    };
  }

  const sym = dashboardData?.currency_symbol || settings.currency_symbol || '$';
  const currencyCode = dashboardData?.currency_code || settings.currency_code || 'USD';
  const year = dashboardData?.selected_year || getEffectiveActiveYear(settings);
  const appTitle = dashboardData?.app_title || settings.app_title || 'Homeserver Fundraiser';
  const note = `${appTitle} ${year}`.trim();
  const presets = parsePresetAmounts(settings.preset_amounts_json);

  const method = methods.find((m) => m.id === methodId) || methods[0];
  const parsedAmount = Number(amount);
  const selectedAmount =
    Number.isFinite(parsedAmount) && parsedAmount > 0 && parsedAmount <= 1000000
      ? Math.round(parsedAmount * 100) / 100
      : presets[1] || presets[0] || 25;

  const urls = buildPaymentUrls(method, {
    amount: selectedAmount,
    currencyCode,
    note
  });
  const qrPngBuffer = await generateQrPngBuffer(urls.qrValue);

  const amountCandidates = [];
  const perkItems =
    dashboardData?.perks?.enabled && Array.isArray(dashboardData.perks.items)
      ? dashboardData.perks.items
      : [];
  for (const tier of perkItems) {
    amountCandidates.push({
      amount: tier.amount,
      label: `${formatMoney(tier.amount, sym)} — ${tier.title}`,
      description: tier.description || 'Unlock supporter perk'
    });
  }
  for (const p of presets) {
    amountCandidates.push({
      amount: p,
      label: formatMoney(p, sym),
      description: 'Preset contribution amount'
    });
  }
  if (dashboardData?.fair_share?.yearly_per_user > 0) {
    amountCandidates.push({
      amount: dashboardData.fair_share.yearly_per_user,
      label: `${formatMoney(dashboardData.fair_share.yearly_per_user, sym)} — Fair share`,
      description: `Split evenly across ${dashboardData.fair_share.users} users`
    });
  }
  if (dashboardData?.remaining > 0 && dashboardData.remaining <= 10000) {
    amountCandidates.push({
      amount: dashboardData.remaining,
      label: `${formatMoney(dashboardData.remaining, sym)} — Cover remaining`,
      description: 'Finish the yearly goal'
    });
  }
  amountCandidates.push({
    amount: selectedAmount,
    label: `${formatMoney(selectedAmount, sym)} (Selected)`,
    description: 'Current selected amount'
  });

  const seenValues = new Set();
  const amountOptions = [];
  for (const item of amountCandidates) {
    const valNum = Math.round(Number(item.amount) * 100) / 100;
    if (!Number.isFinite(valNum) || valNum <= 0) continue;
    const valStr = valNum.toFixed(2);
    if (seenValues.has(valStr)) continue;
    seenValues.add(valStr);
    amountOptions.push({
      label: item.label.slice(0, 100),
      value: valStr,
      description: item.description.slice(0, 100),
      default: valStr === selectedAmount.toFixed(2)
    });
    if (amountOptions.length >= 25) break;
  }

  const components = [
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `hs_sel_amt:${method.id}`,
          placeholder: 'Choose an amount',
          options: amountOptions
        }
      ]
    }
  ];

  if (methods.length > 1) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `hs_sel_method:${selectedAmount.toFixed(2)}`,
          placeholder: 'Choose a payment method',
          options: methods.slice(0, 25).map((m) => ({
            label: m.label.slice(0, 100),
            value: m.id,
            description: m.handle.slice(0, 100),
            default: m.id === method.id
          }))
        }
      ]
    });
  }

  const actionButtons = [];
  if (method.supports_link && urls.url) {
    const payLabel = method.supports_amount
      ? `Pay ${formatMoney(selectedAmount, sym)} with ${method.label}`
      : `Pay with ${method.label}`;
    actionButtons.push({
      type: 2,
      style: 5,
      label: payLabel.slice(0, 80),
      url: urls.url
    });
  }
  actionButtons.push({
    type: 2,
    style: 3,
    custom_id: `hs_pledge_open:${method.id}:${selectedAmount.toFixed(2)}`,
    label: 'I sent it — Log my gift',
    emoji: { name: '🧾' }
  });
  components.push({ type: 1, components: actionButtons });

  const descLines = [
    `**Amount:** ${formatMoney(selectedAmount, sym)} · **Method:** ${escapeDiscordMarkdown(method.label)}`,
    `**Send to:** \`${method.handle.replace(/`/g, '')}\``
  ];
  if (method.hint) descLines.push(method.hint);
  if (perkItems.length > 0) {
    const unlockedPerks = perkItems.filter((t) => selectedAmount >= Number(t.amount));
    if (unlockedPerks.length > 0) {
      descLines.push(`🎁 **Unlocks:** ${unlockedPerks.map((t) => escapeDiscordMarkdown(t.title)).join(', ')}`);
    }
  }
  if (dashboardData?.fair_share) {
    descLines.push(
      `💡 *Fair share (${dashboardData.fair_share.users} users): ~${formatMoney(dashboardData.fair_share.yearly_per_user, sym)}/yr*`
    );
  }
  const contributeNote = String(settings.discord_contribute_note || '').trim();
  if (contributeNote) {
    descLines.push(`_${escapeDiscordMarkdown(contributeNote)}_`);
  }

  const embed = {
    title: `💚 Chip in to ${appTitle} (${year})`.slice(0, 256),
    description: descLines.join('\n'),
    color: 0x1e4d3b,
    footer: {
      text: "Only you can see this message · Click 'I sent it' after paying to log your gift."
    }
  };
  if (qrPngBuffer) {
    embed.image = { url: 'attachment://payment-qr.png' };
  }

  return {
    data: {
      flags: 64,
      embeds: [embed],
      components,
      attachments: qrPngBuffer
        ? [{ id: 0, filename: 'payment-qr.png', description: 'Payment QR code' }]
        : []
    },
    qrPngBuffer
  };
}

function buildPledgeModalPayload(settings, { methodId = '', amount = '', defaultName = '' } = {}) {
  const year = getEffectiveActiveYear(settings);
  const methods = getConfiguredPaymentMethods(settings);
  const matchedMethod = methods.find((m) => m.id === methodId);
  const methodLabel = matchedMethod ? matchedMethod.label : '';

  const nameInput = {
    type: 4,
    custom_id: 'donor_name',
    label: 'Your name',
    style: 1,
    required: true,
    max_length: 100,
    placeholder: 'e.g. Alex'
  };
  if (defaultName) nameInput.value = String(defaultName).slice(0, 100);

  const amountInput = {
    type: 4,
    custom_id: 'amount',
    label: 'Amount sent',
    style: 1,
    required: true,
    max_length: 20,
    placeholder: 'e.g. 25.00'
  };
  if (amount) amountInput.value = String(amount).slice(0, 20);

  const methodInput = {
    type: 4,
    custom_id: 'payment_method',
    label: 'Payment method used',
    style: 1,
    required: false,
    max_length: 40,
    placeholder: 'Venmo, PayPal, Zelle, Cash App...'
  };
  if (methodLabel) methodInput.value = methodLabel.slice(0, 40);

  return {
    type: 9,
    data: {
      custom_id: 'hs_pledge_submit',
      title: `Log Your Gift (${year})`.slice(0, 45),
      components: [
        { type: 1, components: [nameInput] },
        { type: 1, components: [amountInput] },
        { type: 1, components: [methodInput] },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'note',
              label: 'Note (optional)',
              style: 1,
              required: false,
              max_length: 280,
              placeholder: 'e.g. Thanks for keeping Plex running!'
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'anonymous',
              label: 'Hide my name publicly? (yes / no)',
              style: 1,
              required: false,
              max_length: 16,
              placeholder: 'Leave blank for public, or type yes'
            }
          ]
        }
      ]
    }
  };
}

async function sendInteractionCallback(interaction, bodyObj, pngBuffer = null, fetchImpl = fetch) {
  const url = `${DISCORD_API_BASE}/interactions/${encodeURIComponent(interaction.id)}/${encodeURIComponent(interaction.token)}/callback`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INTERACTION_TIMEOUT_MS);
  try {
    let res;
    if (pngBuffer) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(bodyObj));
      form.append('files[0]', new Blob([pngBuffer], { type: 'image/png' }), 'payment-qr.png');
      res = await fetchImpl(url, { method: 'POST', body: form, signal: controller.signal });
    } else {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj),
        signal: controller.signal
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Discord interaction callback failed (${res.status}): ${text}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function handleInteraction(
  interaction,
  { db, buildDashboard, validateDonation, pledgeRateLimiter, fetchImpl = fetch }
) {
  if (!interaction || !interaction.id || !interaction.token) return;
  const settings = getAllSettings(db);
  const activeYear = getEffectiveActiveYear(settings);

  // Scope component/modal interactions to the configured channel when channel_id is present (L4)
  const configuredChannel = String(settings.discord_channel_id || '').trim();
  if (
    (interaction.type === 3 || interaction.type === 5) &&
    configuredChannel &&
    interaction.channel_id &&
    String(interaction.channel_id) !== configuredChannel
  ) {
    return;
  }

  // Type 2: APPLICATION_COMMAND (/fundraiser)
  if (interaction.type === 2 && String(interaction.data?.name || '').toLowerCase() === 'fundraiser') {
    const dash = await buildDashboard(settings, activeYear, { cacheOnly: true });
    const embed = buildPinnedEmbed(dash, { ...settings, discord_elements_json: JSON.stringify({ ...require('./discord').resolveDiscordElements(settings), thermometer_image: false }) }, { hasBotButtons: false });
    delete embed.image;
    await sendInteractionCallback(
      interaction,
      {
        type: 4,
        data: {
          flags: 64,
          embeds: [embed],
          allowed_mentions: { parse: [] }
        }
      },
      null,
      fetchImpl
    );
    return;
  }

  // Type 3: MESSAGE_COMPONENT (Buttons & Select Menus)
  if (interaction.type === 3) {
    const customId = String(interaction.data?.custom_id || '');

    if (customId === 'hs_chip_in') {
      const dash = await buildDashboard(settings, activeYear, { cacheOnly: true });
      const { data, qrPngBuffer } = await buildChipInReplyPayload(settings, dash);
      await sendInteractionCallback(interaction, { type: 4, data }, qrPngBuffer, fetchImpl);
      return;
    }

    if (customId.startsWith('hs_sel_amt:')) {
      const methodId = customId.slice('hs_sel_amt:'.length);
      const selectedVal = Number(interaction.data?.values?.[0]);
      const dash = await buildDashboard(settings, activeYear, { cacheOnly: true });
      const { data, qrPngBuffer } = await buildChipInReplyPayload(settings, dash, {
        methodId,
        amount: selectedVal
      });
      await sendInteractionCallback(interaction, { type: 7, data }, qrPngBuffer, fetchImpl);
      return;
    }

    if (customId.startsWith('hs_sel_method:')) {
      const amount = Number(customId.slice('hs_sel_method:'.length));
      const methodId = String(interaction.data?.values?.[0] || '');
      const dash = await buildDashboard(settings, activeYear, { cacheOnly: true });
      const { data, qrPngBuffer } = await buildChipInReplyPayload(settings, dash, {
        methodId,
        amount
      });
      await sendInteractionCallback(interaction, { type: 7, data }, qrPngBuffer, fetchImpl);
      return;
    }

    if (customId === 'hs_pledge_open' || customId.startsWith('hs_pledge_open:')) {
      if (settings.payments_enabled === '0' || getConfiguredPaymentMethods(settings).length === 0) {
        await sendInteractionCallback(
          interaction,
          {
            type: 4,
            data: {
              flags: 64,
              content: 'Contributions are currently disabled or no payment methods are configured.'
            }
          },
          null,
          fetchImpl
        );
        return;
      }
      const parts = customId.split(':');
      const methodId = parts[1] || '';
      const amount = parts[2] || '';
      const modal = buildPledgeModalPayload(settings, {
        methodId,
        amount,
        defaultName: getDiscordDisplayName(interaction)
      });
      await sendInteractionCallback(interaction, modal, null, fetchImpl);
      return;
    }
  }

  // Type 5: MODAL_SUBMIT
  if (interaction.type === 5 && interaction.data?.custom_id === 'hs_pledge_submit') {
    const discordUserId = getDiscordUserId(interaction);
    const rateKey = discordUserId || `discord-unknown:${interaction.id}`;
    if (pledgeRateLimiter) {
      const limit = pledgeRateLimiter(rateKey);
      if (!limit.allowed) {
        await sendInteractionCallback(
          interaction,
          {
            type: 4,
            data: {
              flags: 64,
              content: `Too many submissions. Please try again in ${limit.retryAfterSec}s.`
            }
          },
          null,
          fetchImpl
        );
        return;
      }
    }

    if (settings.payments_enabled === '0' || getConfiguredPaymentMethods(settings).length === 0) {
      await sendInteractionCallback(
        interaction,
        {
          type: 4,
          data: {
            flags: 64,
            content: 'Contributions are currently disabled.'
          }
        },
        null,
        fetchImpl
      );
      return;
    }

    const rawValues = extractModalValues(interaction);
    const cleanedAmount = parseUserAmount(rawValues.amount);
    const isAnon = /^(y|yes|true|1|anon|anonymous)$/i.test(String(rawValues.anonymous || '').trim());

    const { errors, data } = validateDonation(
      {
        donor_name: rawValues.donor_name,
        amount: cleanedAmount,
        donated_at: getLocalDateString(settings.timezone),
        year: activeYear,
        payment_method: rawValues.payment_method,
        note: rawValues.note,
        is_anonymous_public: isAnon
      },
      false
    );

    if (errors.length > 0) {
      await sendInteractionCallback(
        interaction,
        {
          type: 4,
          data: {
            flags: 64,
            content: `Could not log your gift: ${errors.join('; ')}`
          }
        },
        null,
        fetchImpl
      );
      return;
    }

    const created = createDonation(db, {
      ...data,
      status: 'pending',
      source: 'discord',
      discord_user_id: discordUserId
    });

    // B2: Ack Discord interaction FIRST (<3s limit) before notifying admin webhooks/ntfy
    const sym = settings.currency_symbol || '$';
    const publicLabel = created.is_anonymous_public
      ? 'Anonymous Friend'
      : escapeDiscordMarkdown(created.donor_name);
    await sendInteractionCallback(
      interaction,
      {
        type: 4,
        data: {
          flags: 64,
          embeds: [
            {
              title: '✅ Gift Submitted for Confirmation!',
              description: `Thanks! Your **${formatMoney(created.amount, sym)}** contribution${created.payment_method ? ` via **${escapeDiscordMarkdown(created.payment_method)}**` : ''} is queued for quick confirmation by the server admin.\n\n**Public display:** ${publicLabel}`,
              color: 0x1e4d3b
            }
          ],
          allowed_mentions: { parse: [] }
        }
      },
      null,
      fetchImpl
    );

    // Fire admin alerts asynchronously after Discord has already received the interaction ack
    Promise.resolve()
      .then(() =>
        sendAdminAlert(
          settings,
          {
            title: 'Pending Discord Donation',
            message: `${created.donor_name} submitted ${formatMoney(created.amount, sym)} via ${created.payment_method || 'Discord'}`,
            priority: 3,
            tags: ['moneybag'],
            discordAdminFn: () => notifyAdminPendingPledge(settings, created, { fetchImpl })
          },
          { fetchImpl }
        )
      )
      .catch((err) => {
        console.error('[discord-admin]', err?.message || err);
      });
  }
}

function createDiscordBotManager({
  db,
  buildDashboard,
  validateDonation,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  enabled = true
} = {}) {
  const pledgeRateLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 15 * 60 * 1000 });
  let ws = null;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let heartbeatAcked = true;
  let lastSeq = null;
  let sessionId = '';
  let resumeGatewayUrl = '';
  let currentToken = '';
  let connected = false;
  let botTag = '';
  let lastError = '';
  let stopped = false;
  let backoffMs = 2000;

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function clearTimers() {
    clearHeartbeat();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket(code = 1000) {
    clearHeartbeat();
    if (!ws) return;
    const oldWs = ws;
    ws = null;
    try {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      if (oldWs.readyState === 0 || oldWs.readyState === 1) {
        oldWs.close(code);
      }
    } catch {
      // Ignore close errors
    }
    connected = false;
  }

  function scheduleReconnect(delayMs = null) {
    if (stopped || !enabled || reconnectTimer) return;
    const effectiveDelay = delayMs !== null ? delayMs : backoffMs;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, effectiveDelay);
    reconnectTimer.unref?.();
    if (delayMs === null) {
      backoffMs = Math.min(30000, backoffMs * 2);
    }
  }

  function sendJson(payload) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  function startHeartbeat(intervalMs) {
    clearHeartbeat();
    heartbeatAcked = true;
    const jitter = Math.floor(intervalMs * Math.random());
    heartbeatTimer = setTimeout(() => {
      sendJson({ op: 1, d: lastSeq });
      heartbeatAcked = false;
      heartbeatTimer = setInterval(() => {
        if (!heartbeatAcked) {
          closeSocket(4000);
          scheduleReconnect(1000);
          return;
        }
        heartbeatAcked = false;
        sendJson({ op: 1, d: lastSeq });
      }, intervalMs);
      heartbeatTimer.unref?.();
    }, jitter);
    heartbeatTimer.unref?.();
  }

  function connect() {
    if (stopped || !enabled) return;
    if (typeof WebSocketImpl !== 'function') {
      lastError = 'WebSocket is unavailable in this Node runtime';
      return;
    }

    const settings = getAllSettings(db);
    const token = String(settings.discord_bot_token || '').trim();
    if (!isValidDiscordBotToken(token)) {
      currentToken = '';
      botTag = '';
      connected = false;
      return;
    }

    if (token !== currentToken) {
      sessionId = '';
      resumeGatewayUrl = '';
      lastSeq = null;
      currentToken = token;
      lastError = '';
      backoffMs = 2000;
    }

    closeSocket(1000);
    clearTimers();

    const gatewayUrl =
      sessionId && resumeGatewayUrl
        ? `${resumeGatewayUrl.replace(/\/+$/, '')}/?v=10&encoding=json`
        : DISCORD_GATEWAY_URL;

    const socket = new WebSocketImpl(gatewayUrl);
    ws = socket;

    socket.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }

      if (msg.s !== null && msg.s !== undefined) {
        lastSeq = msg.s;
      }

      if (msg.op === 10) {
        const interval = Number(msg.d?.heartbeat_interval) || 41250;
        startHeartbeat(interval);
        if (sessionId && lastSeq !== null) {
          sendJson({
            op: 6,
            d: { token, session_id: sessionId, seq: lastSeq }
          });
        } else {
          sendJson({
            op: 2,
            d: {
              token,
              intents: 0,
              properties: {
                os: process.platform,
                browser: 'homeserver-fundraiser',
                device: 'homeserver-fundraiser'
              }
            }
          });
        }
        return;
      }

      if (msg.op === 11) {
        heartbeatAcked = true;
        return;
      }

      if (msg.op === 1) {
        sendJson({ op: 1, d: lastSeq });
        return;
      }

      if (msg.op === 7) {
        // Server-requested reconnect: do not escalate backoff
        closeSocket(4000);
        scheduleReconnect(1000);
        return;
      }

      if (msg.op === 9) {
        if (!msg.d) {
          sessionId = '';
          lastSeq = null;
          resumeGatewayUrl = '';
        }
        closeSocket(4000);
        scheduleReconnect(2500);
        return;
      }

      if (msg.op === 0) {
        if (msg.t === 'READY') {
          sessionId = String(msg.d?.session_id || '');
          resumeGatewayUrl = String(msg.d?.resume_gateway_url || '');
          const u = msg.d?.user;
          botTag = u
            ? u.discriminator && u.discriminator !== '0'
              ? `${u.username}#${u.discriminator}`
              : u.username
            : '';
          connected = true;
          lastError = '';
          backoffMs = 2000;
        } else if (msg.t === 'RESUMED') {
          connected = true;
          lastError = '';
          backoffMs = 2000;
        } else if (msg.t === 'INTERACTION_CREATE') {
          handleInteraction(msg.d, {
            db,
            buildDashboard,
            validateDonation,
            pledgeRateLimiter,
            fetchImpl
          }).catch((err) => {
            console.error('[discord-bot]', err?.message || err);
          });
        }
      }
    };

    socket.onerror = () => {
      // Errors are followed by onclose
    };

    socket.onclose = (event) => {
      clearTimers();
      if (ws === socket) ws = null;
      connected = false;
      if (stopped) return;

      const code = Number(event?.code || 0);
      if (FATAL_CLOSE_CODES.has(code)) {
        lastError = FATAL_CLOSE_CODES.get(code);
        sessionId = '';
        lastSeq = null;
        resumeGatewayUrl = '';
        return;
      }
      if (RESET_SESSION_CLOSE_CODES.has(code)) {
        sessionId = '';
        lastSeq = null;
        resumeGatewayUrl = '';
      }
      scheduleReconnect();
    };
  }

  function start() {
    stopped = false;
    connect();
  }

  function reconcile() {
    if (stopped || !enabled) return;
    const settings = getAllSettings(db);
    const token = String(settings.discord_bot_token || '').trim();
    if (!isValidDiscordBotToken(token)) {
      currentToken = '';
      sessionId = '';
      lastSeq = null;
      resumeGatewayUrl = '';
      botTag = '';
      lastError = '';
      clearTimers();
      closeSocket(1000);
      return;
    }
    if (ws && (ws.readyState === 0 || ws.readyState === 1) && token === currentToken) {
      return;
    }
    connect();
  }

  function stop() {
    stopped = true;
    clearTimers();
    closeSocket(1000);
  }

  function getStatus() {
    const settings = getAllSettings(db);
    const configured = hasValidBotConfig(settings);
    return {
      configured,
      connected,
      bot_tag: botTag,
      last_error: lastError,
      active_mode: configured
        ? 'bot'
        : settings.discord_webhook_url
          ? 'webhook'
          : 'none'
    };
  }

  return {
    start,
    reconcile,
    stop,
    getStatus,
    handleInteraction: (interaction) =>
      handleInteraction(interaction, {
        db,
        buildDashboard,
        validateDonation,
        pledgeRateLimiter,
        fetchImpl
      })
  };
}

module.exports = {
  parseUserAmount,
  buildChipInReplyPayload,
  buildPledgeModalPayload,
  handleInteraction,
  createDiscordBotManager
};
