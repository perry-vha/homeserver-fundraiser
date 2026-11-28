const { DEFAULT_DISCORD_ELEMENTS, getAllSettings, setSetting, safeJsonParse } = require('./db');
const { renderThermometerPng } = require('./thermometerImage');
const {
  getConfiguredPaymentMethods,
  buildPaymentUrls,
  parsePresetAmounts
} = require('./payments');

const DISCORD_TIMEOUT_MS = 10000;
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_ELEMENT_KEYS = Object.keys(DEFAULT_DISCORD_ELEMENTS);
const SAFE_ALLOWED_MENTIONS = { parse: [] };

function escapeDiscordMarkdown(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/([*_~`|[\]()>])/g, '\\$1')
    .replace(/@/g, '@\u200b');
}

function resolveDiscordElements(settings = {}) {
  const result = { ...DEFAULT_DISCORD_ELEMENTS };
  const raw = settings?.discord_elements_json;
  const parsed =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? safeJsonParse(raw, null)
        : null;

  let hasExplicitPaymentLinks = false;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of DISCORD_ELEMENT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) {
        result[key] = Boolean(parsed[key]);
        if (key === 'payment_links') {
          hasExplicitPaymentLinks = true;
        }
      }
    }
  }

  if (!hasExplicitPaymentLinks && settings?.discord_include_payment_links === '0') {
    result.payment_links = false;
  }

  return result;
}

function isValidDiscordWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return false;
    const allowedHosts = new Set([
      'discord.com',
      'discordapp.com',
      'ptb.discord.com',
      'canary.discord.com'
    ]);
    return allowedHosts.has(u.hostname.toLowerCase()) && u.pathname.startsWith('/api/webhooks/');
  } catch {
    return false;
  }
}

function isValidDiscordSnowflake(rawId) {
  return /^\d{17,20}$/.test(String(rawId || '').trim());
}

function isValidDiscordChannelId(rawId) {
  return isValidDiscordSnowflake(rawId);
}

function isValidDiscordBotToken(rawToken) {
  const s = String(rawToken || '').trim();
  return s.length >= 20 && !/\s/.test(s);
}

function hasValidBotConfig(settings = {}) {
  return (
    isValidDiscordBotToken(settings?.discord_bot_token) &&
    isValidDiscordChannelId(settings?.discord_channel_id)
  );
}

function hasValidSupporterRoleConfig(settings = {}) {
  return (
    isValidDiscordBotToken(settings?.discord_bot_token) &&
    isValidDiscordSnowflake(settings?.discord_guild_id) &&
    isValidDiscordSnowflake(settings?.discord_supporter_role_id)
  );
}

function maskWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.length <= 16) return '••••';
  return `${s.slice(0, 36)}…${s.slice(-6)}`;
}

function maskBotToken(rawToken) {
  const s = String(rawToken || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `••••${s.slice(-6)}`;
}

function formatMoney(amount, symbol = '$') {
  const num = Number(amount) || 0;
  return `${symbol}${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function formatPresetLabel(amount, symbol = '$') {
  const num = Number(amount) || 0;
  return `${symbol}${Number.isInteger(num) ? num.toLocaleString('en-US') : num.toFixed(2)}`;
}

function escapeMarkdownUrl(url) {
  return String(url || '').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function buildTextProgressBar(percent, length = 16) {
  const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
  const filled = Math.round((clamped / 100) * length);
  return `${'█'.repeat(filled)}${'░'.repeat(length - filled)}`;
}

function buildContributeField(dashboardData, settings = {}, { hasBotButtons = false } = {}) {
  const elements = resolveDiscordElements(settings);
  if (!elements.payment_links || settings?.payments_enabled === '0') {
    return null;
  }

  const methods = getConfiguredPaymentMethods(settings);
  if (methods.length === 0) return null;

  const sym = dashboardData.currency_symbol || settings?.currency_symbol || '$';
  const currencyCode = dashboardData.currency_code || settings?.currency_code || 'USD';
  const note = `${dashboardData.app_title || 'Homeserver'} ${dashboardData.selected_year || ''}`.trim();
  const presets = parsePresetAmounts(settings?.preset_amounts_json).slice(0, 4);

  const footerLines = [];
  if (elements.fair_share && dashboardData.fair_share) {
    footerLines.push(
      `💡 *Fair share (${dashboardData.fair_share.users} users): ~${formatMoney(dashboardData.fair_share.yearly_per_user, sym)}/yr*`
    );
  }
  const customNote = String(settings?.discord_contribute_note || '').trim();
  if (customNote) {
    footerLines.push(`_${escapeDiscordMarkdown(customNote)}_`);
  } else if (hasBotButtons && elements.bot_buttons) {
    footerLines.push('*Click **Chip in** below for QR codes & quick links, or **I sent it** to log your gift.*');
  }

  function renderMethodLines(presetLimit) {
    return methods.map((m) => {
      const safeLabel = escapeDiscordMarkdown(m.label);
      const safeHandle = escapeDiscordMarkdown(m.handle);
      if (m.supports_link && m.supports_amount) {
        const baseUrl = buildPaymentUrls(m, { amount: 0, currencyCode, note }).url;
        if (presetLimit > 0 && presets.length > 0) {
          const quickLinks = presets
            .slice(0, presetLimit)
            .map((amt) => {
              const url = buildPaymentUrls(m, { amount: amt, currencyCode, note }).url;
              return `[${formatPresetLabel(amt, sym)}](${escapeMarkdownUrl(url)})`;
            })
            .join(' · ');
          return `**${safeLabel}** ([${safeHandle}](${escapeMarkdownUrl(baseUrl)})) — ${quickLinks}`;
        }
        return `**[${safeLabel}](${escapeMarkdownUrl(baseUrl)})** (\`${m.handle.replace(/`/g, '')}\`)`;
      }
      if (m.supports_link && !m.supports_amount) {
        return `**${safeLabel}** — [Contribute](${escapeMarkdownUrl(m.raw_handle)})`;
      }
      return `**${safeLabel}** — \`${m.handle.replace(/`/g, '')}\``;
    });
  }

  let value = '';
  for (const presetLimit of [4, 3, 2, 0]) {
    const methodBlock = renderMethodLines(presetLimit).join('\n');
    const candidate = footerLines.length > 0 ? `${methodBlock}\n${footerLines.join('\n')}` : methodBlock;
    value = candidate;
    if (candidate.length <= 1024) break;
  }

  if (value.length > 1024) {
    value = `${value.slice(0, 1023)}…`;
  }

  return {
    name: '💚 Ways to Chip In',
    value,
    inline: false
  };
}

function buildPerksField(dashboardData, settings = {}) {
  const elements = resolveDiscordElements(settings);
  if (!elements.perks) return null;

  const perks = dashboardData?.perks;
  if (!perks || !perks.enabled) return null;

  const items = Array.isArray(perks.items) ? perks.items : [];
  const intro = String(perks.intro || '').trim();
  if (items.length === 0 && !intro) return null;

  const sym = dashboardData.currency_symbol || settings?.currency_symbol || '$';
  const lines = [];
  if (intro) {
    lines.push(`_${escapeDiscordMarkdown(intro)}_`);
  }
  for (const tier of items) {
    const descPart = tier.description ? ` — ${escapeDiscordMarkdown(tier.description)}` : '';
    lines.push(`🎁 **${formatPresetLabel(tier.amount, sym)}+ — ${escapeDiscordMarkdown(tier.title)}**${descPart}`);
  }

  let value = lines.join('\n');
  if (value.length > 1024) {
    value = `${value.slice(0, 1023)}…`;
  }

  return {
    name: `🎁 ${String(perks.title || 'Supporter Perks').slice(0, 240)}`,
    value,
    inline: false
  };
}

function buildThermometerComponents(_dashboardData, settings = {}) {
  const elements = resolveDiscordElements(settings);
  if (!elements.bot_buttons) {
    return [];
  }

  const buttons = [];
  if (settings?.payments_enabled !== '0' && getConfiguredPaymentMethods(settings).length > 0) {
    buttons.push(
      { type: 2, style: 1, custom_id: 'hs_chip_in', label: 'Chip in', emoji: { name: '💚' } },
      { type: 2, style: 3, custom_id: 'hs_pledge_open', label: 'I sent it', emoji: { name: '🧾' } }
    );
  }

  const portalUrl = String(settings?.public_base_url || '').trim().replace(/\/+$/, '');
  if (elements.portal_link && portalUrl && /^https?:\/\//i.test(portalUrl)) {
    buttons.push({ type: 2, style: 5, label: 'Live tracker', url: portalUrl });
  }

  return buttons.length > 0 ? [{ type: 1, components: buttons }] : [];
}

function buildPinnedEmbed(dashboardData, settingsOrPublicUrl = '', { hasBotButtons = false } = {}) {
  const settings =
    typeof settingsOrPublicUrl === 'string'
      ? { public_base_url: settingsOrPublicUrl }
      : settingsOrPublicUrl || {};
  const elements = resolveDiscordElements(settings);
  const effectiveBotButtons = Boolean(hasBotButtons && elements.bot_buttons);

  const sym = dashboardData.currency_symbol || '$';
  const year = dashboardData.selected_year;
  const pct = Number(dashboardData.percent) || 0;
  const funded = dashboardData.yearly_target > 0 && dashboardData.total_raised >= dashboardData.yearly_target;
  const bar = buildTextProgressBar(pct);

  const lines = [];
  if (elements.progress_bar) {
    lines.push(`\`[${bar}]\` **${pct.toFixed(1)}%**`);
  }
  if (elements.raised_summary) {
    lines.push(`**Raised:** ${formatMoney(dashboardData.total_raised, sym)} of **${formatMoney(dashboardData.yearly_target, sym)}**`);
    lines.push(
      funded
        ? '🎉 **Yearly goal met! Thank you to everyone who chipped in!**'
        : `**Remaining:** ${formatMoney(dashboardData.remaining, sym)}`
    );
    if (dashboardData.covered_through?.label) {
      lines.push(`📅 *${escapeDiscordMarkdown(dashboardData.covered_through.label)}*`);
    }
  }
  if (elements.stretch_goal && dashboardData.stretch_goal?.enabled && dashboardData.stretch_goal.unlocked) {
    const sg = dashboardData.stretch_goal;
    lines.push(
      `🚀 **Stretch Goal (${escapeDiscordMarkdown(sg.label || 'Upgrade')}):** ${formatMoney(sg.stretch_raised, sym)} / ${formatMoney(sg.amount, sym)} (${Number(sg.stretch_percent || 0).toFixed(0)}%)`
    );
  }

  const contributeField = buildContributeField(dashboardData, settings, { hasBotButtons: effectiveBotButtons });
  if (!contributeField) {
    if (elements.fair_share && dashboardData.fair_share) {
      lines.push(
        `💡 *Fair share (${dashboardData.fair_share.users} users): ~${formatMoney(dashboardData.fair_share.yearly_per_user, sym)}/yr*`
      );
    }
    const customNote = String(settings?.discord_contribute_note || '').trim();
    if (customNote) {
      lines.push(`_${escapeDiscordMarkdown(customNote)}_`);
    }
  }

  const portalUrl = String(settings.public_base_url || '').trim().replace(/\/+$/, '');
  const validPortalUrl = /^https?:\/\//i.test(portalUrl) ? portalUrl : '';
  if (elements.portal_link && validPortalUrl) {
    lines.push(`${lines.length > 0 ? '\n' : ''}👉 [View Live Thermometer & Chip In](${escapeMarkdownUrl(validPortalUrl)})`);
  }

  const fields = [];
  if (elements.milestones && dashboardData.show_milestones !== false && Array.isArray(dashboardData.milestones) && dashboardData.milestones.length > 0) {
    const milestoneLines = dashboardData.milestones.slice(0, 4).map((m) => {
      const reached = dashboardData.yearly_target > 0 && pct >= m.percent;
      return `${reached ? '✅' : '⬜'} **${m.percent}%** — ${escapeDiscordMarkdown(m.label)}`;
    });
    fields.push({ name: 'Milestones', value: milestoneLines.join('\n'), inline: true });
  }

  if (elements.leaderboard && Array.isArray(dashboardData.leaderboard) && dashboardData.leaderboard.length > 0) {
    const topLines = dashboardData.leaderboard
      .slice(0, 5)
      .map((entry, idx) => `**${idx + 1}.** ${escapeDiscordMarkdown(entry.donor_name)} — ${formatMoney(entry.total_amount, sym)}`);
    fields.push({ name: 'Top Supporters', value: topLines.join('\n'), inline: true });
  }

  const perksField = buildPerksField(dashboardData, settings);
  if (perksField) {
    fields.push(perksField);
  }

  if (contributeField) {
    fields.push(contributeField);
  }

  const embed = {
    title: `${dashboardData.app_title || 'Homeserver Fundraiser'} (${year})`,
    url: elements.portal_link && validPortalUrl ? validPortalUrl : undefined,
    description: lines.length > 0 ? lines.join('\n') : undefined,
    color: funded ? 0x1e4d3b : 0xb84a27,
    fields
  };

  if (elements.thermometer_image) {
    embed.image = { url: 'attachment://thermometer.png' };
  }

  if (elements.footer) {
    embed.footer = {
      text: `${dashboardData.donor_count} supporter${dashboardData.donor_count === 1 ? '' : 's'} · ${dashboardData.donation_count} gift${dashboardData.donation_count === 1 ? '' : 's'} logged`
    };
    embed.timestamp = new Date().toISOString();
  }

  return embed;
}

async function discordFetch(url, options, fetchImpl = fetch, { maxRetries = 1 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISCORD_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { ...options, signal: controller.signal });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      if (res.status === 429 && attempt < maxRetries) {
        const retrySec = Number(json?.retry_after) || Number(res.headers?.get?.('retry-after')) || 1;
        const waitMs = Math.min(5000, Math.max(250, Math.ceil(retrySec * 1000)));
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      return { ok: res.ok, status: res.status, text, json };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, status: 429, text: 'Rate limited', json: null };
}

function buildMultipartWithPng(payloadObj, pngBuffer, filename = 'thermometer.png') {
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ ...payloadObj, allowed_mentions: SAFE_ALLOWED_MENTIONS }));
  form.append('files[0]', new Blob([pngBuffer], { type: 'image/png' }), filename);
  return form;
}

function buildDiscordMessageRequest(payloadObj, pngBuffer = null, extraHeaders = {}) {
  const safePayload = { ...payloadObj, allowed_mentions: SAFE_ALLOWED_MENTIONS };
  if (pngBuffer) {
    return {
      headers: extraHeaders,
      body: buildMultipartWithPng(safePayload, pngBuffer)
    };
  }
  return {
    headers: { ...extraHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(safePayload)
  };
}

async function postPublicDiscordEmbed(settings, embed, fetchImpl = fetch, { isAnnouncement = false } = {}) {
  // Optional separate announcement destination for new donations & milestone alerts
  if (isAnnouncement) {
    const annWebhook = String(settings?.discord_announcements_webhook_url || '').trim();
    if (isValidDiscordWebhookUrl(annWebhook)) {
      const res = await discordFetch(
        annWebhook,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
        },
        fetchImpl
      );
      return { ...res, mode: 'webhook' };
    }

    const annChannel = String(settings?.discord_announcements_channel_id || '').trim();
    if (isValidDiscordBotToken(settings?.discord_bot_token) && isValidDiscordChannelId(annChannel)) {
      const res = await discordFetch(
        `${DISCORD_API_BASE}/channels/${encodeURIComponent(annChannel)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bot ${String(settings.discord_bot_token).trim()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
        },
        fetchImpl
      );
      return { ...res, mode: 'bot' };
    }
  }

  if (hasValidBotConfig(settings)) {
    const botToken = String(settings.discord_bot_token).trim();
    const channelId = String(settings.discord_channel_id).trim();
    const res = await discordFetch(
      `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
      },
      fetchImpl
    );
    return { ...res, mode: 'bot' };
  }

  const webhookUrl = String(settings?.discord_webhook_url || '').trim();
  if (isValidDiscordWebhookUrl(webhookUrl)) {
    const res = await discordFetch(
      webhookUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
      },
      fetchImpl
    );
    return { ...res, mode: 'webhook' };
  }

  return null;
}

async function tryPinBotMessage(botToken, channelId, messageId, fetchImpl = fetch) {
  if (!botToken || !channelId || !messageId) return false;
  try {
    const res = await discordFetch(
      `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bot ${botToken}` }
      },
      fetchImpl
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function syncPinnedThermometerMessage(
  db,
  dashboardData,
  { forceCreate = false, fetchImpl = fetch } = {}
) {
  const settings = getAllSettings(db);
  const elements = resolveDiscordElements(settings);
  const includeImage = elements.thermometer_image;

  if (hasValidBotConfig(settings)) {
    const botToken = String(settings.discord_bot_token).trim();
    const channelId = String(settings.discord_channel_id).trim();
    const pngBuffer = includeImage ? await renderThermometerPng(dashboardData, settings) : null;
    const embed = buildPinnedEmbed(dashboardData, settings, { hasBotButtons: true });
    const components = buildThermometerComponents(dashboardData, settings);
    const attachmentList = includeImage
      ? [{ id: 0, filename: 'thermometer.png', description: 'Live fundraising thermometer' }]
      : [];
    const headers = { Authorization: `Bot ${botToken}` };
    const existingBotMsgId = String(settings.discord_bot_message_id || '').trim();

    if (existingBotMsgId && !forceCreate) {
      const patchUrl = `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(existingBotMsgId)}`;
      const patchReq = buildDiscordMessageRequest(
        { embeds: [embed], components, attachments: attachmentList },
        pngBuffer,
        headers
      );
      const patchRes = await discordFetch(
        patchUrl,
        { method: 'PATCH', ...patchReq },
        fetchImpl
      );
      if (patchRes.ok) {
        return { action: 'updated', message_id: existingBotMsgId, mode: 'bot' };
      }
      if (patchRes.status !== 404) {
        throw new Error(
          `Discord Bot PATCH failed (${patchRes.status}): ${patchRes.json?.message || patchRes.text || 'Unknown error'}`
        );
      }
    }

    const postUrl = `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`;
    const postPayload = includeImage
      ? { embeds: [embed], components, attachments: attachmentList }
      : { embeds: [embed], components };
    const postReq = buildDiscordMessageRequest(postPayload, pngBuffer, headers);
    const postRes = await discordFetch(
      postUrl,
      { method: 'POST', ...postReq },
      fetchImpl
    );
    if (!postRes.ok) {
      throw new Error(
        `Discord Bot POST failed (${postRes.status}): ${postRes.json?.message || postRes.text || 'Unknown error'}`
      );
    }

    const newMessageId = String(postRes.json?.id || '');
    if (newMessageId) {
      setSetting(db, 'discord_bot_message_id', newMessageId);
      if (settings.discord_pin_message === '1') {
        await tryPinBotMessage(botToken, channelId, newMessageId, fetchImpl);
      }
    }
    return { action: 'created', message_id: newMessageId, mode: 'bot' };
  }

  const webhookUrl = String(settings.discord_webhook_url || '').trim();
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    throw new Error('Configure a Discord Webhook URL or Bot Token + Channel ID first');
  }

  // Pass settings so webhook mode honors custom thermometer layout, theme, accent & toggles (B5)
  const pngBuffer = includeImage ? await renderThermometerPng(dashboardData, settings) : null;
  const embed = buildPinnedEmbed(dashboardData, settings, { hasBotButtons: false });
  const attachmentList = includeImage
    ? [{ id: 0, filename: 'thermometer.png', description: 'Live fundraising thermometer' }]
    : [];

  const existingMessageId = String(settings.discord_pinned_message_id || '').trim();
  const cleanWebhook = webhookUrl.replace(/\?.*$/, '').replace(/\/+$/, '');

  if (existingMessageId && !forceCreate) {
    const patchUrl = `${cleanWebhook}/messages/${encodeURIComponent(existingMessageId)}`;
    const patchReq = buildDiscordMessageRequest(
      { embeds: [embed], attachments: attachmentList },
      pngBuffer
    );
    const patchRes = await discordFetch(
      patchUrl,
      { method: 'PATCH', ...patchReq },
      fetchImpl
    );
    if (patchRes.ok) {
      return { action: 'updated', message_id: existingMessageId, mode: 'webhook' };
    }
    if (patchRes.status !== 404) {
      throw new Error(
        `Discord PATCH failed (${patchRes.status}): ${patchRes.json?.message || patchRes.text || 'Unknown error'}`
      );
    }
  }

  const postUrl = `${cleanWebhook}?wait=true`;
  const postPayload = includeImage ? { embeds: [embed], attachments: attachmentList } : { embeds: [embed] };
  const postReq = buildDiscordMessageRequest(postPayload, pngBuffer);
  const postRes = await discordFetch(
    postUrl,
    { method: 'POST', ...postReq },
    fetchImpl
  );
  if (!postRes.ok) {
    throw new Error(
      `Discord POST failed (${postRes.status}): ${postRes.json?.message || postRes.text || 'Unknown error'}`
    );
  }

  const newMessageId = String(postRes.json?.id || '');
  if (newMessageId) {
    setSetting(db, 'discord_pinned_message_id', newMessageId);
  }
  return { action: 'created', message_id: newMessageId, mode: 'webhook' };
}

async function notifyNewDonation(settings, donation, dashboardData, { fetchImpl = fetch } = {}) {
  const hasDestination =
    hasValidBotConfig(settings) ||
    isValidDiscordWebhookUrl(settings?.discord_webhook_url) ||
    isValidDiscordWebhookUrl(settings?.discord_announcements_webhook_url);
  if (settings.discord_notify_donations !== '1' || !hasDestination) {
    return { skipped: true };
  }

  const sym = dashboardData.currency_symbol || '$';
  const donorLabel = donation.is_anonymous_public
    ? 'Anonymous Friend'
    : escapeDiscordMarkdown(donation.donor_name);
  const publicNote = donation.is_note_private ? '' : donation.note;
  const noteLine = publicNote ? `\n> "${escapeDiscordMarkdown(publicNote)}"` : '';
  const portalUrl = String(settings.public_base_url || '').trim().replace(/\/+$/, '');
  const validPortalUrl = /^https?:\/\//i.test(portalUrl) ? portalUrl : undefined;

  const embed = {
    title: '💚 New Contribution Logged!',
    url: validPortalUrl,
    description: `**${donorLabel}** chipped in **${formatMoney(donation.amount, sym)}**!${noteLine}\n\nProgress is now **${formatMoney(dashboardData.total_raised, sym)} / ${formatMoney(dashboardData.yearly_target, sym)}** (**${Number(dashboardData.percent || 0).toFixed(1)}%**).`,
    color: 0x1e4d3b,
    timestamp: new Date().toISOString()
  };

  const res = await postPublicDiscordEmbed(settings, embed, fetchImpl, { isAnnouncement: true });
  if (!res || !res.ok) {
    throw new Error(`Discord donation alert failed (${res?.status || 'unknown'})`);
  }
  return { sent: true, mode: res.mode };
}

async function notifyMilestonesIfCrossed(db, settings, dashboardData, { fetchImpl = fetch } = {}) {
  const hasDestination =
    hasValidBotConfig(settings) ||
    isValidDiscordWebhookUrl(settings?.discord_webhook_url) ||
    isValidDiscordWebhookUrl(settings?.discord_announcements_webhook_url);
  if (settings.discord_notify_milestones !== '1' || !hasDestination) {
    return { skipped: true };
  }
  if (!dashboardData.yearly_target || dashboardData.yearly_target <= 0) {
    return { skipped: true };
  }

  // Always re-read latest tracker from DB right before comparing to prevent concurrent duplicate posts
  const freshSettings = getAllSettings(db);
  const yearKey = String(dashboardData.selected_year);
  const tracker = safeJsonParse(freshSettings.discord_last_milestone_notified_json, {});
  const lastNotified = Number(tracker[yearKey] || 0);
  const currentPct = Number(dashboardData.percent) || 0;

  const milestones = Array.isArray(dashboardData.milestones) ? dashboardData.milestones : [];
  const newlyCrossed = milestones
    .filter((m) => m.percent > lastNotified && currentPct >= m.percent)
    .sort((a, b) => a.percent - b.percent);

  if (newlyCrossed.length === 0) {
    return { skipped: true };
  }

  const highest = newlyCrossed[newlyCrossed.length - 1];
  // Claim milestone before outbound POST to prevent concurrent duplicate announcements
  tracker[yearKey] = highest.percent;
  setSetting(db, 'discord_last_milestone_notified_json', JSON.stringify(tracker));

  const sym = dashboardData.currency_symbol || '$';
  const isExactFull = highest.percent === 100;
  const isOverFull = highest.percent > 100;
  const portalUrl = String(settings.public_base_url || '').trim().replace(/\/+$/, '');
  const validPortalUrl = /^https?:\/\//i.test(portalUrl) ? portalUrl : undefined;

  const title = isExactFull
    ? '🎉 100% Funded — Yearly Goal Reached!'
    : isOverFull
      ? `🚀 Stretch Milestone Unlocked: ${highest.percent}%!`
      : `🔥 Milestone Unlocked: ${highest.percent}%!`;

  const description = isExactFull
    ? `We hit **${formatMoney(dashboardData.total_raised, sym)}** of our **${formatMoney(dashboardData.yearly_target, sym)}** ${yearKey} goal! Huge thanks to all **${dashboardData.donor_count}** supporters.`
    : `We just crossed **${highest.percent}%** (**${escapeDiscordMarkdown(highest.label)}**) — **${formatMoney(dashboardData.total_raised, sym)}** raised of **${formatMoney(dashboardData.yearly_target, sym)}**!`;

  const embed = {
    title,
    url: validPortalUrl,
    description,
    color: highest.percent >= 100 ? 0x1e4d3b : 0xb84a27,
    timestamp: new Date().toISOString()
  };

  const res = await postPublicDiscordEmbed(settings, embed, fetchImpl, { isAnnouncement: true });
  if (!res || !res.ok) {
    // Roll back tracker if Discord post failed so it can retry later
    tracker[yearKey] = lastNotified;
    setSetting(db, 'discord_last_milestone_notified_json', JSON.stringify(tracker));
    throw new Error(`Discord milestone alert failed (${res?.status || 'unknown'})`);
  }

  return { sent: true, milestone: highest, mode: res.mode };
}

async function notifyAdminPendingPledge(settings, pledge, { fetchImpl = fetch } = {}) {
  const adminWebhook = String(settings.discord_admin_webhook_url || '').trim();
  if (!isValidDiscordWebhookUrl(adminWebhook)) {
    return { skipped: true };
  }

  const sym = settings.currency_symbol || '$';
  const portalUrl = String(settings.public_base_url || '').trim().replace(/\/+$/, '');
  const validPortalUrl = /^https?:\/\//i.test(portalUrl) ? portalUrl : '';
  const lines = [
    `**Supporter:** ${escapeDiscordMarkdown(pledge.donor_name)}${pledge.is_anonymous_public ? ' *(requested Anonymous publicly)*' : ''}`,
    `**Amount:** ${formatMoney(pledge.amount, sym)}`,
    `**Method:** ${escapeDiscordMarkdown(pledge.payment_method || 'Not specified')}`,
    `**Source:** ${escapeDiscordMarkdown(pledge.source || 'portal')}`
  ];
  if (pledge.note) lines.push(`**Note:** ${escapeDiscordMarkdown(pledge.note)}`);
  if (validPortalUrl) lines.push(`\nOpen [Admin Dashboard](${escapeMarkdownUrl(validPortalUrl)}) to verify & approve.`);

  const embed = {
    title: '⏳ Pending Donation Submitted for Approval',
    description: lines.join('\n'),
    color: 0xf59e0b,
    timestamp: new Date().toISOString()
  };

  const res = await discordFetch(
    adminWebhook,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(`Discord admin webhook failed (${res.status})`);
  }
  return { sent: true };
}

async function notifyAdminSecurityEvent(settings, { title, details, ip = '' }, { fetchImpl = fetch } = {}) {
  const adminWebhook = String(settings?.discord_admin_webhook_url || '').trim();
  if (!isValidDiscordWebhookUrl(adminWebhook)) {
    return { skipped: true };
  }
  const lines = [escapeDiscordMarkdown(details)];
  if (ip) lines.push(`**IP:** \`${String(ip).replace(/`/g, '')}\``);
  const embed = {
    title: `🛡️ ${String(title || 'Security Alert').slice(0, 200)}`,
    description: lines.join('\n'),
    color: 0xa62c2b,
    timestamp: new Date().toISOString()
  };
  const res = await discordFetch(
    adminWebhook,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(`Discord security webhook failed (${res.status})`);
  }
  return { sent: true };
}

async function sendSupporterThankYouDm(settings, discordUserId, donation, dashboardData, { fetchImpl = fetch } = {}) {
  if (settings?.discord_dm_on_approve !== '1') return { skipped: true };
  const userId = String(discordUserId || '').trim();
  if (!/^\d{17,20}$/.test(userId) || !isValidDiscordBotToken(settings?.discord_bot_token)) {
    return { skipped: true };
  }

  const botToken = String(settings.discord_bot_token).trim();
  const dmChanRes = await discordFetch(
    `${DISCORD_API_BASE}/users/@me/channels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ recipient_id: userId })
    },
    fetchImpl
  );
  if (!dmChanRes.ok || !dmChanRes.json?.id) {
    return { skipped: true };
  }

  const sym = dashboardData?.currency_symbol || settings.currency_symbol || '$';
  const appTitle = dashboardData?.app_title || settings.app_title || 'Homeserver Fundraiser';
  const embed = {
    title: `💚 Thank you for supporting ${appTitle}!`,
    description: `Your **${formatMoney(donation.amount, sym)}** gift has been confirmed and added to the ${donation.year} thermometer! Progress is now **${Number(dashboardData?.percent || 0).toFixed(1)}%**.`,
    color: 0x1e4d3b,
    timestamp: new Date().toISOString()
  };

  const sendRes = await discordFetch(
    `${DISCORD_API_BASE}/channels/${encodeURIComponent(dmChanRes.json.id)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: SAFE_ALLOWED_MENTIONS })
    },
    fetchImpl
  );
  return { sent: sendRes.ok };
}

async function setDiscordSupporterRole(settings, discordUserId, assign, { fetchImpl = fetch } = {}) {
  const userId = String(discordUserId || '').trim();
  const guildId = String(settings?.discord_guild_id || '').trim();
  const roleId = String(settings?.discord_supporter_role_id || '').trim();
  const botToken = String(settings?.discord_bot_token || '').trim();

  if (!isValidDiscordSnowflake(userId)) {
    throw new Error('Discord User ID must be 17-20 digits');
  }
  if (!isValidDiscordBotToken(botToken)) {
    throw new Error('Discord Bot Token is not configured');
  }
  if (!isValidDiscordSnowflake(guildId)) {
    throw new Error('Discord Guild (Server) ID must be 17-20 digits');
  }
  if (!isValidDiscordSnowflake(roleId)) {
    throw new Error('Discord Supporter Role ID must be 17-20 digits');
  }

  const method = assign ? 'PUT' : 'DELETE';
  const reason = assign
    ? 'Homeserver Fundraiser: Supporter role assigned'
    : 'Homeserver Fundraiser: Supporter role revoked';
  const res = await discordFetch(
    `${DISCORD_API_BASE}/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
    {
      method,
      headers: {
        Authorization: `Bot ${botToken}`,
        'X-Audit-Log-Reason': encodeURIComponent(reason)
      }
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(
      `Discord role ${assign ? 'assign' : 'revoke'} failed (${res.status}): ${res.json?.message || res.text || 'Check bot Manage Roles permission and role hierarchy'}`
    );
  }
  return { ok: true, action: assign ? 'assigned' : 'revoked', discord_user_id: userId, role_id: roleId };
}

async function assignDiscordSupporterRole(settings, discordUserId, opts = {}) {
  return setDiscordSupporterRole(settings, discordUserId, true, opts);
}

async function revokeDiscordSupporterRole(settings, discordUserId, opts = {}) {
  return setDiscordSupporterRole(settings, discordUserId, false, opts);
}

async function syncSupporterRoleForDiscordUser(
  db,
  settings,
  discordUserId,
  { year, force = false, fetchImpl = fetch } = {}
) {
  if (!force && settings?.discord_supporter_role_enabled !== '1') {
    return { skipped: true, reason: 'disabled' };
  }
  if (!hasValidSupporterRoleConfig(settings)) {
    return { skipped: true, reason: 'unconfigured' };
  }
  const userId = String(discordUserId || '').trim();
  if (!isValidDiscordSnowflake(userId)) {
    return { skipped: true, reason: 'invalid_user_id' };
  }
  const { getApprovedTotalForDiscordUser, getEffectiveActiveYear } = require('./db');
  const targetYear = Number.isInteger(Number(year)) ? Number(year) : getEffectiveActiveYear(settings);
  const total = getApprovedTotalForDiscordUser(db, userId, targetYear);
  const parsedMin = Number(settings?.discord_supporter_min_amount);
  const minAmount = Number.isFinite(parsedMin) && parsedMin > 0 ? parsedMin : 0;
  const qualifies = total > 0 && total >= minAmount;
  const result = await setDiscordSupporterRole(settings, userId, qualifies, { fetchImpl });
  return { ...result, total, min_amount: minAmount, year: targetYear, qualifies };
}

async function sendTestWebhook(webhookUrl, label = 'Public', { fetchImpl = fetch } = {}) {
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    throw new Error('Please enter a valid Discord Webhook URL (https://discord.com/api/webhooks/...)');
  }
  const res = await discordFetch(
    webhookUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: `✅ Homeserver Fundraiser (${label} Webhook Test)`,
            description: 'Your Discord webhook is connected and ready to receive thermometer updates!',
            color: 0x1e4d3b,
            timestamp: new Date().toISOString()
          }
        ],
        allowed_mentions: SAFE_ALLOWED_MENTIONS
      })
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(`Discord returned HTTP ${res.status}: ${res.json?.message || res.text || 'Failed'}`);
  }
  return { ok: true };
}

async function sendTestBotMessage(botToken, channelId, { fetchImpl = fetch } = {}) {
  const token = String(botToken || '').trim();
  const chanId = String(channelId || '').trim();

  if (!isValidDiscordBotToken(token)) {
    throw new Error('Please enter a valid Discord Bot Token');
  }
  if (!isValidDiscordChannelId(chanId)) {
    throw new Error('Please enter a valid Discord Channel ID (17-20 digits)');
  }

  const meRes = await discordFetch(
    `${DISCORD_API_BASE}/users/@me`,
    {
      method: 'GET',
      headers: { Authorization: `Bot ${token}` }
    },
    fetchImpl
  );
  if (!meRes.ok) {
    throw new Error(
      `Discord bot auth failed (${meRes.status}): ${meRes.json?.message || meRes.text || 'Invalid token'}`
    );
  }

  const botUser = meRes.json?.discriminator && meRes.json.discriminator !== '0'
    ? `${meRes.json.username}#${meRes.json.discriminator}`
    : meRes.json?.username || 'Discord Bot';

  const msgRes = await discordFetch(
    `${DISCORD_API_BASE}/channels/${encodeURIComponent(chanId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        embeds: [
          {
            title: '✅ Homeserver Fundraiser (Bot Connected)',
            description: `Authenticated as **${escapeDiscordMarkdown(botUser)}**. Ready to post interactive thermometer updates and handle **Chip in** / **I sent it** buttons!`,
            color: 0x1e4d3b,
            timestamp: new Date().toISOString()
          }
        ],
        allowed_mentions: SAFE_ALLOWED_MENTIONS
      })
    },
    fetchImpl
  );
  if (!msgRes.ok) {
    throw new Error(
      `Discord channel post failed (${msgRes.status}): ${msgRes.json?.message || msgRes.text || 'Check bot permissions'}`
    );
  }

  return { ok: true, bot_user: botUser };
}

/**
 * Serializes outbound Discord updates so concurrent mutations cannot double-POST
 * pinned messages or land PATCHes out of order.
 */
function createDiscordUpdateQueue() {
  let chain = Promise.resolve();
  return function enqueue(taskFn) {
    const next = chain.then(() => taskFn());
    chain = next.catch(() => {});
    return next;
  };
}

module.exports = {
  DISCORD_API_BASE,
  DEFAULT_DISCORD_ELEMENTS,
  DISCORD_ELEMENT_KEYS,
  escapeDiscordMarkdown,
  resolveDiscordElements,
  isValidDiscordWebhookUrl,
  isValidDiscordSnowflake,
  isValidDiscordChannelId,
  isValidDiscordBotToken,
  hasValidBotConfig,
  hasValidSupporterRoleConfig,
  maskWebhookUrl,
  maskBotToken,
  escapeMarkdownUrl,
  formatPresetLabel,
  buildContributeField,
  buildPerksField,
  buildThermometerComponents,
  buildPinnedEmbed,
  syncPinnedThermometerMessage,
  notifyNewDonation,
  notifyMilestonesIfCrossed,
  notifyAdminPendingPledge,
  notifyAdminSecurityEvent,
  sendSupporterThankYouDm,
  assignDiscordSupporterRole,
  revokeDiscordSupporterRole,
  syncSupporterRoleForDiscordUser,
  sendTestWebhook,
  sendTestBotMessage,
  createDiscordUpdateQueue
};
