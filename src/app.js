const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const {
  DEFAULT_MILESTONES,
  DEFAULT_PORTAL_THERMOMETER_CONFIG,
  DEFAULT_PERKS_INTRO,
  getLocalDateString,
  getAllSettings,
  getEffectiveActiveYear,
  setSetting,
  setSettings,
  bumpSessionVersion,
  countAdminUsers,
  getAdminUserByUsername,
  getAdminUserById,
  createAdminUser,
  updateAdminPasswordById,
  touchAdminLogin,
  logAudit,
  listAuditLogs,
  listDonorAliases,
  upsertDonorAlias,
  deleteDonorAlias,
  listDonations,
  listPendingDonations,
  countPendingDonations,
  listDonationYears,
  getDonorLeaderboard,
  countDistinctDonors,
  getDonationById,
  getDonationByExternalId,
  createDonation,
  approveDonation,
  getRolloverForYear,
  upsertRolloverDonation,
  updateDonation,
  deleteDonation,
  resolveDiscordUserIdForDonor,
  getYearlySnapshot,
  saveYearlySnapshot,
  deleteYearlySnapshot,
  listPerkFulfillments,
  upsertPerkFulfillment,
  checkDatabaseHealth,
  backupDatabase,
  safeJsonParse
} = require('./db');
const {
  sanitizeCurrencySymbol,
  sanitizeCurrencyCode,
  resolveTargetForYear,
  syncFromWallos,
  normalizeBaseUrl,
  isValidWallosUrl,
  generateDynamicMilestones,
  computeCoveredThrough
} = require('./wallos');
const {
  COOKIE_NAME,
  SESSION_TTL_MS,
  timingSafeMatch,
  validateUsername,
  validatePassword,
  hashPassword,
  verifyPassword,
  hasLegacyPinConfigured,
  verifyLegacyPin,
  getEffectiveSessionSecret,
  signSessionToken,
  verifySessionToken,
  parseCookies,
  generateSetupToken,
  parseTrustProxySetting,
  getClientIp,
  isSecureRequest,
  checkForwardAuth,
  createRateLimiter,
  createLoginGuard
} = require('./auth');
const {
  parsePresetAmounts,
  getConfiguredPaymentMethods,
  buildPaymentUrls,
  generateQrSvg
} = require('./payments');
const {
  renderThermometerPng,
  resolveDiscordImageConfig,
  getThermometerImageDimensions,
  buildBadgeSvg,
  VALID_THERMO_ACCENTS
} = require('./thermometerImage');
const {
  DISCORD_ELEMENT_KEYS,
  resolveDiscordElements,
  isValidDiscordWebhookUrl,
  isValidDiscordSnowflake,
  isValidDiscordChannelId,
  isValidDiscordBotToken,
  hasValidBotConfig,
  hasValidSupporterRoleConfig,
  maskWebhookUrl,
  maskBotToken,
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
} = require('./discord');
const { createDiscordBotManager } = require('./discordBot');
const { isSafeHttpUrl, sendAdminAlert } = require('./notify');

const VALID_PORTAL_LAYOUTS = new Set(['vertical', 'horizontal', 'compact']);
const PORTAL_TOGGLE_KEYS = [
  'show_scale',
  'show_bulb',
  'show_metrics',
  'show_percent_pill',
  'show_source_badge',
  'show_celebration'
];
const MAX_PENDING_QUEUE = 100;
const PAYOUT_SENSITIVE_KEYS = [
  'venmo_handle',
  'paypal_handle',
  'cashapp_handle',
  'zelle_handle',
  'apple_cash_handle',
  'custom_payment_url'
];
const DISCORD_SYNC_TRIGGER_KEYS = new Set([
  'app_title',
  'app_subtitle',
  'active_year',
  'active_year_mode',
  'target_override',
  'currency_symbol',
  'currency_code',
  'show_milestones',
  'milestones_mode',
  'milestones_json',
  'payments_enabled',
  'venmo_handle',
  'paypal_handle',
  'cashapp_handle',
  'zelle_handle',
  'apple_cash_handle',
  'custom_payment_label',
  'custom_payment_url',
  'preset_amounts_json',
  'fair_share_users',
  'stretch_goal_enabled',
  'stretch_goal_amount',
  'stretch_goal_label',
  'perks_enabled',
  'perks_title',
  'perks_intro',
  'perks_json',
  'public_base_url',
  'discord_elements_json',
  'discord_image_config_json',
  'discord_contribute_note'
]);

function parseBooleanStrict(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  }
  return Boolean(val);
}

function isValidIsoDate(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map((n) => Number.parseInt(n, 10));
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function resolvePortalThermometerConfig(settingsOrConfig = {}) {
  const result = { ...DEFAULT_PORTAL_THERMOMETER_CONFIG };
  let parsed = null;

  if (settingsOrConfig && typeof settingsOrConfig === 'object' && !Array.isArray(settingsOrConfig)) {
    if (Object.prototype.hasOwnProperty.call(settingsOrConfig, 'portal_thermometer_json')) {
      const raw = settingsOrConfig.portal_thermometer_json;
      parsed =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? raw
          : typeof raw === 'string'
            ? safeJsonParse(raw, null)
            : null;
    } else {
      parsed = settingsOrConfig;
    }
  } else if (typeof settingsOrConfig === 'string') {
    parsed = safeJsonParse(settingsOrConfig, null);
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const layout = String(parsed.layout || '').trim().toLowerCase();
    if (VALID_PORTAL_LAYOUTS.has(layout)) result.layout = layout;

    const accent = String(parsed.accent || '').trim().toLowerCase();
    if (VALID_THERMO_ACCENTS.has(accent)) result.accent = accent;

    for (const key of PORTAL_TOGGLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) {
        result[key] = parseBooleanStrict(parsed[key]);
      }
    }
  }

  return result;
}

function parsePerksList(raw) {
  const parsed = Array.isArray(raw) ? raw : safeJsonParse(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((p) => {
      const amt = Math.round(Number(p?.amount) * 100) / 100;
      const title = String(p?.title || '').trim().slice(0, 60);
      const description = String(p?.description || '').trim().slice(0, 180);
      return { amount: amt, title, description };
    })
    .filter((p) => Number.isFinite(p.amount) && p.amount > 0 && p.amount <= 100000 && p.title)
    .sort((a, b) => a.amount - b.amount)
    .slice(0, 12);
}

function parseYear(raw, fallback) {
  const num = Number.parseInt(raw, 10);
  if (Number.isInteger(num) && num >= 2000 && num <= 2100) return num;
  return Number.parseInt(fallback, 10) || new Date().getFullYear();
}

function parsePublicYear(db, settings, rawYear) {
  const activeYear = getEffectiveActiveYear(settings);
  const allowedYears = listDonationYears(db, activeYear, settings.timezone);
  const requested = parseYear(rawYear, activeYear);
  if (allowedYears.includes(requested)) return requested;
  return activeYear;
}

function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatMoneySimple(amount, symbol = '$') {
  const num = Number(amount) || 0;
  return `${symbol}${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function timingSafeStringMatch(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function validateDonationInput(body, partial = false, { timeZone = '' } = {}) {
  const errors = [];
  const out = {};

  if (!partial || body.donor_name !== undefined) {
    const name = String(body.donor_name ?? '').trim();
    if (!name) errors.push('Donor name is required');
    else if (name.length > 100) errors.push('Donor name must be 100 characters or fewer');
    else out.donor_name = name;
  }

  if (!partial || body.amount !== undefined) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
      errors.push('Amount must be a positive number');
    } else {
      out.amount = Math.round(amount * 100) / 100;
    }
  }

  if (!partial || body.donated_at !== undefined) {
    const donatedAt = String(body.donated_at || getLocalDateString(timeZone)).trim();
    if (!isValidIsoDate(donatedAt)) {
      errors.push('Date must be a valid calendar date in YYYY-MM-DD format');
    } else {
      out.donated_at = donatedAt;
    }
  }

  if (!partial || body.year !== undefined || (partial && out.donated_at && body.year === undefined)) {
    const inferredYear = out.donated_at
      ? Number(out.donated_at.slice(0, 4))
      : Number(getLocalDateString(timeZone).slice(0, 4));
    const year = body.year !== undefined ? Number.parseInt(body.year, 10) : inferredYear;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      errors.push('Year must be between 2000 and 2100');
    } else {
      out.year = year;
    }
  }

  if (body.note !== undefined) {
    out.note = String(body.note).trim().slice(0, 280);
  }
  if (body.payment_method !== undefined) {
    out.payment_method = String(body.payment_method).trim().slice(0, 40);
  }
  if (body.is_anonymous_public !== undefined) {
    out.is_anonymous_public = parseBooleanStrict(body.is_anonymous_public);
  }
  if (body.is_recurring !== undefined) {
    out.is_recurring = parseBooleanStrict(body.is_recurring);
  }
  if (body.discord_user_id !== undefined) {
    const uid = String(body.discord_user_id || '').trim();
    if (uid && !/^\d{17,20}$/.test(uid)) {
      errors.push('Discord User ID must be 17-20 digits');
    } else {
      out.discord_user_id = uid;
    }
  }

  return { errors, data: out };
}

function escapeCsvCell(val) {
  let s = String(val ?? '');
  if (/^[\s]*[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

async function buildDashboardPayload(
  db,
  settings,
  year,
  { forceRefresh = false, cacheOnly = false, includeInternalError = false, fetchImpl = fetch } = {}
) {
  const activeYear = getEffectiveActiveYear(settings);
  const years = listDonationYears(db, activeYear, settings.timezone);
  const donations = listDonations(db, year, { includePrivateNames: false, status: 'approved' });
  const leaderboard = getDonorLeaderboard(db, year);
  const distinctDonorCount = countDistinctDonors(db, year);
  const targetInfo = await resolveTargetForYear(db, settings, year, {
    forceRefresh,
    cacheOnly,
    fetchImpl
  });

  const totalRaised = Math.round(donations.reduce((sum, d) => sum + Number(d.amount), 0) * 100) / 100;
  const yearlyTarget = Number(targetInfo.yearly_target) || 0;
  const remaining = Math.max(0, Math.round((yearlyTarget - totalRaised) * 100) / 100);
  const surplus = yearlyTarget > 0 ? Math.max(0, Math.round((totalRaised - yearlyTarget) * 100) / 100) : 0;
  const rawPercent = yearlyTarget > 0 ? Math.round((totalRaised / yearlyTarget) * 1000) / 10 : 0;
  const showBreakdown = settings.show_breakdown !== '0';
  const showMilestones = settings.show_milestones !== '0';
  const milestonesMode = settings.milestones_mode === 'custom' ? 'custom' : 'auto';
  const autoMilestonesInfo = generateDynamicMilestones(targetInfo.subscriptions || []);
  const parsedCustom = safeJsonParse(settings.milestones_json, DEFAULT_MILESTONES);
  const customMilestones = (Array.isArray(parsedCustom) && parsedCustom.length > 0
    ? parsedCustom
    : DEFAULT_MILESTONES
  )
    .slice()
    .sort((a, b) => a.percent - b.percent);
  const activeMilestones =
    milestonesMode === 'custom' ? customMilestones : autoMilestonesInfo.milestones;
  const milestonesSource =
    milestonesMode === 'custom' ? 'custom' : autoMilestonesInfo.source;

  // Stretch Goal
  const stretchEnabled = settings.stretch_goal_enabled === '1';
  const stretchAmount = Math.round((Number.parseFloat(settings.stretch_goal_amount) || 0) * 100) / 100;
  const stretchActive = stretchEnabled && stretchAmount > 0;
  const stretchUnlocked = stretchActive && yearlyTarget > 0 && totalRaised >= yearlyTarget;
  const stretchRaised = stretchUnlocked ? surplus : 0;
  const stretchPercent = stretchUnlocked
    ? Math.round((stretchRaised / stretchAmount) * 1000) / 10
    : 0;

  // Fair Share Estimator
  const fairShareUsers = Number.parseInt(settings.fair_share_users, 10);
  const fairShare =
    Number.isInteger(fairShareUsers) && fairShareUsers >= 2 && yearlyTarget > 0
      ? {
          users: fairShareUsers,
          yearly_per_user: Math.round((yearlyTarget / fairShareUsers) * 100) / 100,
          monthly_per_user: Math.round((yearlyTarget / fairShareUsers / 12) * 100) / 100
        }
      : null;

  // Configured public payment methods (sanitized)
  const paymentMethods = getConfiguredPaymentMethods(settings).map((m) => ({
    id: m.id,
    label: m.label,
    handle: m.handle,
    supports_link: m.supports_link,
    supports_amount: m.supports_amount,
    supports_note: m.supports_note,
    hint: m.hint
  }));

  const giftDonations = donations.filter((d) => !d.is_rollover);
  const giftCount = giftDonations.length;
  const recurringMonthlyTotal =
    Math.round(
      giftDonations
        .filter((d) => d.is_recurring)
        .reduce((sum, d) => sum + Number(d.amount), 0) * 100
    ) / 100;

  const perksEnabled = settings.perks_enabled === '1';
  const perkItems = parsePerksList(settings.perks_json).map((tier) => ({
    ...tier,
    backer_count: leaderboard.filter((entry) => Number(entry.total_amount) >= tier.amount).length
  }));

  const coveredThrough = computeCoveredThrough(
    targetInfo.monthly_breakdown || [],
    totalRaised,
    yearlyTarget,
    year
  );

  const safeSymbol = sanitizeCurrencySymbol(targetInfo.currency_symbol || settings.currency_symbol || '$');
  const safeCode = sanitizeCurrencyCode(targetInfo.currency_code || settings.currency_code || 'USD');

  return {
    app_title: settings.app_title,
    app_subtitle: settings.app_subtitle,
    active_year: activeYear,
    selected_year: year,
    years,
    currency_symbol: safeSymbol,
    currency_code: safeCode,
    yearly_target: yearlyTarget,
    total_raised: totalRaised,
    remaining,
    surplus,
    percent: rawPercent,
    thermometer_percent: Math.min(100, Math.max(0, rawPercent)),
    donor_count: leaderboard.length,
    donation_count: giftCount,
    recurring_monthly_total: recurringMonthlyTotal,
    covered_through: coveredThrough,
    target_source: targetInfo.source,
    is_estimated: Boolean(targetInfo.is_estimated),
    is_frozen: Boolean(targetInfo.is_frozen),
    synced_at: targetInfo.synced_at,
    last_attempt_at: targetInfo.last_attempt_at || targetInfo.synced_at || null,
    wallos_configured: Boolean(settings.wallos_url && settings.wallos_api_key),
    wallos_category_filter: settings.wallos_category_filter || '',
    wallos_error: targetInfo.error_message
      ? includeInternalError
        ? targetInfo.error_message
        : 'Wallos sync temporarily unavailable'
      : '',
    show_breakdown: showBreakdown,
    show_milestones: showMilestones,
    portal_thermometer: resolvePortalThermometerConfig(settings),
    milestones_mode: milestonesMode,
    milestones_source: milestonesSource,
    milestones: activeMilestones,
    stretch_goal: {
      enabled: stretchActive,
      label: settings.stretch_goal_label || '',
      amount: stretchAmount,
      total_with_stretch: stretchActive ? Math.round((yearlyTarget + stretchAmount) * 100) / 100 : yearlyTarget,
      unlocked: stretchUnlocked,
      stretch_raised: stretchRaised,
      stretch_percent: stretchPercent
    },
    fair_share: fairShare,
    perks: {
      enabled: perksEnabled,
      title: String(settings.perks_title || 'Supporter Perks').trim() || 'Supporter Perks',
      intro: String(settings.perks_intro || '').trim(),
      items: perkItems
    },
    payments_enabled: settings.payments_enabled !== '0' && paymentMethods.length > 0,
    payment_methods: paymentMethods,
    preset_amounts: parsePresetAmounts(settings.preset_amounts_json),
    subscriptions: showBreakdown ? targetInfo.subscriptions || [] : [],
    monthly_breakdown: showBreakdown ? targetInfo.monthly_breakdown || [] : [],
    leaderboard,
    donations: donations.map((d) => ({
      id: d.id,
      donor_name: d.display_name,
      amount: d.amount,
      year: d.year,
      donated_at: d.donated_at,
      note: d.public_note,
      payment_method: d.payment_method,
      is_anonymous_public: d.is_anonymous_public,
      is_rollover: d.is_rollover,
      is_recurring: d.is_recurring
    }))
  };
}

function createApp({
  db,
  fetchImpl = fetch,
  enableDiscordBot = false,
  setupToken: explicitSetupToken = null,
  trustProxy: explicitTrustProxy = undefined,
  trustCloudflare: explicitTrustCloudflare = undefined
} = {}) {
  const app = express();
  app.disable('x-powered-by');

  const trustProxy =
    explicitTrustProxy !== undefined
      ? explicitTrustProxy
      : parseTrustProxySetting(process.env.TRUST_PROXY !== undefined ? process.env.TRUST_PROXY : 'loopback');
  const trustCloudflare =
    explicitTrustCloudflare !== undefined
      ? Boolean(explicitTrustCloudflare)
      : String(process.env.TRUST_CLOUDFLARE || '').trim() === '1';

  if (trustProxy !== false) {
    app.set('trust proxy', trustProxy);
  }

  // Optional env-based initial admin account bootstrap (ADMIN_USERNAME + ADMIN_PASSWORD)
  if (countAdminUsers(db) === 0 && process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
    const uCheck = validateUsername(process.env.ADMIN_USERNAME);
    const pCheck = validatePassword(process.env.ADMIN_PASSWORD);
    if (uCheck.ok && pCheck.ok) {
      createAdminUser(db, {
        username: uCheck.value,
        passwordHash: hashPassword(pCheck.value)
      });
      setSetting(db, 'admin_pin_hash', '');
      logAudit(db, {
        action: 'env_bootstrap_admin',
        actor: uCheck.value,
        details: { username: uCheck.value }
      });
    }
  }

  const setupToken = explicitSetupToken || generateSetupToken();
  app.setupToken = setupToken;

  const loginGuard = createLoginGuard({ maxPerIp: 10, windowMs: 15 * 60 * 1000 });
  const checkSetupRate = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000 });
  const checkPledgeRate = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000 });
  const checkAssetRate = createRateLimiter({ maxAttempts: 60, windowMs: 60 * 1000 });
  const enqueueDiscordUpdate = createDiscordUpdateQueue();

  const indexHtmlPath = path.resolve(__dirname, '..', 'public', 'index.html');
  let cachedIndexHtml = '';
  try {
    cachedIndexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  } catch {
    cachedIndexHtml = '';
  }

  const discordBot = createDiscordBotManager({
    db,
    buildDashboard: (settings, year, opts = {}) =>
      buildDashboardPayload(db, settings, year, { ...opts, fetchImpl }),
    validateDonation: (body, partial) =>
      validateDonationInput(body, partial, { timeZone: getAllSettings(db).timezone }),
    fetchImpl,
    enabled: enableDiscordBot
  });
  app.discordBot = discordBot;

  // Security headers middleware (M4)
  app.use((req, res, next) => {
    const isEmbed = req.path === '/embed';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (!isEmbed) {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    const frameAncestors = isEmbed ? "frame-ancestors *" : "frame-ancestors 'none'";
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; ${frameAncestors}`
    );
    next();
  });

  // Mount JSON globally; urlencoded is mounted ONLY on /api/webhooks/kofi to close form CSRF (H3)
  app.use(express.json({ limit: '256kb' }));
  const kofiUrlencoded = express.urlencoded({ extended: false, limit: '64kb' });

  function getReqIp(req) {
    return getClientIp(req, { trustCloudflare, trustProxy });
  }

  function getAdminSession(req) {
    const fwd = checkForwardAuth(req, { trustProxy });
    if (fwd) return fwd;

    // Never honor cookie sessions until an admin account exists
    if (countAdminUsers(db) === 0) return null;

    const settings = getAllSettings(db);
    const cookies = parseCookies(req.headers.cookie);
    const secret = getEffectiveSessionSecret(settings);
    const expectedVersion = Number.parseInt(settings.session_version || '1', 10) || 1;
    const session = verifySessionToken(cookies[COOKIE_NAME], secret, expectedVersion);
    if (!session) return null;
    return { ...session, via: 'cookie' };
  }

  function getAuthModeState(settings) {
    const userCount = countAdminUsers(db);
    if (userCount > 0) {
      return { setup_required: false, legacy_upgrade_required: false };
    }
    if (hasLegacyPinConfigured(settings)) {
      return { setup_required: false, legacy_upgrade_required: true };
    }
    return { setup_required: true, legacy_upgrade_required: false };
  }

  function setAdminCookie(req, res, settings, user) {
    const secret = getEffectiveSessionSecret(settings);
    const sessionVersion = Number.parseInt(settings.session_version || '1', 10) || 1;
    const token = signSessionToken(secret, {
      username: user.username,
      userId: user.id,
      sessionVersion
    });
    const secure = isSecureRequest(req, { trustProxy });
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      maxAge: SESSION_TTL_MS,
      path: '/'
    });
  }

  function requireSameOrigin(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      return res.status(403).json({ error: 'Cross-site request blocked' });
    }

    // Reject form-encoded submissions to JSON admin endpoints
    const contentLen = Number.parseInt(req.headers['content-length'] || '0', 10);
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (contentLen > 0 && ct && !ct.includes('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }

    const settings = getAllSettings(db);
    const allowedHosts = new Set();
    if (req.headers.host) allowedHosts.add(String(req.headers.host).toLowerCase());
    if (settings.public_base_url) {
      try {
        allowedHosts.add(new URL(settings.public_base_url).host.toLowerCase());
      } catch {
        // Ignore invalid base url
      }
    }

    const origin = String(req.headers.origin || '').trim();
    if (origin && allowedHosts.size > 0) {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        if (!allowedHosts.has(originHost)) {
          return res.status(403).json({ error: 'Origin mismatch' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid Origin header' });
      }
    } else if (!origin && req.headers.referer && allowedHosts.size > 0) {
      try {
        const refHost = new URL(String(req.headers.referer)).host.toLowerCase();
        if (!allowedHosts.has(refHost)) {
          return res.status(403).json({ error: 'Referer mismatch' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid Referer header' });
      }
    }

    return next();
  }

  function requireAdmin(req, res, next) {
    const session = getAdminSession(req);
    if (!session) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }
    req.adminSession = session;
    return next();
  }

  function triggerDiscordUpdates(affectedYear, { donation = null, isNewApproved = false, silent = false } = {}) {
    return enqueueDiscordUpdate(async () => {
      try {
        const settings = getAllSettings(db);
        if (
          !isValidDiscordWebhookUrl(settings.discord_webhook_url) &&
          !isValidDiscordWebhookUrl(settings.discord_announcements_webhook_url) &&
          !hasValidBotConfig(settings)
        ) {
          return;
        }

        const activeYear = getEffectiveActiveYear(settings);
        const dashboardForPinned = await buildDashboardPayload(db, settings, activeYear, { fetchImpl });
        const tasks = [];

        if (
          settings.discord_auto_update_pinned !== '0' &&
          (isValidDiscordWebhookUrl(settings.discord_webhook_url) || hasValidBotConfig(settings))
        ) {
          tasks.push(syncPinnedThermometerMessage(db, dashboardForPinned, { fetchImpl }));
        }

        if (isNewApproved && donation && !silent) {
          const dashForEvent =
            Number(affectedYear) === activeYear
              ? dashboardForPinned
              : await buildDashboardPayload(db, settings, Number(affectedYear), { fetchImpl });
          tasks.push(notifyNewDonation(settings, donation, dashForEvent, { fetchImpl }));
          tasks.push(notifyMilestonesIfCrossed(db, settings, dashForEvent, { fetchImpl }));
        }

        const results = await Promise.allSettled(tasks);
        for (const r of results) {
          if (r.status === 'rejected') {
            console.error('[discord]', r.reason?.message || r.reason);
          }
        }
      } catch (err) {
        console.error('[discord]', err?.message || err);
      }
    });
  }

  // ===== Health & Public API =====
  app.get('/api/health', (_req, res) => {
    try {
      const dbOk = checkDatabaseHealth(db);
      if (!dbOk) {
        return res.status(503).json({ ok: false, db: 'error' });
      }
      const settings = getAllSettings(db);
      const botStatus = discordBot.getStatus();
      return res.json({
        ok: true,
        uptime: Math.round(process.uptime()),
        db: 'ok',
        wallos_configured: Boolean(settings.wallos_url && settings.wallos_api_key),
        discord_mode: botStatus.active_mode,
        discord_bot_connected: botStatus.connected
      });
    } catch {
      return res.status(503).json({ ok: false, db: 'error' });
    }
  });

  app.get('/api/dashboard', async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const year = parsePublicYear(db, settings, req.query.year);
      const activeYear = getEffectiveActiveYear(settings);
      const payload = await buildDashboardPayload(db, settings, year, {
        forceRefresh: false,
        cacheOnly: year !== activeYear,
        includeInternalError: false,
        fetchImpl
      });
      res.json(payload);
    } catch {
      res.status(500).json({ error: 'Failed to load dashboard' });
    }
  });

  app.get('/api/widget', async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const year = parsePublicYear(db, settings, req.query.year);
      const dash = await buildDashboardPayload(db, settings, year, {
        cacheOnly: true,
        includeInternalError: false,
        fetchImpl
      });
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({
        title: dash.app_title,
        year: dash.selected_year,
        currency_symbol: dash.currency_symbol,
        currency_code: dash.currency_code,
        raised: dash.total_raised,
        target: dash.yearly_target,
        remaining: dash.remaining,
        percent: dash.percent,
        donors: dash.donor_count,
        gifts: dash.donation_count,
        covered_through: dash.covered_through?.label || '',
        recurring_monthly_total: dash.recurring_monthly_total
      });
    } catch {
      res.status(500).json({ error: 'Failed to load widget data' });
    }
  });

  app.get('/api/badge.svg', async (req, res) => {
    const limit = checkAssetRate(getReqIp(req));
    if (!limit.allowed) {
      return res.status(429).send('Rate limit exceeded');
    }
    try {
      const settings = getAllSettings(db);
      const year = parsePublicYear(db, settings, req.query.year);
      const dash = await buildDashboardPayload(db, settings, year, {
        cacheOnly: true,
        includeInternalError: false,
        fetchImpl
      });
      const svg = buildBadgeSvg(dash);
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=120');
      return res.send(svg);
    } catch {
      return res.status(500).send('Badge error');
    }
  });

  app.get('/api/payments/qr', async (req, res) => {
    const limit = checkAssetRate(getReqIp(req));
    if (!limit.allowed) {
      return res.status(429).json({ error: `Too many requests. Try again in ${limit.retryAfterSec}s.` });
    }
    try {
      const settings = getAllSettings(db);
      const methodId = String(req.query.method || '').trim().toLowerCase();
      const methods = getConfiguredPaymentMethods(settings);
      const found = methods.find((m) => m.id === methodId);
      if (!found) {
        return res.status(404).json({ error: 'Payment method is not configured' });
      }

      const rawAmount = Number(req.query.amount);
      const amount = Number.isFinite(rawAmount) && rawAmount > 0 && rawAmount <= 1000000 ? rawAmount : 0;
      const note = String(req.query.note || '').trim().slice(0, 140);
      const currencyCode = sanitizeCurrencyCode(settings.currency_code || 'USD');

      const urls = buildPaymentUrls(found, { amount, currencyCode, note });
      const svg = await generateQrSvg(urls.qrValue);

      return res.json({
        method: found.id,
        label: found.label,
        handle: found.handle,
        hint: found.hint,
        supports_link: found.supports_link,
        url: urls.url,
        mobile_url: urls.mobileUrl,
        qr_value: urls.qrValue,
        svg
      });
    } catch {
      return res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  app.post('/api/pledges', async (req, res) => {
    const clientIp = getReqIp(req);
    const limit = checkPledgeRate(clientIp);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Too many submissions. Please try again in ${limit.retryAfterSec}s.`
      });
    }

    const body = req.body || {};
    // Honeypot anti-bot field (L4)
    if (typeof body.website === 'string' && body.website.trim().length > 0) {
      return res.status(201).json({
        ok: true,
        message: 'Thanks! Your contribution is queued for quick confirmation by the server admin.'
      });
    }

    if (countPendingDonations(db) >= MAX_PENDING_QUEUE) {
      return res.status(429).json({
        error: 'The confirmation queue is currently full. Please contact the server admin directly.'
      });
    }

    const settings = getAllSettings(db);
    const configuredMethods = getConfiguredPaymentMethods(settings);
    if (settings.payments_enabled === '0' || configuredMethods.length === 0) {
      return res.status(400).json({ error: 'Portal donations are currently disabled' });
    }

    // Validate payment_method against configured methods (fallback to Other if unrecognized)
    const rawMethod = String(body.payment_method || '').trim();
    const matchedMethod = configuredMethods.find(
      (m) => m.label.toLowerCase() === rawMethod.toLowerCase() || m.id === rawMethod.toLowerCase()
    );
    const safeMethod = matchedMethod ? matchedMethod.label : rawMethod ? 'Other' : configuredMethods[0].label;

    // Always use active year (ignore client-supplied year — fixes B7 & L4)
    const activeYear = getEffectiveActiveYear(settings);
    const { errors, data } = validateDonationInput(
      {
        donor_name: body.donor_name,
        amount: body.amount,
        donated_at: getLocalDateString(settings.timezone),
        year: activeYear,
        payment_method: safeMethod,
        note: body.note,
        is_anonymous_public: body.is_anonymous_public,
        is_recurring: body.is_recurring
      },
      false,
      { timeZone: settings.timezone }
    );

    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join('; ') });
    }

    const created = createDonation(db, {
      ...data,
      status: 'pending',
      source: 'portal'
    });

    const sym = sanitizeCurrencySymbol(settings.currency_symbol || '$');
    await sendAdminAlert(
      settings,
      {
        title: 'Pending Portal Donation',
        message: `${created.donor_name} submitted ${formatMoneySimple(created.amount, sym)} via ${created.payment_method}`,
        priority: 3,
        tags: ['moneybag'],
        discordAdminFn: () => notifyAdminPendingPledge(settings, created, { fetchImpl })
      },
      { fetchImpl }
    );

    return res.status(201).json({
      ok: true,
      pending_id: created.id,
      message: 'Thanks! Your contribution is queued for quick confirmation by the server admin.'
    });
  });

  app.get('/api/og-image.png', async (req, res) => {
    const limit = checkAssetRate(getReqIp(req));
    if (!limit.allowed) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    try {
      const settings = getAllSettings(db);
      const year = parsePublicYear(db, settings, req.query.year);
      const payload = await buildDashboardPayload(db, settings, year, {
        forceRefresh: false,
        cacheOnly: true,
        includeInternalError: false,
        fetchImpl
      });
      const png = await renderThermometerPng(payload, settings);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.send(png);
    } catch {
      return res.status(500).json({ error: 'Failed to render thermometer image' });
    }
  });

  app.get('/api/admin/thermometer/preview.png', requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const year = parseYear(req.query.year, getEffectiveActiveYear(settings));
      const payload = await buildDashboardPayload(db, settings, year, {
        forceRefresh: false,
        cacheOnly: true,
        includeInternalError: true,
        fetchImpl
      });
      const baseCfg = resolveDiscordImageConfig(settings);
      const overrides = {};
      if (req.query.layout !== undefined) overrides.layout = String(req.query.layout);
      if (req.query.theme !== undefined) overrides.theme = String(req.query.theme);
      if (req.query.accent !== undefined) overrides.accent = String(req.query.accent);
      for (const key of [
        'show_scale',
        'show_metrics',
        'show_milestones',
        'show_top_supporters',
        'show_stretch_goal',
        'show_footer'
      ]) {
        if (req.query[key] !== undefined) {
          overrides[key] = parseBooleanStrict(req.query[key]);
        }
      }
      const previewCfg = resolveDiscordImageConfig({ ...baseCfg, ...overrides });
      const png = await renderThermometerPng(payload, previewCfg);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(png);
    } catch {
      return res.status(500).json({ error: 'Failed to render preview thermometer image' });
    }
  });

  // Ko-fi webhook: urlencoded mounted strictly here; idempotent on kofi_transaction_id; async Discord updates (B3, H3)
  app.post('/api/webhooks/kofi', kofiUrlencoded, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const expectedToken = String(settings.kofi_verification_token || '').trim();
      if (!expectedToken) {
        return res.status(404).json({ error: 'Ko-fi webhook is not configured' });
      }

      let rawData = req.body?.data;
      if (typeof rawData === 'string') {
        rawData = JSON.parse(rawData);
      } else if (!rawData && req.body && typeof req.body === 'object' && req.body.verification_token) {
        rawData = req.body;
      }

      if (!rawData || typeof rawData !== 'object') {
        return res.status(400).json({ error: 'Invalid Ko-fi payload' });
      }

      if (!timingSafeStringMatch(rawData.verification_token || '', expectedToken)) {
        return res.status(401).json({ error: 'Invalid Ko-fi verification token' });
      }

      const eventType = String(rawData.type || 'Donation').trim().toLowerCase();
      if (eventType && eventType !== 'donation' && eventType !== 'subscription') {
        return res.json({ ok: true, ignored: true, reason: `Unsupported Ko-fi type: ${rawData.type}` });
      }

      const txId = String(rawData.kofi_transaction_id || rawData.message_id || '').trim();
      const externalId = txId ? `kofi:${txId}` : null;
      if (externalId) {
        const existing = getDonationByExternalId(db, externalId);
        if (existing) {
          return res.json({ ok: true, id: existing.id, duplicate: true });
        }
      }

      const amount = Number.parseFloat(rawData.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Invalid donation amount' });
      }

      const donatedAt =
        typeof rawData.timestamp === 'string' && isValidIsoDate(rawData.timestamp.slice(0, 10))
          ? rawData.timestamp.slice(0, 10)
          : getLocalDateString(settings.timezone);
      const donationYear =
        typeof rawData.timestamp === 'string' && isValidIsoDate(rawData.timestamp.slice(0, 10))
          ? parseYear(rawData.timestamp.slice(0, 4), getEffectiveActiveYear(settings))
          : getEffectiveActiveYear(settings);

      const isPrivate = rawData.is_public === false;
      const currencyCode = sanitizeCurrencyCode(rawData.currency || settings.currency_code || 'USD');

      const created = createDonation(db, {
        donor_name: String(rawData.from_name || 'Ko-fi Supporter').trim().slice(0, 100) || 'Ko-fi Supporter',
        amount: Math.round(amount * 100) / 100,
        year: donationYear,
        donated_at: donatedAt,
        note: String(rawData.message || '').trim().slice(0, 280),
        payment_method: 'Ko-fi',
        is_anonymous_public: isPrivate,
        is_note_private: isPrivate,
        is_recurring: eventType === 'subscription',
        status: 'approved',
        source: 'kofi',
        external_id: externalId,
        currency_code: currencyCode
      });

      // Reply immediately so Ko-fi never times out & retries; update Discord asynchronously
      res.json({ ok: true, id: created.id });
      void triggerDiscordUpdates(created.year, { donation: created, isNewApproved: true });
      void syncSupporterRoleSafe(created);
      return undefined;
    } catch (err) {
      return res.status(400).json({ error: err?.message || 'Ko-fi webhook error' });
    }
  });

  // ===== Admin Account Authentication =====
  app.get('/api/auth/status', (req, res) => {
    const settings = getAllSettings(db);
    const session = getAdminSession(req);
    const mode = getAuthModeState(settings);
    res.json({
      authenticated: Boolean(session),
      username: session ? session.username : null,
      via: session ? session.via : null,
      setup_required: mode.setup_required,
      legacy_upgrade_required: mode.legacy_upgrade_required,
      pending_count: session ? countPendingDonations(db) : 0
    });
  });

  app.post('/api/auth/setup', requireSameOrigin, (req, res) => {
    const clientIp = getReqIp(req);
    const limit = checkSetupRate(clientIp);
    if (!limit.allowed) {
      return res.status(429).json({ error: `Too many setup attempts. Try again in ${limit.retryAfterSec}s.` });
    }

    if (countAdminUsers(db) > 0) {
      return res.status(409).json({ error: 'Admin account is already configured. Please sign in.' });
    }

    const settings = getAllSettings(db);
    const mode = getAuthModeState(settings);
    const body = req.body || {};

    let authorized = false;
    if (body.setup_token && timingSafeMatch(String(body.setup_token).trim(), setupToken)) {
      authorized = true;
    } else if (mode.legacy_upgrade_required && body.legacy_pin && verifyLegacyPin(settings, body.legacy_pin)) {
      authorized = true;
    }

    if (!authorized) {
      logAudit(db, {
        action: 'admin_setup_failed',
        actor: 'anonymous',
        ip: clientIp,
        details: { legacy_upgrade: mode.legacy_upgrade_required }
      });
      return res.status(401).json({
        error: mode.legacy_upgrade_required
          ? 'Invalid existing PIN or setup token'
          : 'Invalid setup token. Check your server logs for the startup setup token.'
      });
    }

    const uCheck = validateUsername(body.username);
    if (!uCheck.ok) {
      return res.status(400).json({ error: uCheck.error });
    }
    const pCheck = validatePassword(body.password);
    if (!pCheck.ok) {
      return res.status(400).json({ error: pCheck.error });
    }

    const user = createAdminUser(db, {
      username: uCheck.value,
      passwordHash: hashPassword(pCheck.value)
    });
    setSetting(db, 'admin_pin_hash', '');
    bumpSessionVersion(db);
    touchAdminLogin(db, user.id);

    const freshSettings = getAllSettings(db);
    setAdminCookie(req, res, freshSettings, user);
    logAudit(db, {
      action: mode.legacy_upgrade_required ? 'admin_account_upgraded' : 'admin_account_created',
      actor: user.username,
      ip: clientIp,
      details: { username: user.username }
    });

    return res.status(201).json({
      authenticated: true,
      username: user.username,
      setup_required: false,
      legacy_upgrade_required: false,
      pending_count: countPendingDonations(db)
    });
  });

  app.post('/api/auth/login', requireSameOrigin, async (req, res) => {
    const clientIp = getReqIp(req);
    const limit = loginGuard.check(clientIp);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Too many login attempts. Try again in ${limit.retryAfterSec}s.`
      });
    }

    const settings = getAllSettings(db);
    const mode = getAuthModeState(settings);
    if (mode.setup_required || mode.legacy_upgrade_required) {
      return res.status(409).json({
        error: mode.legacy_upgrade_required
          ? 'Please upgrade your legacy PIN to an admin account first.'
          : 'Initial admin account setup is required.'
      });
    }

    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const user = username ? getAdminUserByUsername(db, username) : null;
    const valid = Boolean(user && verifyPassword(user.password_hash, password));

    if (!valid) {
      const failStats = loginGuard.recordFailure();
      logAudit(db, {
        action: 'admin_login_failed',
        actor: username || 'unknown',
        ip: clientIp,
        details: { consecutive_failures: failStats.consecutiveFailures }
      });
      if (failStats.shouldAlert) {
        void sendAdminAlert(
          settings,
          {
            title: 'Repeated Failed Admin Logins',
            message: `${failStats.consecutiveFailures} consecutive failed admin login attempts (latest username: "${username || 'empty'}") from ${clientIp}.`,
            priority: 5,
            tags: ['rotating_light'],
            discordAdminFn: () =>
              notifyAdminSecurityEvent(
                settings,
                {
                  title: 'Repeated Failed Admin Logins',
                  details: `${failStats.consecutiveFailures} consecutive failed admin login attempts detected.`,
                  ip: clientIp
                },
                { fetchImpl }
              )
          },
          { fetchImpl }
        );
      }
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    loginGuard.recordSuccess();
    touchAdminLogin(db, user.id);
    setAdminCookie(req, res, settings, user);
    logAudit(db, {
      action: 'admin_login_success',
      actor: user.username,
      ip: clientIp
    });

    return res.json({
      authenticated: true,
      username: user.username,
      setup_required: false,
      legacy_upgrade_required: false,
      pending_count: countPendingDonations(db)
    });
  });

  app.post('/api/auth/logout', requireSameOrigin, (_req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/', sameSite: 'strict' });
    res.json({ authenticated: false });
  });

  app.post('/api/auth/logout-all', requireSameOrigin, requireAdmin, (req, res) => {
    const ver = bumpSessionVersion(db);
    logAudit(db, {
      action: 'admin_logout_all',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { session_version: ver }
    });
    res.clearCookie(COOKIE_NAME, { path: '/', sameSite: 'strict' });
    res.json({ ok: true, authenticated: false, session_version: ver });
  });

  app.post('/api/admin/account/password', requireSameOrigin, requireAdmin, async (req, res) => {
    const body = req.body || {};
    const user = req.adminSession.userId
      ? getAdminUserById(db, req.adminSession.userId)
      : getAdminUserByUsername(db, req.adminSession.username);
    if (!user) {
      return res.status(400).json({ error: 'Password changes require a local admin account' });
    }

    if (!verifyPassword(user.password_hash, body.current_password)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    const pCheck = validatePassword(body.new_password);
    if (!pCheck.ok) {
      return res.status(400).json({ error: pCheck.error });
    }

    updateAdminPasswordById(db, user.id, hashPassword(pCheck.value));
    const ver = bumpSessionVersion(db);
    const freshSettings = getAllSettings(db);
    setAdminCookie(req, res, freshSettings, user);

    const ip = getReqIp(req);
    logAudit(db, {
      action: 'admin_password_changed',
      actor: user.username,
      ip,
      details: { session_version: ver }
    });
    void sendAdminAlert(
      freshSettings,
      {
        title: 'Admin Password Changed',
        message: `Admin "${user.username}" changed the account password and revoked older sessions.`,
        priority: 4,
        tags: ['key'],
        discordAdminFn: () =>
          notifyAdminSecurityEvent(
            freshSettings,
            {
              title: 'Admin Password Changed',
              details: `Password updated by ${user.username}. All previous sessions were invalidated.`,
              ip
            },
            { fetchImpl }
          )
      },
      { fetchImpl }
    );

    return res.json({ ok: true, session_version: ver });
  });

  // ===== Admin Overview & CRUD =====
  app.get('/api/admin/overview', requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const activeYear = getEffectiveActiveYear(settings);
      const year = parseYear(req.query.year, activeYear);
      const years = listDonationYears(db, activeYear, settings.timezone);
      const donations = listDonations(db, year, { includePrivateNames: true, status: 'approved' });
      const pendingDonations = listPendingDonations(db);
      const targetInfo = await resolveTargetForYear(db, settings, year, {
        forceRefresh: false,
        fetchImpl
      });
      const autoMilestonesInfo = generateDynamicMilestones(targetInfo.subscriptions || []);
      const parsedCustom = safeJsonParse(settings.milestones_json, DEFAULT_MILESTONES);
      const customMilestones = (Array.isArray(parsedCustom) && parsedCustom.length > 0
        ? parsedCustom
        : DEFAULT_MILESTONES
      )
        .slice()
        .sort((a, b) => a.percent - b.percent);

      const totalRaised = Math.round(donations.reduce((sum, d) => sum + Number(d.amount), 0) * 100) / 100;
      const yearlyTarget = Number(targetInfo.yearly_target) || 0;
      const surplus = yearlyTarget > 0 ? Math.max(0, Math.round((totalRaised - yearlyTarget) * 100) / 100) : 0;
      const existingNextRollover = getRolloverForYear(db, year + 1);
      const discordElements = resolveDiscordElements(settings);
      const yearSnapshot = getYearlySnapshot(db, year);
      const aliases = listDonorAliases(db);
      const fulfillments = listPerkFulfillments(db, year);
      const leaderboard = getDonorLeaderboard(db, year);

      res.json({
        account: {
          username: req.adminSession.username,
          via: req.adminSession.via
        },
        selected_year: year,
        years,
        donations,
        pending_donations: pendingDonations,
        pending_count: pendingDonations.length,
        aliases,
        perk_fulfillments: fulfillments,
        leaderboard,
        year_snapshot: yearSnapshot,
        rollover_preview: {
          eligible: surplus > 0 && year < 2100,
          from_year: year,
          to_year: year + 1,
          surplus,
          existing_rollover_amount: existingNextRollover ? Number(existingNextRollover.amount) : 0
        },
        settings: {
          app_title: settings.app_title,
          app_subtitle: settings.app_subtitle,
          active_year: activeYear,
          active_year_mode: settings.active_year_mode === 'manual' ? 'manual' : 'auto',
          timezone: settings.timezone || '',
          wallos_url: settings.wallos_url,
          wallos_api_key_set: Boolean(settings.wallos_api_key),
          wallos_api_key_preview: settings.wallos_api_key
            ? `••••${settings.wallos_api_key.slice(-4)}`
            : '',
          wallos_category_filter: settings.wallos_category_filter,
          target_override: settings.target_override,
          currency_symbol: sanitizeCurrencySymbol(settings.currency_symbol),
          currency_code: sanitizeCurrencyCode(settings.currency_code),
          show_breakdown: settings.show_breakdown !== '0',
          show_milestones: settings.show_milestones !== '0',
          portal_thermometer: resolvePortalThermometerConfig(settings),
          milestones_mode: settings.milestones_mode === 'custom' ? 'custom' : 'auto',
          milestones: customMilestones,
          auto_milestones: autoMilestonesInfo.milestones,
          auto_milestones_source: autoMilestonesInfo.source,
          // Payments
          payments_enabled: settings.payments_enabled !== '0',
          venmo_handle: settings.venmo_handle || '',
          paypal_handle: settings.paypal_handle || '',
          cashapp_handle: settings.cashapp_handle || '',
          zelle_handle: settings.zelle_handle || '',
          apple_cash_handle: settings.apple_cash_handle || '',
          custom_payment_label: settings.custom_payment_label || '',
          custom_payment_url: settings.custom_payment_url || '',
          preset_amounts: parsePresetAmounts(settings.preset_amounts_json),
          kofi_token_set: Boolean(settings.kofi_verification_token),
          fair_share_users: settings.fair_share_users || '',
          // Stretch goal
          stretch_goal_enabled: settings.stretch_goal_enabled === '1',
          stretch_goal_amount: settings.stretch_goal_amount || '',
          stretch_goal_label: settings.stretch_goal_label || '',
          // Supporter perks
          perks_enabled: settings.perks_enabled === '1',
          perks_title: settings.perks_title || 'Supporter Perks',
          perks_intro: settings.perks_intro ?? DEFAULT_PERKS_INTRO,
          perks: parsePerksList(settings.perks_json),
          // Discord
          public_base_url: settings.public_base_url || '',
          discord_webhook_set: Boolean(settings.discord_webhook_url),
          discord_webhook_preview: maskWebhookUrl(settings.discord_webhook_url),
          discord_pinned_message_id: settings.discord_pinned_message_id || '',
          discord_auto_update_pinned: settings.discord_auto_update_pinned !== '0',
          discord_pin_message: settings.discord_pin_message === '1',
          discord_dm_on_approve: settings.discord_dm_on_approve === '1',
          discord_notify_donations: settings.discord_notify_donations === '1',
          discord_notify_milestones: settings.discord_notify_milestones !== '0',
          discord_admin_webhook_set: Boolean(settings.discord_admin_webhook_url),
          discord_admin_webhook_preview: maskWebhookUrl(settings.discord_admin_webhook_url),
          discord_announcements_webhook_set: Boolean(settings.discord_announcements_webhook_url),
          discord_announcements_webhook_preview: maskWebhookUrl(settings.discord_announcements_webhook_url),
          discord_announcements_channel_id: settings.discord_announcements_channel_id || '',
          discord_include_payment_links: discordElements.payment_links,
          discord_elements: discordElements,
          discord_image_config: resolveDiscordImageConfig(settings),
          discord_contribute_note: settings.discord_contribute_note || '',
          discord_bot_token_set: Boolean(settings.discord_bot_token),
          discord_bot_token_preview: maskBotToken(settings.discord_bot_token),
          discord_channel_id: settings.discord_channel_id || '',
          discord_bot_message_id: settings.discord_bot_message_id || '',
          discord_guild_id: settings.discord_guild_id || '',
          discord_supporter_role_id: settings.discord_supporter_role_id || '',
          discord_supporter_role_enabled: settings.discord_supporter_role_enabled === '1',
          discord_supporter_min_amount: settings.discord_supporter_min_amount || '',
          discord_supporter_role_ready: hasValidSupporterRoleConfig(settings),
          discord_active_mode: hasValidBotConfig(settings)
            ? 'bot'
            : isValidDiscordWebhookUrl(settings.discord_webhook_url)
              ? 'webhook'
              : 'none',
          discord_bot_status: discordBot.getStatus(),
          // ntfy / Gotify
          ntfy_url: settings.ntfy_url || '',
          ntfy_token_set: Boolean(settings.ntfy_token),
          gotify_url: settings.gotify_url || '',
          gotify_token_set: Boolean(settings.gotify_token)
        },
        wallos: {
          source: targetInfo.source,
          yearly_target: targetInfo.yearly_target,
          currency_symbol: targetInfo.currency_symbol,
          currency_code: targetInfo.currency_code,
          synced_at: targetInfo.synced_at,
          last_attempt_at: targetInfo.last_attempt_at,
          is_estimated: Boolean(targetInfo.is_estimated),
          is_frozen: Boolean(targetInfo.is_frozen),
          error_message: targetInfo.error_message,
          categories: targetInfo.categories || [],
          subscription_count: (targetInfo.subscriptions || []).length
        }
      });
    } catch {
      res.status(500).json({ error: 'Failed to load admin overview' });
    }
  });

  async function syncSupporterRoleSafe(donationLike, yearOverride = null) {
    if (!donationLike) return;
    const settings = getAllSettings(db);
    if (settings.discord_supporter_role_enabled !== '1' || !hasValidSupporterRoleConfig(settings)) {
      return;
    }
    const uid = resolveDiscordUserIdForDonor(db, donationLike.donor_name, donationLike.discord_user_id);
    if (!uid) return;
    const activeYear = getEffectiveActiveYear(settings);
    const targetYear = Number.isInteger(Number(yearOverride)) ? Number(yearOverride) : activeYear;
    if (Number(donationLike.year || targetYear) !== activeYear && yearOverride === null) {
      return;
    }
    try {
      await syncSupporterRoleForDiscordUser(db, settings, uid, { year: activeYear, fetchImpl });
    } catch (err) {
      console.error('[discord-supporter-role]', err?.message || err);
    }
  }

  app.post('/api/admin/donations', requireSameOrigin, requireAdmin, async (req, res) => {
    const settings = getAllSettings(db);
    const { errors, data } = validateDonationInput(req.body || {}, false, { timeZone: settings.timezone });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join('; ') });
    }
    const created = createDonation(db, { ...data, status: 'approved', source: 'admin' });
    logAudit(db, {
      action: 'donation_created',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { id: created.id, amount: created.amount, year: created.year }
    });
    await triggerDiscordUpdates(created.year, { donation: created, isNewApproved: true });
    await syncSupporterRoleSafe(created);
    return res.status(201).json({ donation: created });
  });

  app.post('/api/admin/donations/:id/approve', requireSameOrigin, requireAdmin, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid donation ID' });
    }
    const result = approveDonation(db, id);
    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Pending donation not found' });
    }
    if (result.status === 'already_approved') {
      return res.status(409).json({ error: 'Donation is already approved', donation: result.donation });
    }

    const approved = result.donation;
    const silent = parseBooleanStrict(req.body?.silent);
    logAudit(db, {
      action: 'donation_approved',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { id: approved.id, amount: approved.amount, silent }
    });

    await triggerDiscordUpdates(approved.year, { donation: approved, isNewApproved: true, silent });
    await syncSupporterRoleSafe(approved);

    if (approved.discord_user_id) {
      const settings = getAllSettings(db);
      if (settings.discord_dm_on_approve === '1') {
        try {
          const dash = await buildDashboardPayload(db, settings, approved.year, { cacheOnly: true, fetchImpl });
          await sendSupporterThankYouDm(settings, approved.discord_user_id, approved, dash, { fetchImpl });
        } catch (err) {
          console.error('[discord-dm]', err?.message || err);
        }
      }
    }

    return res.json({ ok: true, donation: approved });
  });

  app.put('/api/admin/donations/:id', requireSameOrigin, requireAdmin, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid donation ID' });
    }
    const existing = getDonationById(db, id);
    if (!existing) {
      return res.status(404).json({ error: 'Donation not found' });
    }
    const settings = getAllSettings(db);
    const { errors, data } = validateDonationInput(req.body || {}, true, { timeZone: settings.timezone });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join('; ') });
    }
    const updated = updateDonation(db, id, data);
    logAudit(db, {
      action: 'donation_updated',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { id: updated.id, status: updated.status, amount: updated.amount }
    });
    if (updated.status === 'approved') {
      await triggerDiscordUpdates(updated.year, { isNewApproved: false });
    }
    // Only approved donations in the active year affect @Supporter; skipping pending-only edits
    // avoids revoking a manually granted role.
    const activeYear = getEffectiveActiveYear(settings);
    const touchesSupporter =
      (existing.status === 'approved' || updated.status === 'approved') &&
      (Number(existing.year) === activeYear || Number(updated.year) === activeYear);
    if (touchesSupporter) {
      await syncSupporterRoleSafe(updated, activeYear);
      const prevUid = resolveDiscordUserIdForDonor(db, existing.donor_name, existing.discord_user_id);
      const newUid = resolveDiscordUserIdForDonor(db, updated.donor_name, updated.discord_user_id);
      if (prevUid && prevUid !== newUid) {
        await syncSupporterRoleSafe(existing, activeYear);
      }
    }
    return res.json({ donation: updated });
  });

  app.delete('/api/admin/donations/:id', requireSameOrigin, requireAdmin, async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid donation ID' });
    }
    const existing = getDonationById(db, id);
    const deleted = deleteDonation(db, id);
    if (!deleted) {
      return res.status(404).json({ error: 'Donation not found' });
    }
    logAudit(db, {
      action: 'donation_deleted',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { id, amount: existing?.amount, status: existing?.status }
    });
    if (existing?.status === 'approved') {
      const settings = getAllSettings(db);
      await triggerDiscordUpdates(getEffectiveActiveYear(settings), { isNewApproved: false });
      await syncSupporterRoleSafe(existing);
    }
    return res.json({ ok: true });
  });

  app.post('/api/admin/rollover', requireSameOrigin, requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const fromYear = parseYear(req.body?.from_year, getEffectiveActiveYear(settings));
      const toYear = fromYear + 1;
      if (toYear > 2100) {
        return res.status(400).json({ error: 'Cannot roll over past year 2100' });
      }
      const dash = await buildDashboardPayload(db, settings, fromYear, { fetchImpl });

      if (dash.surplus <= 0) {
        return res.status(400).json({ error: `No surplus available in ${fromYear} to roll over` });
      }

      const requestedAmt =
        req.body?.amount !== undefined && String(req.body.amount).trim() !== ''
          ? Number(req.body.amount)
          : dash.surplus;

      if (!Number.isFinite(requestedAmt) || requestedAmt <= 0) {
        return res.status(400).json({ error: `Invalid rollover amount` });
      }
      if (requestedAmt > dash.surplus + 0.005) {
        return res.status(400).json({ error: `Rollover amount cannot exceed ${fromYear} surplus (${dash.surplus.toFixed(2)})` });
      }

      const rollover = upsertRolloverDonation(db, {
        fromYear,
        toYear,
        amount: requestedAmt
      });

      logAudit(db, {
        action: 'surplus_rolled_over',
        actor: req.adminSession.username,
        ip: getReqIp(req),
        details: { fromYear, toYear, amount: rollover.amount }
      });

      await triggerDiscordUpdates(toYear, { isNewApproved: false });
      return res.json({ ok: true, rollover, from_year: fromYear, to_year: toYear });
    } catch {
      return res.status(500).json({ error: 'Failed to create surplus rollover' });
    }
  });

  app.get('/api/admin/donations/export', requireAdmin, (req, res) => {
    const settings = getAllSettings(db);
    const year = parseYear(req.query.year, getEffectiveActiveYear(settings));
    const donations = listDonations(db, year, { includePrivateNames: true, status: 'approved' });

    const header = [
      'ID',
      'Donor Name',
      'Canonical Name',
      'Amount',
      'Year',
      'Date',
      'Method',
      'Source',
      'Rollover',
      'Recurring',
      'Publicly Anonymous',
      'Note'
    ];
    const lines = [header.map(escapeCsvCell).join(',')];
    for (const d of donations) {
      lines.push(
        [
          d.id,
          d.donor_name,
          d.canonical_name,
          d.amount,
          d.year,
          d.donated_at,
          d.payment_method,
          d.source || 'admin',
          d.is_rollover ? 'yes' : 'no',
          d.is_recurring ? 'yes' : 'no',
          d.is_anonymous_public ? 'yes' : 'no',
          d.note
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="homeserver-donations-${year}.csv"`);
    // Prefix UTF-8 BOM for Excel compatibility (L6)
    res.send(`\uFEFF${lines.join('\n')}`);
  });

  // ===== Admin Settings =====
  app.put('/api/admin/settings', requireSameOrigin, requireAdmin, async (req, res) => {
    const body = req.body || {};
    const existingSettings = getAllSettings(db);
    const updates = {};

    if (body.app_title !== undefined) {
      updates.app_title = String(body.app_title).trim().slice(0, 80) || 'Homeserver Fundraiser';
    }
    if (body.app_subtitle !== undefined) {
      updates.app_subtitle = String(body.app_subtitle).trim().slice(0, 200);
    }
    if (body.active_year_mode !== undefined) {
      updates.active_year_mode = body.active_year_mode === 'manual' ? 'manual' : 'auto';
    }
    if (body.active_year !== undefined) {
      updates.active_year = String(parseYear(body.active_year, new Date().getFullYear()));
    }
    if (body.timezone !== undefined) {
      const tz = String(body.timezone || '').trim().slice(0, 64);
      if (tz) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz });
        } catch {
          return res.status(400).json({ error: 'Invalid IANA timezone (e.g. America/New_York)' });
        }
      }
      updates.timezone = tz;
    }
    if (body.wallos_url !== undefined) {
      const normalized = normalizeBaseUrl(body.wallos_url);
      if (normalized && !isValidWallosUrl(normalized)) {
        return res.status(400).json({ error: 'Wallos URL must be a valid http:// or https:// address' });
      }
      updates.wallos_url = normalized;
    }
    if (body.clear_wallos_api_key === true) {
      updates.wallos_api_key = '';
    } else if (typeof body.wallos_api_key === 'string' && body.wallos_api_key.trim()) {
      updates.wallos_api_key = body.wallos_api_key.trim();
    }
    if (body.wallos_category_filter !== undefined) {
      updates.wallos_category_filter = String(body.wallos_category_filter).trim().slice(0, 80);
    }
    if (body.target_override !== undefined) {
      const raw = String(body.target_override).trim();
      if (!raw) {
        updates.target_override = '';
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 0) {
          return res.status(400).json({ error: 'Target override must be a valid non-negative number' });
        }
        updates.target_override = num === 0 ? '' : String(Math.round(num * 100) / 100);
      }
    }
    if (body.currency_symbol !== undefined) {
      updates.currency_symbol = sanitizeCurrencySymbol(body.currency_symbol, '$');
    }
    if (body.currency_code !== undefined) {
      updates.currency_code = sanitizeCurrencyCode(body.currency_code, 'USD');
    }
    if (body.show_breakdown !== undefined) {
      updates.show_breakdown = parseBooleanStrict(body.show_breakdown) ? '1' : '0';
    }
    if (body.show_milestones !== undefined) {
      updates.show_milestones = parseBooleanStrict(body.show_milestones) ? '1' : '0';
    }
    if (body.milestones_mode !== undefined) {
      updates.milestones_mode = body.milestones_mode === 'custom' ? 'custom' : 'auto';
    }
    if (Array.isArray(body.milestones)) {
      const cleaned = body.milestones
        .map((m) => ({
          percent: Math.round(Math.min(200, Math.max(1, Number(m.percent) || 0))),
          label: String(m.label || '').trim().slice(0, 60)
        }))
        .filter((m) => m.percent > 0 && m.label)
        .sort((a, b) => a.percent - b.percent);
      if (cleaned.length > 0) {
        updates.milestones_json = JSON.stringify(cleaned);
        if (body.milestones_mode === undefined) {
          updates.milestones_mode = 'custom';
        }
      } else if (updates.milestones_mode === 'custom') {
        return res.status(400).json({ error: 'Add at least one milestone with a percentage and label' });
      }
    }

    // Payments settings
    if (body.payments_enabled !== undefined) {
      updates.payments_enabled = parseBooleanStrict(body.payments_enabled) ? '1' : '0';
    }
    if (body.venmo_handle !== undefined) {
      updates.venmo_handle = String(body.venmo_handle).trim().slice(0, 80);
    }
    if (body.paypal_handle !== undefined) {
      updates.paypal_handle = String(body.paypal_handle).trim().slice(0, 120);
    }
    if (body.cashapp_handle !== undefined) {
      updates.cashapp_handle = String(body.cashapp_handle).trim().slice(0, 80);
    }
    if (body.zelle_handle !== undefined) {
      updates.zelle_handle = String(body.zelle_handle).trim().slice(0, 120);
    }
    if (body.apple_cash_handle !== undefined) {
      updates.apple_cash_handle = String(body.apple_cash_handle).trim().slice(0, 120);
    }
    if (body.custom_payment_label !== undefined) {
      updates.custom_payment_label = String(body.custom_payment_label).trim().slice(0, 40);
    }
    if (body.custom_payment_url !== undefined) {
      const rawCustom = String(body.custom_payment_url).trim().slice(0, 300);
      if (rawCustom && !/^https?:\/\//i.test(rawCustom)) {
        return res.status(400).json({ error: 'Custom payment URL must start with http:// or https://' });
      }
      updates.custom_payment_url = rawCustom;
    }
    if (body.preset_amounts !== undefined) {
      const list = Array.isArray(body.preset_amounts)
        ? body.preset_amounts
        : String(body.preset_amounts)
            .split(',')
            .map((v) => Number(v.trim()));
      const cleaned = list
        .map((n) => Math.round(Number(n) * 100) / 100)
        .filter((n) => Number.isFinite(n) && n > 0 && n <= 100000)
        .slice(0, 8);
      if (cleaned.length === 0) {
        return res.status(400).json({ error: 'Enter at least one valid positive preset amount' });
      }
      updates.preset_amounts_json = JSON.stringify(cleaned);
    }
    if (body.clear_kofi_token === true) {
      updates.kofi_verification_token = '';
    } else if (typeof body.kofi_verification_token === 'string' && body.kofi_verification_token.trim()) {
      updates.kofi_verification_token = body.kofi_verification_token.trim().slice(0, 200);
    }

    // Require current_password re-authentication when changing payout handles (M5)
    const changedPayoutKeys = PAYOUT_SENSITIVE_KEYS.filter(
      (k) => updates[k] !== undefined && String(updates[k]) !== String(existingSettings[k] || '')
    );
    if (changedPayoutKeys.length > 0 && req.adminSession.via === 'cookie') {
      const user = req.adminSession.userId
        ? getAdminUserById(db, req.adminSession.userId)
        : getAdminUserByUsername(db, req.adminSession.username);
      if (user && !verifyPassword(user.password_hash, body.current_password)) {
        return res.status(403).json({
          error: 'Confirm your current password to change payout handles or payment URLs',
          requires_password: true
        });
      }
    }

    // Fair share & Stretch Goal
    if (body.fair_share_users !== undefined) {
      const raw = String(body.fair_share_users).trim();
      if (!raw) {
        updates.fair_share_users = '';
      } else {
        const num = Number.parseInt(raw, 10);
        if (!Number.isInteger(num) || num < 0 || num > 10000) {
          return res.status(400).json({ error: 'Fair share users must be a whole number (0 or 2+)' });
        }
        updates.fair_share_users = num < 2 ? '' : String(num);
      }
    }
    if (body.stretch_goal_enabled !== undefined) {
      updates.stretch_goal_enabled = parseBooleanStrict(body.stretch_goal_enabled) ? '1' : '0';
    }
    if (body.stretch_goal_amount !== undefined) {
      const raw = String(body.stretch_goal_amount).trim();
      if (!raw) {
        updates.stretch_goal_amount = '';
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 0) {
          return res.status(400).json({ error: 'Stretch goal amount must be a non-negative number' });
        }
        updates.stretch_goal_amount = num === 0 ? '' : String(Math.round(num * 100) / 100);
      }
    }
    if (body.stretch_goal_label !== undefined) {
      updates.stretch_goal_label = String(body.stretch_goal_label).trim().slice(0, 80);
    }

    // Supporter perks
    if (body.perks_enabled !== undefined) {
      updates.perks_enabled = parseBooleanStrict(body.perks_enabled) ? '1' : '0';
    }
    if (body.perks_title !== undefined) {
      updates.perks_title = String(body.perks_title).trim().slice(0, 80) || 'Supporter Perks';
    }
    if (body.perks_intro !== undefined) {
      updates.perks_intro = String(body.perks_intro).trim().slice(0, 320);
    }
    if (Array.isArray(body.perks)) {
      const cleanedPerks = [];
      for (const rawPerk of body.perks) {
        const title = String(rawPerk?.title || '').trim().slice(0, 60);
        const description = String(rawPerk?.description || '').trim().slice(0, 180);
        const rawAmt = String(rawPerk?.amount ?? '').trim();
        if (!title && !description && !rawAmt) continue;
        const amt = Math.round(Number(rawPerk?.amount) * 100) / 100;
        if (!title || !Number.isFinite(amt) || amt <= 0 || amt > 100000) {
          return res.status(400).json({ error: 'Each perk tier requires a positive amount and a title' });
        }
        cleanedPerks.push({ amount: amt, title, description });
      }
      cleanedPerks.sort((a, b) => a.amount - b.amount);
      updates.perks_json = JSON.stringify(cleanedPerks.slice(0, 12));
    }

    // Discord settings
    if (body.public_base_url !== undefined) {
      const rawBase = normalizeBaseUrl(body.public_base_url);
      if (rawBase && !/^https?:\/\//i.test(rawBase)) {
        return res.status(400).json({ error: 'Public portal URL must start with http:// or https://' });
      }
      updates.public_base_url = rawBase;
    }
    if (body.clear_discord_webhook === true) {
      updates.discord_webhook_url = '';
      updates.discord_pinned_message_id = '';
    } else if (typeof body.discord_webhook_url === 'string' && body.discord_webhook_url.trim()) {
      const url = body.discord_webhook_url.trim();
      if (!isValidDiscordWebhookUrl(url)) {
        return res.status(400).json({ error: 'Invalid Discord Webhook URL' });
      }
      updates.discord_webhook_url = url;
      if (existingSettings.discord_webhook_url !== url) {
        updates.discord_pinned_message_id = '';
      }
    }
    if (body.clear_discord_admin_webhook === true) {
      updates.discord_admin_webhook_url = '';
    } else if (typeof body.discord_admin_webhook_url === 'string' && body.discord_admin_webhook_url.trim()) {
      const url = body.discord_admin_webhook_url.trim();
      if (!isValidDiscordWebhookUrl(url)) {
        return res.status(400).json({ error: 'Invalid Admin Discord Webhook URL' });
      }
      updates.discord_admin_webhook_url = url;
    }
    if (body.clear_discord_announcements_webhook === true) {
      updates.discord_announcements_webhook_url = '';
    } else if (
      typeof body.discord_announcements_webhook_url === 'string' &&
      body.discord_announcements_webhook_url.trim()
    ) {
      const url = body.discord_announcements_webhook_url.trim();
      if (!isValidDiscordWebhookUrl(url)) {
        return res.status(400).json({ error: 'Invalid Announcements Discord Webhook URL' });
      }
      updates.discord_announcements_webhook_url = url;
    }
    if (body.discord_announcements_channel_id !== undefined) {
      const chanId = String(body.discord_announcements_channel_id || '').trim();
      if (chanId && !isValidDiscordChannelId(chanId)) {
        return res.status(400).json({ error: 'Announcements Channel ID must be 17–20 digits' });
      }
      updates.discord_announcements_channel_id = chanId;
    }

    if (body.discord_auto_update_pinned !== undefined) {
      updates.discord_auto_update_pinned = parseBooleanStrict(body.discord_auto_update_pinned) ? '1' : '0';
    }
    if (body.discord_pin_message !== undefined) {
      updates.discord_pin_message = parseBooleanStrict(body.discord_pin_message) ? '1' : '0';
    }
    if (body.discord_dm_on_approve !== undefined) {
      updates.discord_dm_on_approve = parseBooleanStrict(body.discord_dm_on_approve) ? '1' : '0';
    }
    if (body.discord_notify_donations !== undefined) {
      updates.discord_notify_donations = parseBooleanStrict(body.discord_notify_donations) ? '1' : '0';
    }
    if (body.discord_notify_milestones !== undefined) {
      updates.discord_notify_milestones = parseBooleanStrict(body.discord_notify_milestones) ? '1' : '0';
    }

    const hasDiscordElementsObj =
      body.discord_elements && typeof body.discord_elements === 'object' && !Array.isArray(body.discord_elements);
    if (hasDiscordElementsObj || body.discord_include_payment_links !== undefined) {
      const mergedElements = resolveDiscordElements(existingSettings);
      if (hasDiscordElementsObj) {
        for (const key of DISCORD_ELEMENT_KEYS) {
          if (Object.prototype.hasOwnProperty.call(body.discord_elements, key)) {
            mergedElements[key] = parseBooleanStrict(body.discord_elements[key]);
          }
        }
      }
      if (
        body.discord_include_payment_links !== undefined &&
        !(hasDiscordElementsObj && Object.prototype.hasOwnProperty.call(body.discord_elements, 'payment_links'))
      ) {
        mergedElements.payment_links = parseBooleanStrict(body.discord_include_payment_links);
      }
      updates.discord_elements_json = JSON.stringify(mergedElements);
      updates.discord_include_payment_links = mergedElements.payment_links ? '1' : '0';
    }
    if (body.discord_image_config && typeof body.discord_image_config === 'object' && !Array.isArray(body.discord_image_config)) {
      const currentCfg = resolveDiscordImageConfig(existingSettings);
      const nextCfg = resolveDiscordImageConfig({ ...currentCfg, ...body.discord_image_config });
      updates.discord_image_config_json = JSON.stringify(nextCfg);
    }
    if (body.portal_thermometer && typeof body.portal_thermometer === 'object' && !Array.isArray(body.portal_thermometer)) {
      const currentPortalCfg = resolvePortalThermometerConfig(existingSettings);
      const nextPortalCfg = resolvePortalThermometerConfig({ ...currentPortalCfg, ...body.portal_thermometer });
      updates.portal_thermometer_json = JSON.stringify(nextPortalCfg);
    }
    if (body.discord_contribute_note !== undefined) {
      updates.discord_contribute_note = String(body.discord_contribute_note).trim().slice(0, 200);
    }

    // ntfy & Gotify settings (Phase 3)
    if (body.ntfy_url !== undefined) {
      const u = String(body.ntfy_url || '').trim().slice(0, 300);
      if (u && !isSafeHttpUrl(u)) {
        return res.status(400).json({ error: 'Invalid ntfy URL' });
      }
      updates.ntfy_url = u;
    }
    if (body.clear_ntfy_token === true) {
      updates.ntfy_token = '';
    } else if (typeof body.ntfy_token === 'string' && body.ntfy_token.trim()) {
      updates.ntfy_token = body.ntfy_token.trim().slice(0, 200);
    }
    if (body.gotify_url !== undefined) {
      const u = normalizeBaseUrl(body.gotify_url).slice(0, 300);
      if (u && !isSafeHttpUrl(u)) {
        return res.status(400).json({ error: 'Invalid Gotify URL' });
      }
      updates.gotify_url = u;
    }
    if (body.clear_gotify_token === true) {
      updates.gotify_token = '';
    } else if (typeof body.gotify_token === 'string' && body.gotify_token.trim()) {
      updates.gotify_token = body.gotify_token.trim().slice(0, 200);
    }

    let botSettingsChanged = false;
    if (body.clear_discord_bot === true) {
      updates.discord_bot_token = '';
      updates.discord_channel_id = '';
      updates.discord_bot_message_id = '';
      botSettingsChanged = true;
    } else {
      if (typeof body.discord_bot_token === 'string' && body.discord_bot_token.trim()) {
        const token = body.discord_bot_token.trim();
        if (!isValidDiscordBotToken(token)) {
          return res.status(400).json({ error: 'Invalid Discord Bot Token' });
        }
        updates.discord_bot_token = token;
        botSettingsChanged = true;
      }
      if (body.discord_channel_id !== undefined) {
        const chanId = String(body.discord_channel_id || '').trim();
        if (chanId && !isValidDiscordChannelId(chanId)) {
          return res.status(400).json({ error: 'Discord Channel ID must be a 17-20 digit ID' });
        }
        updates.discord_channel_id = chanId;
        if (existingSettings.discord_channel_id !== chanId) {
          updates.discord_bot_message_id = '';
        }
        botSettingsChanged = true;
      }
      if (body.discord_guild_id !== undefined) {
        const guildId = String(body.discord_guild_id || '').trim();
        if (guildId && !isValidDiscordSnowflake(guildId)) {
          return res.status(400).json({ error: 'Discord Server (Guild) ID must be a 17-20 digit ID' });
        }
        updates.discord_guild_id = guildId;
      }
      if (body.discord_supporter_role_id !== undefined) {
        const roleId = String(body.discord_supporter_role_id || '').trim();
        if (roleId && !isValidDiscordSnowflake(roleId)) {
          return res.status(400).json({ error: 'Discord Supporter Role ID must be a 17-20 digit ID' });
        }
        updates.discord_supporter_role_id = roleId;
      }
      if (body.discord_supporter_role_enabled !== undefined) {
        updates.discord_supporter_role_enabled = parseBooleanStrict(body.discord_supporter_role_enabled) ? '1' : '0';
      }
      if (body.discord_supporter_min_amount !== undefined) {
        const rawMin = String(body.discord_supporter_min_amount ?? '').trim();
        if (rawMin === '') {
          updates.discord_supporter_min_amount = '';
        } else {
          const parsedMin = Number(rawMin);
          if (!Number.isFinite(parsedMin) || parsedMin < 0 || parsedMin > 1000000) {
            return res.status(400).json({ error: 'Supporter minimum amount must be a non-negative number' });
          }
          updates.discord_supporter_min_amount = parsedMin === 0 ? '' : String(Math.round(parsedMin * 100) / 100);
        }
      }
    }

    setSettings(db, updates);
    if (botSettingsChanged) {
      discordBot.reconcile();
    }

    const updatedKeys = Object.keys(updates);
    if (updatedKeys.length > 0) {
      const ip = getReqIp(req);
      logAudit(db, {
        action: 'settings_updated',
        actor: req.adminSession.username,
        ip,
        details: { keys: updatedKeys }
      });

      const securitySensitiveChanged =
        changedPayoutKeys.length > 0 ||
        updates.discord_webhook_url !== undefined ||
        updates.discord_admin_webhook_url !== undefined ||
        updates.discord_bot_token !== undefined ||
        updates.wallos_url !== undefined ||
        updates.wallos_api_key !== undefined;

      if (securitySensitiveChanged) {
        const freshSettings = getAllSettings(db);
        const changedSummary = [
          ...changedPayoutKeys,
          ...(updates.discord_webhook_url !== undefined ? ['discord_webhook_url'] : []),
          ...(updates.discord_admin_webhook_url !== undefined ? ['discord_admin_webhook_url'] : []),
          ...(updates.discord_bot_token !== undefined ? ['discord_bot_token'] : []),
          ...(updates.wallos_url !== undefined ? ['wallos_url'] : []),
          ...(updates.wallos_api_key !== undefined ? ['wallos_api_key'] : [])
        ];
        void sendAdminAlert(
          freshSettings,
          {
            title: 'Sensitive Fundraiser Settings Changed',
            message: `Admin "${req.adminSession.username}" updated: ${changedSummary.join(', ')}`,
            priority: 4,
            tags: ['warning'],
            discordAdminFn: () =>
              notifyAdminSecurityEvent(
                existingSettings,
                {
                  title: 'Sensitive Settings Updated',
                  details: `Updated by ${req.adminSession.username}: ${changedSummary.join(', ')}`,
                  ip
                },
                { fetchImpl }
              )
          },
          { fetchImpl }
        );
      }

      // B6: Auto-sync already-posted pinned Discord thermometer when display-affecting settings change
      const shouldSyncDiscord = updatedKeys.some((k) => DISCORD_SYNC_TRIGGER_KEYS.has(k));
      if (shouldSyncDiscord) {
        const freshSettings = getAllSettings(db);
        const hasExistingPinned = Boolean(
          freshSettings.discord_bot_message_id || freshSettings.discord_pinned_message_id
        );
        if (hasExistingPinned) {
          void triggerDiscordUpdates(getEffectiveActiveYear(freshSettings), { isNewApproved: false });
        }
      }
    }

    return res.json({ ok: true });
  });

  // ===== Discord & Wallos Admin Actions =====
  app.post('/api/admin/discord/sync', requireSameOrigin, requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const year = parseYear(req.body?.year ?? req.query.year, getEffectiveActiveYear(settings));
      const forceCreate = parseBooleanStrict(req.body?.force_new);
      const dashboardData = await buildDashboardPayload(db, settings, year, { fetchImpl });
      const result = await enqueueDiscordUpdate(() =>
        syncPinnedThermometerMessage(db, dashboardData, {
          forceCreate,
          fetchImpl
        })
      );
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Discord sync failed' });
    }
  });

  app.post('/api/admin/discord/supporter-role', requireSameOrigin, requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const discordUserId = String(req.body?.discord_user_id || '').trim();
      const action = String(req.body?.action || 'sync').trim().toLowerCase();
      if (!isValidDiscordSnowflake(discordUserId)) {
        return res.status(400).json({ error: 'Discord User ID must be 17-20 digits' });
      }
      if (!hasValidSupporterRoleConfig(settings)) {
        return res.status(400).json({
          error: 'Configure Discord Bot Token, Server (Guild) ID, and Supporter Role ID first'
        });
      }

      let result;
      if (action === 'assign') {
        result = await assignDiscordSupporterRole(settings, discordUserId, { fetchImpl });
      } else if (action === 'revoke') {
        result = await revokeDiscordSupporterRole(settings, discordUserId, { fetchImpl });
      } else if (action === 'sync') {
        const year = parseYear(req.body?.year, getEffectiveActiveYear(settings));
        result = await syncSupporterRoleForDiscordUser(db, settings, discordUserId, {
          year,
          force: true,
          fetchImpl
        });
      } else {
        return res.status(400).json({ error: 'Action must be assign, revoke, or sync' });
      }

      logAudit(db, {
        action: 'discord_supporter_role_updated',
        actor: req.adminSession.username,
        ip: getReqIp(req),
        details: { discord_user_id: discordUserId, requested: action, result: result.action || 'skipped' }
      });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Discord supporter role update failed' });
    }
  });

  app.post('/api/admin/discord/test', requireSameOrigin, requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      if (req.body?.target === 'bot') {
        const suppliedToken = typeof req.body?.bot_token === 'string' ? req.body.bot_token.trim() : '';
        const suppliedChannel = typeof req.body?.channel_id === 'string' ? req.body.channel_id.trim() : '';
        // H3: Prevent testing an arbitrary channel using the stored bot token
        if (suppliedChannel && suppliedChannel !== settings.discord_channel_id && !suppliedToken) {
          return res.status(400).json({
            error: 'Re-enter the Discord Bot Token when testing a different channel ID'
          });
        }
        const candidateToken = suppliedToken || settings.discord_bot_token;
        const candidateChannel = suppliedChannel || settings.discord_channel_id;
        const botRes = await sendTestBotMessage(candidateToken, candidateChannel, { fetchImpl });
        return res.json({ ok: true, bot_user: botRes.bot_user });
      }

      const target =
        req.body?.target === 'admin'
          ? 'admin'
          : req.body?.target === 'announcements'
            ? 'announcements'
            : 'public';
      const candidateUrl =
        typeof req.body?.webhook_url === 'string' && req.body.webhook_url.trim()
          ? req.body.webhook_url.trim()
          : target === 'admin'
            ? settings.discord_admin_webhook_url
            : target === 'announcements'
              ? settings.discord_announcements_webhook_url
              : settings.discord_webhook_url;

      const label =
        target === 'admin'
          ? 'Admin Alerts'
          : target === 'announcements'
            ? 'Announcements'
            : 'Thermometer';
      await sendTestWebhook(candidateUrl, label, { fetchImpl });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Discord webhook test failed' });
    }
  });

  app.post('/api/admin/wallos/sync', requireSameOrigin, requireAdmin, async (req, res) => {
    try {
      const settings = getAllSettings(db);
      const year = parseYear(req.body?.year ?? req.query.year, getEffectiveActiveYear(settings));

      const suppliedUrl = req.body?.wallos_url !== undefined ? normalizeBaseUrl(req.body.wallos_url) : undefined;
      const suppliedKey = typeof req.body?.wallos_api_key === 'string' ? req.body.wallos_api_key.trim() : '';

      const probeUrl = suppliedUrl !== undefined ? suppliedUrl : settings.wallos_url;
      if (!isValidWallosUrl(probeUrl)) {
        return res.status(400).json({ error: 'Wallos URL must be a valid http:// or https:// address' });
      }

      // H3 / L2: Never send the saved wallos_api_key to a different/unsaved Wallos URL!
      if (suppliedUrl !== undefined && suppliedUrl !== normalizeBaseUrl(settings.wallos_url) && !suppliedKey) {
        return res.status(400).json({
          error: 'Re-enter your Wallos API key when testing or switching to a different Wallos URL'
        });
      }

      const probeKey = suppliedKey || settings.wallos_api_key;
      const probeFilter =
        req.body?.wallos_category_filter !== undefined
          ? String(req.body.wallos_category_filter).trim()
          : settings.wallos_category_filter;

      if (req.body?.test_only) {
        const result = await syncFromWallos({
          wallosUrl: probeUrl,
          apiKey: probeKey,
          year,
          categoryFilter: probeFilter,
          fetchImpl
        });
        return res.json({ ok: true, preview: result });
      }

      if (suppliedUrl !== undefined) setSetting(db, 'wallos_url', probeUrl);
      if (suppliedKey) setSetting(db, 'wallos_api_key', probeKey);
      if (req.body?.wallos_category_filter !== undefined) {
        setSetting(db, 'wallos_category_filter', probeFilter);
      }

      const freshSettings = getAllSettings(db);
      const result = await resolveTargetForYear(db, freshSettings, year, {
        forceRefresh: true,
        fetchImpl
      });
      if (result.error_message) {
        return res.status(502).json({ error: result.error_message, result });
      }
      await triggerDiscordUpdates(year, { isNewApproved: false });
      return res.json({ ok: true, result });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Wallos sync failed' });
    }
  });

  // ===== Phase 3 Admin Endpoints: Audit, Aliases, Perks Fulfillment, Year Snapshots, Backups =====
  app.get('/api/admin/audit', requireAdmin, (req, res) => {
    const limit = Number.parseInt(req.query.limit, 10) || 100;
    res.json({ logs: listAuditLogs(db, limit) });
  });

  app.get('/api/admin/aliases', requireAdmin, (_req, res) => {
    res.json({ aliases: listDonorAliases(db) });
  });

  app.post('/api/admin/aliases', requireSameOrigin, requireAdmin, (req, res) => {
    const aliasName = String(req.body?.alias_name || '').trim();
    const canonicalName = String(req.body?.canonical_name || '').trim();
    const discordUserId = String(req.body?.discord_user_id || '').trim();
    if (!aliasName || !canonicalName) {
      return res.status(400).json({ error: 'Both alias_name and canonical_name are required' });
    }
    if (discordUserId && !/^\d{17,20}$/.test(discordUserId)) {
      return res.status(400).json({ error: 'Discord user ID must be 17–20 digits' });
    }
    const saved = upsertDonorAlias(db, { aliasName, canonicalName, discordUserId });
    logAudit(db, {
      action: 'donor_alias_saved',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { alias: saved.alias_name, canonical: saved.canonical_name }
    });
    return res.status(201).json({ ok: true, alias: saved });
  });

  app.delete('/api/admin/aliases/:id', requireSameOrigin, requireAdmin, (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid alias ID' });
    }
    const deleted = deleteDonorAlias(db, id);
    if (!deleted) return res.status(404).json({ error: 'Alias not found' });
    return res.json({ ok: true });
  });

  app.get('/api/admin/perks/fulfillment', requireAdmin, (req, res) => {
    const settings = getAllSettings(db);
    const year = parseYear(req.query.year, getEffectiveActiveYear(settings));
    res.json({ year, items: listPerkFulfillments(db, year) });
  });

  app.put('/api/admin/perks/fulfillment', requireSameOrigin, requireAdmin, (req, res) => {
    const settings = getAllSettings(db);
    const year = parseYear(req.body?.year, getEffectiveActiveYear(settings));
    const donorName = String(req.body?.donor_name || '').trim();
    const perkTitle = String(req.body?.perk_title || '').trim();
    if (!donorName || !perkTitle) {
      return res.status(400).json({ error: 'donor_name and perk_title are required' });
    }
    const item = upsertPerkFulfillment(db, {
      year,
      donorName,
      perkTitle,
      fulfilled: parseBooleanStrict(req.body?.fulfilled),
      expiresAt: req.body?.expires_at || null,
      note: req.body?.note || ''
    });
    return res.json({ ok: true, item });
  });

  app.post('/api/admin/years/:year/freeze', requireSameOrigin, requireAdmin, async (req, res) => {
    const settings = getAllSettings(db);
    const year = parseYear(req.params.year, getEffectiveActiveYear(settings));
    const targetInfo = await resolveTargetForYear(db, settings, year, { cacheOnly: false, fetchImpl });
    const overrideVal =
      req.body?.target_override !== undefined && String(req.body.target_override).trim() !== ''
        ? Number(req.body.target_override)
        : null;
    if (overrideVal !== null && (!Number.isFinite(overrideVal) || overrideVal <= 0)) {
      return res.status(400).json({ error: 'Per-year target override must be a positive number' });
    }
    const snapshot = saveYearlySnapshot(db, {
      year,
      yearlyTarget: overrideVal ?? targetInfo.yearly_target,
      targetOverride: overrideVal,
      currencySymbol: targetInfo.currency_symbol,
      currencyCode: targetInfo.currency_code,
      source: 'frozen'
    });
    logAudit(db, {
      action: 'year_frozen',
      actor: req.adminSession.username,
      ip: getReqIp(req),
      details: { year, yearly_target: snapshot.yearly_target }
    });
    return res.json({ ok: true, snapshot });
  });

  app.delete('/api/admin/years/:year/freeze', requireSameOrigin, requireAdmin, (req, res) => {
    const settings = getAllSettings(db);
    const year = parseYear(req.params.year, getEffectiveActiveYear(settings));
    deleteYearlySnapshot(db, year);
    return res.json({ ok: true });
  });

  app.get('/api/admin/backup/json', requireAdmin, (req, res) => {
    const settings = getAllSettings(db);
    // Redact secret keys from JSON export
    const safeSettings = { ...settings };
    for (const secretKey of [
      'session_secret',
      'admin_pin_hash',
      'wallos_api_key',
      'kofi_verification_token',
      'discord_webhook_url',
      'discord_admin_webhook_url',
      'discord_announcements_webhook_url',
      'discord_bot_token',
      'ntfy_token',
      'gotify_token'
    ]) {
      delete safeSettings[secretKey];
    }
    const allDonations = db.prepare('SELECT * FROM donations ORDER BY year DESC, donated_at DESC, id DESC').all();
    const aliases = listDonorAliases(db);
    const snapshots = db.prepare('SELECT * FROM yearly_snapshots ORDER BY year DESC').all();
    const fulfillments = db.prepare('SELECT * FROM perk_fulfillments ORDER BY year DESC').all();

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="homeserver-fundraiser-backup-${getLocalDateString(settings.timezone)}.json"`
    );
    res.send(
      JSON.stringify(
        {
          exported_at: new Date().toISOString(),
          settings: safeSettings,
          donations: allDonations,
          aliases,
          yearly_snapshots: snapshots,
          perk_fulfillments: fulfillments
        },
        null,
        2
      )
    );
  });

  app.post('/api/admin/backup', requireSameOrigin, requireAdmin, (req, res) => {
    try {
      const backupDir = path.resolve(process.cwd(), process.env.BACKUP_DIR || './data/backups');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = path.join(backupDir, `fundraiser-${stamp}.db`);
      backupDatabase(db, dest);
      logAudit(db, {
        action: 'db_backup_created',
        actor: req.adminSession.username,
        ip: getReqIp(req),
        details: { file: path.basename(dest) }
      });
      return res.json({ ok: true, filename: path.basename(dest) });
    } catch {
      return res.status(500).json({ error: 'Database backup failed' });
    }
  });

  // ===== Static Assets & Strict HTML Routes (M1: no wildcard /{*splat}!) =====
  app.use(express.static(path.resolve(__dirname, '..', 'public'), { index: false }));

  async function renderIndexHtml(req, res) {
    try {
      let html = cachedIndexHtml || fs.readFileSync(indexHtmlPath, 'utf8');
      const settings = getAllSettings(db);
      const year = parsePublicYear(db, settings, req.query.year);
      // B9 / M1: cacheOnly prevents page loads from ever stalling on slow/down Wallos
      const dash = await buildDashboardPayload(db, settings, year, {
        cacheOnly: true,
        includeInternalError: false,
        fetchImpl
      });
      const sym = dash.currency_symbol || '$';
      const ogTitle = `${dash.app_title} (${year}) — ${dash.percent.toFixed(1)}% Funded`;
      const ogDesc =
        dash.yearly_target > 0
          ? `${formatMoneySimple(dash.total_raised, sym)} raised of ${formatMoneySimple(dash.yearly_target, sym)} yearly goal by ${dash.donor_count} supporter${dash.donor_count === 1 ? '' : 's'}.`
          : dash.app_subtitle || 'Help keep our homeserver running all year!';

      // L5: Only derive hostBase from configured public_base_url or trusted proxy request
      let hostBase = '';
      if (settings.public_base_url && /^https?:\/\//i.test(settings.public_base_url)) {
        hostBase = normalizeBaseUrl(settings.public_base_url);
      } else if (req.headers.host && /^[a-zA-Z0-9.:-]+$/.test(String(req.headers.host))) {
        const proto = isSecureRequest(req, { trustProxy }) ? 'https' : 'http';
        hostBase = `${proto}://${req.headers.host}`;
      }
      const ogImageUrl = `${hostBase}/api/og-image.png?year=${year}`;
      const ogDims = getThermometerImageDimensions(settings);

      const metaTags = [
        `<meta property="og:type" content="website" />`,
        `<meta property="og:title" content="${escapeHtmlAttr(ogTitle)}" />`,
        `<meta property="og:description" content="${escapeHtmlAttr(ogDesc)}" />`,
        `<meta property="og:image" content="${escapeHtmlAttr(ogImageUrl)}" />`,
        `<meta property="og:image:width" content="${ogDims.width}" />`,
        `<meta property="og:image:height" content="${ogDims.height}" />`,
        `<meta name="twitter:card" content="summary_large_image" />`,
        `<meta name="twitter:title" content="${escapeHtmlAttr(ogTitle)}" />`,
        `<meta name="twitter:description" content="${escapeHtmlAttr(ogDesc)}" />`,
        `<meta name="twitter:image" content="${escapeHtmlAttr(ogImageUrl)}" />`
      ].join('\n  ');

      html = html.includes('<!-- OG_META -->')
        ? html.replace('<!-- OG_META -->', metaTags)
        : html.replace('</head>', `  ${metaTags}\n</head>`);

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    } catch {
      return res.sendFile(indexHtmlPath);
    }
  }

  app.get('/', renderIndexHtml);
  app.get('/embed', renderIndexHtml);

  // Clean 404 for unknown routes (prevents /favicon.ico and bot probes from triggering dashboard builds)
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found' });
    }
    return res.status(404).type('text/plain').send('Not found');
  });

  // Global error handler (never leaks stack traces to clients)
  app.use((err, req, res, _next) => {
    console.error('[express]', err?.message || err);
    if (req.path.startsWith('/api/')) {
      return res.status(err?.status || 500).json({ error: 'Internal server error' });
    }
    return res.status(err?.status || 500).type('text/plain').send('Internal server error');
  });

  return app;
}

module.exports = { createApp, buildDashboardPayload, isValidIsoDate, escapeCsvCell };
