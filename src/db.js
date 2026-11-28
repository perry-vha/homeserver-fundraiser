const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const CURRENT_SCHEMA_VERSION = 2;

const DEFAULT_MILESTONES = [
  { percent: 25, label: 'Domains & DNS' },
  { percent: 50, label: 'Backups & Storage' },
  { percent: 75, label: 'Network & Power' },
  { percent: 100, label: 'Fully Funded!' }
];

const DEFAULT_DISCORD_ELEMENTS = {
  progress_bar: true,
  raised_summary: true,
  stretch_goal: true,
  portal_link: true,
  milestones: true,
  leaderboard: true,
  payment_links: true,
  fair_share: true,
  thermometer_image: true,
  perks: true,
  footer: true,
  bot_buttons: true
};

const DEFAULT_PERKS_INTRO =
  'This server is always free for friends & family — chipping in is completely optional, but unlocks extra perks as a thank-you!';

const DEFAULT_DISCORD_IMAGE_CONFIG = {
  layout: 'standard',
  theme: 'light',
  accent: 'terracotta',
  show_scale: true,
  show_metrics: true,
  show_milestones: true,
  show_top_supporters: true,
  show_stretch_goal: true,
  show_footer: true
};

const DEFAULT_PORTAL_THERMOMETER_CONFIG = {
  layout: 'vertical',
  accent: 'terracotta',
  show_scale: true,
  show_bulb: true,
  show_metrics: true,
  show_percent_pill: true,
  show_source_badge: true,
  show_celebration: true
};

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getLocalDateString(timeZone = '', now = new Date()) {
  const tz = String(timeZone || process.env.TZ || '').trim();
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const parts = fmt.formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to server-local date if invalid IANA timezone
  }
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLocalYear(timeZone = '', now = new Date()) {
  return Number.parseInt(getLocalDateString(timeZone, now).slice(0, 4), 10) || now.getFullYear();
}

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS donations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      donor_name TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      year INTEGER NOT NULL,
      donated_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      payment_method TEXT NOT NULL DEFAULT '',
      is_anonymous_public INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'approved',
      is_rollover INTEGER NOT NULL DEFAULT 0,
      external_id TEXT,
      source TEXT NOT NULL DEFAULT 'admin',
      discord_user_id TEXT NOT NULL DEFAULT '',
      currency_code TEXT NOT NULL DEFAULT '',
      is_note_private INTEGER NOT NULL DEFAULT 0,
      is_recurring INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_donations_year ON donations(year, donated_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wallos_cache (
      cache_key TEXT PRIMARY KEY,
      yearly_target REAL NOT NULL,
      currency_symbol TEXT NOT NULL DEFAULT '$',
      currency_code TEXT NOT NULL DEFAULT 'USD',
      subscriptions_json TEXT NOT NULL DEFAULT '[]',
      monthly_breakdown_json TEXT NOT NULL DEFAULT '[]',
      categories_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'wallos',
      synced_at TEXT NOT NULL,
      error_message TEXT NOT NULL DEFAULT '',
      is_estimated INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'admin',
      ip TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS donor_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alias_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      canonical_name TEXT NOT NULL,
      discord_user_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_donor_aliases_discord ON donor_aliases(discord_user_id);

    CREATE TABLE IF NOT EXISTS perk_fulfillments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      donor_name TEXT NOT NULL,
      perk_title TEXT NOT NULL,
      fulfilled INTEGER NOT NULL DEFAULT 0,
      fulfilled_at TEXT,
      expires_at TEXT,
      note TEXT NOT NULL DEFAULT '',
      UNIQUE(year, donor_name, perk_title)
    );

    CREATE TABLE IF NOT EXISTS yearly_snapshots (
      year INTEGER PRIMARY KEY,
      yearly_target REAL NOT NULL,
      target_override REAL,
      currency_symbol TEXT NOT NULL DEFAULT '$',
      currency_code TEXT NOT NULL DEFAULT 'USD',
      source TEXT NOT NULL DEFAULT 'wallos',
      frozen_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Non-destructive column migrations for existing databases
  const donationCols = new Set(
    db.prepare('PRAGMA table_info(donations)').all().map((col) => col.name)
  );
  if (!donationCols.has('status')) {
    db.exec("ALTER TABLE donations ADD COLUMN status TEXT NOT NULL DEFAULT 'approved';");
  }
  if (!donationCols.has('is_rollover')) {
    db.exec('ALTER TABLE donations ADD COLUMN is_rollover INTEGER NOT NULL DEFAULT 0;');
  }
  if (!donationCols.has('external_id')) {
    db.exec('ALTER TABLE donations ADD COLUMN external_id TEXT;');
  }
  if (!donationCols.has('source')) {
    db.exec("ALTER TABLE donations ADD COLUMN source TEXT NOT NULL DEFAULT 'admin';");
  }
  if (!donationCols.has('discord_user_id')) {
    db.exec("ALTER TABLE donations ADD COLUMN discord_user_id TEXT NOT NULL DEFAULT '';");
  }
  if (!donationCols.has('currency_code')) {
    db.exec("ALTER TABLE donations ADD COLUMN currency_code TEXT NOT NULL DEFAULT '';");
  }
  if (!donationCols.has('is_note_private')) {
    db.exec('ALTER TABLE donations ADD COLUMN is_note_private INTEGER NOT NULL DEFAULT 0;');
  }
  if (!donationCols.has('is_recurring')) {
    db.exec('ALTER TABLE donations ADD COLUMN is_recurring INTEGER NOT NULL DEFAULT 0;');
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_donations_status ON donations(status, year);');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_donations_external_id ON donations(external_id) WHERE external_id IS NOT NULL;'
  );

  const wallosCols = new Set(
    db.prepare('PRAGMA table_info(wallos_cache)').all().map((col) => col.name)
  );
  if (!wallosCols.has('is_estimated')) {
    db.exec('ALTER TABLE wallos_cache ADD COLUMN is_estimated INTEGER NOT NULL DEFAULT 0;');
  }
  if (!wallosCols.has('last_attempt_at')) {
    db.exec("ALTER TABLE wallos_cache ADD COLUMN last_attempt_at TEXT NOT NULL DEFAULT '';");
  }

  const versionRow = db.prepare('PRAGMA user_version').get();
  const currentVersion = Number(versionRow?.user_version || 0);
  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
  }

  const currentYear = String(getLocalYear(process.env.TZ || ''));
  const defaultSettings = {
    app_title: 'Homeserver Fundraiser',
    app_subtitle: 'Help keep our family media, backups & self-hosted services online all year!',
    active_year: currentYear,
    active_year_mode: 'auto',
    timezone: process.env.TZ || '',
    wallos_url: process.env.WALLOS_URL || '',
    wallos_api_key: process.env.WALLOS_API_KEY || '',
    wallos_category_filter: process.env.WALLOS_CATEGORY_FILTER || '',
    target_override: '',
    currency_symbol: '$',
    currency_code: 'USD',
    show_breakdown: '1',
    show_milestones: '1',
    milestones_mode: 'auto',
    milestones_json: JSON.stringify(DEFAULT_MILESTONES),
    // Direct payments & P2P settings
    payments_enabled: '1',
    venmo_handle: '',
    paypal_handle: '',
    cashapp_handle: '',
    zelle_handle: '',
    apple_cash_handle: '',
    custom_payment_label: '',
    custom_payment_url: '',
    preset_amounts_json: JSON.stringify([10, 25, 50, 100]),
    kofi_verification_token: '',
    fair_share_users: '',
    // Stretch goal
    stretch_goal_enabled: '0',
    stretch_goal_amount: '',
    stretch_goal_label: '',
    // Supporter perks / donation unlocks
    perks_enabled: '0',
    perks_title: 'Supporter Perks',
    perks_intro: DEFAULT_PERKS_INTRO,
    perks_json: '[]',
    // Discord webhook & bot integration
    public_base_url: process.env.PUBLIC_BASE_URL || '',
    discord_webhook_url: process.env.DISCORD_WEBHOOK_URL || '',
    discord_pinned_message_id: '',
    discord_auto_update_pinned: '1',
    discord_pin_message: '0',
    discord_dm_on_approve: '0',
    discord_notify_donations: '0',
    discord_notify_milestones: '1',
    discord_last_milestone_notified_json: '{}',
    discord_admin_webhook_url: process.env.DISCORD_ADMIN_WEBHOOK_URL || '',
    discord_announcements_webhook_url: process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK_URL || '',
    discord_announcements_channel_id: process.env.DISCORD_ANNOUNCEMENTS_CHANNEL_ID || '',
    discord_include_payment_links: '1',
    discord_elements_json: JSON.stringify(DEFAULT_DISCORD_ELEMENTS),
    discord_image_config_json: JSON.stringify(DEFAULT_DISCORD_IMAGE_CONFIG),
    portal_thermometer_json: JSON.stringify(DEFAULT_PORTAL_THERMOMETER_CONFIG),
    discord_contribute_note: '',
    discord_bot_token: process.env.DISCORD_BOT_TOKEN || '',
    discord_channel_id: process.env.DISCORD_CHANNEL_ID || '',
    discord_bot_message_id: '',
    discord_guild_id: process.env.DISCORD_GUILD_ID || '',
    discord_supporter_role_id: process.env.DISCORD_SUPPORTER_ROLE_ID || '',
    discord_supporter_role_enabled: process.env.DISCORD_SUPPORTER_ROLE_ENABLED === '1' ? '1' : '0',
    discord_supporter_min_amount: process.env.DISCORD_SUPPORTER_MIN_AMOUNT || '',
    // Additional notification backends (ntfy / Gotify)
    ntfy_url: process.env.NTFY_URL || '',
    ntfy_token: process.env.NTFY_TOKEN || '',
    gotify_url: process.env.GOTIFY_URL || '',
    gotify_token: process.env.GOTIFY_TOKEN || '',
    // Session security
    session_secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    session_version: '1'
  };

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(defaultSettings)) {
    insertSetting.run(key, value);
  }

  // Tighten file permissions on SQLite database when running on POSIX filesystems
  if (dbPath !== ':memory:') {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX permissions
    }
  }

  return db;
}

function getAllSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

function getEffectiveActiveYear(settings = {}) {
  const tz = settings.timezone || process.env.TZ || '';
  if (settings.active_year_mode === 'auto') {
    return getLocalYear(tz);
  }
  const parsed = Number.parseInt(settings.active_year, 10);
  if (Number.isInteger(parsed) && parsed >= 2000 && parsed <= 2100) {
    return parsed;
  }
  return getLocalYear(tz);
}

function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value ?? ''));
}

function setSettings(db, entries) {
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  for (const [key, value] of Object.entries(entries)) {
    stmt.run(key, String(value ?? ''));
  }
}

function bumpSessionVersion(db) {
  const current = Number.parseInt(getAllSettings(db).session_version || '1', 10) || 1;
  const next = current + 1;
  setSetting(db, 'session_version', String(next));
  return next;
}

// ===== Admin Users =====
function countAdminUsers(db) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM admin_users').get();
  return Number(row?.count || 0);
}

function listAdminUsers(db) {
  return db
    .prepare('SELECT id, username, role, created_at, updated_at, last_login_at FROM admin_users ORDER BY id ASC')
    .all();
}

function getAdminUserByUsername(db, username) {
  const clean = String(username || '').trim();
  if (!clean) return null;
  return (
    db
      .prepare('SELECT id, username, password_hash, role, created_at, updated_at, last_login_at FROM admin_users WHERE username = ?')
      .get(clean) || null
  );
}

function getAdminUserById(db, id) {
  return (
    db
      .prepare('SELECT id, username, password_hash, role, created_at, updated_at, last_login_at FROM admin_users WHERE id = ?')
      .get(id) || null
  );
}

function createAdminUser(db, { username, passwordHash, role = 'admin' }) {
  const clean = String(username || '').trim();
  const info = db
    .prepare(
      `INSERT INTO admin_users (username, password_hash, role)
       VALUES (?, ?, ?)`
    )
    .run(clean, passwordHash, role);
  return getAdminUserById(db, info.lastInsertRowid);
}

function upsertAdminUserPassword(db, { username, passwordHash }) {
  const clean = String(username || '').trim();
  const existing = getAdminUserByUsername(db, clean);
  if (existing) {
    db.prepare(
      "UPDATE admin_users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(passwordHash, existing.id);
    return getAdminUserById(db, existing.id);
  }
  return createAdminUser(db, { username: clean, passwordHash });
}

function updateAdminPasswordById(db, id, passwordHash) {
  db.prepare(
    "UPDATE admin_users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(passwordHash, id);
  return getAdminUserById(db, id);
}

function touchAdminLogin(db, id) {
  db.prepare("UPDATE admin_users SET last_login_at = datetime('now') WHERE id = ?").run(id);
}

// ===== Audit Log =====
function logAudit(db, { action, actor = 'admin', ip = '', details = {} }) {
  try {
    db.prepare(
      `INSERT INTO audit_log (action, actor, ip, details_json)
       VALUES (?, ?, ?, ?)`
    ).run(
      String(action || 'unknown').slice(0, 80),
      String(actor || 'system').slice(0, 64),
      String(ip || '').slice(0, 64),
      JSON.stringify(details || {})
    );
  } catch {
    // Do not fail primary operations on audit log errors
  }
}

function listAuditLogs(db, limit = 100) {
  const safeLimit = Math.min(250, Math.max(1, Number.parseInt(limit, 10) || 100));
  const rows = db
    .prepare(
      `SELECT id, action, actor, ip, details_json, created_at
       FROM audit_log
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit);
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    actor: r.actor,
    ip: r.ip,
    details: safeJsonParse(r.details_json, {}),
    created_at: r.created_at
  }));
}

// ===== Donor Aliases =====
function listDonorAliases(db) {
  return db
    .prepare('SELECT id, alias_name, canonical_name, discord_user_id, created_at FROM donor_aliases ORDER BY canonical_name ASC, alias_name ASC')
    .all();
}

function upsertDonorAlias(db, { aliasName, canonicalName, discordUserId = '' }) {
  const alias = String(aliasName || '').trim().slice(0, 100);
  const canonical = String(canonicalName || '').trim().slice(0, 100);
  const discordId = String(discordUserId || '').trim().slice(0, 32);
  db.prepare(
    `INSERT INTO donor_aliases (alias_name, canonical_name, discord_user_id)
     VALUES (?, ?, ?)
     ON CONFLICT(alias_name) DO UPDATE SET
       canonical_name = excluded.canonical_name,
       discord_user_id = excluded.discord_user_id`
  ).run(alias, canonical, discordId);
  return db.prepare('SELECT * FROM donor_aliases WHERE alias_name = ?').get(alias);
}

function deleteDonorAlias(db, id) {
  const info = db.prepare('DELETE FROM donor_aliases WHERE id = ?').run(id);
  return info.changes > 0;
}

function buildAliasLookup(db) {
  const rows = listDonorAliases(db);
  const byName = new Map();
  const byDiscordId = new Map();
  for (const row of rows) {
    const key = String(row.alias_name || '').trim().toLowerCase();
    if (key) byName.set(key, row.canonical_name);
    if (row.discord_user_id) byDiscordId.set(String(row.discord_user_id), row.canonical_name);
  }
  return { byName, byDiscordId };
}

function resolveCanonicalName(rawName, discordUserId, aliasLookup) {
  const trimmed = String(rawName || '').trim();
  if (discordUserId && aliasLookup.byDiscordId.has(String(discordUserId))) {
    return aliasLookup.byDiscordId.get(String(discordUserId));
  }
  const lower = trimmed.toLowerCase();
  if (lower && aliasLookup.byName.has(lower)) {
    return aliasLookup.byName.get(lower);
  }
  return trimmed;
}

// ===== Donations =====
function listDonations(db, year, { includePrivateNames = false, status = 'approved' } = {}) {
  const query =
    status === 'all'
      ? `SELECT id, donor_name, amount, year, donated_at, note, payment_method, is_anonymous_public,
                status, is_rollover, external_id, source, discord_user_id, currency_code, is_note_private,
                is_recurring, created_at, updated_at
         FROM donations
         WHERE year = ?
         ORDER BY donated_at DESC, id DESC`
      : `SELECT id, donor_name, amount, year, donated_at, note, payment_method, is_anonymous_public,
                status, is_rollover, external_id, source, discord_user_id, currency_code, is_note_private,
                is_recurring, created_at, updated_at
         FROM donations
         WHERE year = ? AND status = ?
         ORDER BY donated_at DESC, id DESC`;

  const rows = status === 'all' ? db.prepare(query).all(year) : db.prepare(query).all(year, status);
  const aliasLookup = buildAliasLookup(db);

  return rows.map((row) => {
    const canonicalName = row.is_rollover
      ? row.donor_name
      : resolveCanonicalName(row.donor_name, row.discord_user_id, aliasLookup);
    return {
      ...row,
      canonical_name: canonicalName,
      is_anonymous_public: Boolean(row.is_anonymous_public),
      is_rollover: Boolean(row.is_rollover),
      is_note_private: Boolean(row.is_note_private),
      is_recurring: Boolean(row.is_recurring),
      display_name: !includePrivateNames && row.is_anonymous_public ? 'Anonymous Friend' : canonicalName,
      public_note: !includePrivateNames && row.is_note_private ? '' : row.note
    };
  });
}

function listPendingDonations(db) {
  const rows = db
    .prepare(
      `SELECT id, donor_name, amount, year, donated_at, note, payment_method, is_anonymous_public,
              status, is_rollover, external_id, source, discord_user_id, currency_code, is_note_private,
              is_recurring, created_at, updated_at
       FROM donations
       WHERE status = 'pending'
       ORDER BY created_at DESC, id DESC`
    )
    .all();

  return rows.map((row) => ({
    ...row,
    is_anonymous_public: Boolean(row.is_anonymous_public),
    is_rollover: Boolean(row.is_rollover),
    is_note_private: Boolean(row.is_note_private),
    is_recurring: Boolean(row.is_recurring),
    display_name: row.donor_name
  }));
}

function countPendingDonations(db) {
  const row = db.prepare("SELECT COUNT(*) AS count FROM donations WHERE status = 'pending'").get();
  return Number(row?.count || 0);
}

function listDonationYears(db, activeYear, timeZone = '') {
  const rows = db
    .prepare("SELECT DISTINCT year FROM donations WHERE status IN ('approved', 'pending') ORDER BY year DESC")
    .all();
  const years = new Set(rows.map((r) => Number(r.year)));
  if (Number.isInteger(Number(activeYear)) && Number(activeYear) >= 2000) {
    years.add(Number(activeYear));
  }
  years.add(getLocalYear(timeZone));
  return Array.from(years).sort((a, b) => b - a);
}

function getDonorStreaks(db, aliasLookup = null) {
  const lookup = aliasLookup || buildAliasLookup(db);
  const rows = db
    .prepare(
      `SELECT donor_name, discord_user_id, year
       FROM donations
       WHERE status = 'approved' AND is_anonymous_public = 0 AND is_rollover = 0`
    )
    .all();

  const yearsByDonor = new Map();
  let earliestYear = Infinity;

  for (const row of rows) {
    const canonical = resolveCanonicalName(row.donor_name, row.discord_user_id, lookup);
    const key = String(canonical || '').trim().toLowerCase();
    if (!key) continue;
    const yr = Number(row.year);
    if (yr < earliestYear) earliestYear = yr;
    if (!yearsByDonor.has(key)) yearsByDonor.set(key, new Set());
    yearsByDonor.get(key).add(yr);
  }

  return { yearsByDonor, earliestYear: Number.isFinite(earliestYear) ? earliestYear : null };
}

const GENERIC_ANONYMOUS_NAMES = new Set(['anonymous', 'anonymous friend', 'anon']);

function getDonorLeaderboard(db, year) {
  const aliasLookup = buildAliasLookup(db);
  const donations = listDonations(db, year, { includePrivateNames: true, status: 'approved' }).filter(
    (d) => !d.is_rollover
  );
  const { yearsByDonor, earliestYear } = getDonorStreaks(db, aliasLookup);
  const grouped = new Map();

  for (const d of donations) {
    const isAnonymous = Boolean(d.is_anonymous_public);
    const rawName = String(d.canonical_name || d.donor_name || '').trim();
    const normalizedName = rawName.toLowerCase();
    const isGenericAnonymous = !normalizedName || GENERIC_ANONYMOUS_NAMES.has(normalizedName);
    const label = isAnonymous ? 'Anonymous Friend' : rawName;
    let key;
    if (isGenericAnonymous) {
      key = `anon-id:${d.id}`;
    } else if (isAnonymous) {
      key = `anon:${normalizedName}`;
    } else {
      key = `pub:${normalizedName}`;
    }
    if (!grouped.has(key)) {
      grouped.set(key, {
        donor_name: label,
        identity_key: isGenericAnonymous ? `anon-id:${d.id}` : normalizedName,
        total_amount: 0,
        donation_count: 0,
        last_donated_at: d.donated_at,
        is_anonymous: isAnonymous || isGenericAnonymous
      });
    }
    const entry = grouped.get(key);
    entry.total_amount = Math.round((entry.total_amount + Number(d.amount)) * 100) / 100;
    entry.donation_count += 1;
    if (d.donated_at > entry.last_donated_at) {
      entry.last_donated_at = d.donated_at;
    }
  }

  const sorted = Array.from(grouped.values()).sort(
    (a, b) => b.total_amount - a.total_amount || b.donation_count - a.donation_count
  );

  return sorted.map((entry, idx) => {
    const badges = [];
    if (idx === 0 && sorted.length > 0) {
      badges.push('Top Supporter');
    }
    let yearsSupported = 1;
    if (!entry.is_anonymous) {
      const donorYears = yearsByDonor.get(entry.donor_name.toLowerCase());
      if (donorYears) {
        yearsSupported = donorYears.size;
        if (yearsSupported >= 2) {
          badges.push(`${yearsSupported}-Year Supporter`);
        }
        if (earliestYear !== null && donorYears.has(earliestYear) && Number(year) > earliestYear) {
          badges.push('Founding Backer');
        }
      }
    }
    return {
      donor_name: entry.donor_name,
      total_amount: entry.total_amount,
      donation_count: entry.donation_count,
      last_donated_at: entry.last_donated_at,
      years_supported: yearsSupported,
      badges
    };
  });
}

function countDistinctDonors(db, year) {
  const donations = listDonations(db, year, { includePrivateNames: true, status: 'approved' }).filter(
    (d) => !d.is_rollover
  );
  const identities = new Set();
  for (const d of donations) {
    const normalized = String(d.canonical_name || d.donor_name || '').trim().toLowerCase();
    if (!normalized || GENERIC_ANONYMOUS_NAMES.has(normalized)) {
      identities.add(`anon-id:${d.id}`);
    } else {
      identities.add(`person:${normalized}`);
    }
  }
  return identities.size;
}

function getDonationById(db, id) {
  return db.prepare('SELECT * FROM donations WHERE id = ?').get(id) || null;
}

function getDonationByExternalId(db, externalId) {
  if (!externalId) return null;
  return db.prepare('SELECT * FROM donations WHERE external_id = ?').get(String(externalId)) || null;
}

function createDonation(db, payload) {
  const status = payload.status === 'pending' ? 'pending' : 'approved';
  const isRollover = payload.is_rollover ? 1 : 0;
  const externalId = payload.external_id ? String(payload.external_id).trim().slice(0, 128) : null;
  const source = String(payload.source || (isRollover ? 'rollover' : 'admin')).trim().slice(0, 32);
  const discordUserId = String(payload.discord_user_id || '').trim().slice(0, 32);
  const currencyCode = String(payload.currency_code || '').trim().toUpperCase().slice(0, 8);
  const isNotePrivate = payload.is_note_private ? 1 : 0;
  const isRecurring = payload.is_recurring ? 1 : 0;

  const stmt = db.prepare(
    `INSERT INTO donations (
       donor_name, amount, year, donated_at, note, payment_method, is_anonymous_public,
       status, is_rollover, external_id, source, discord_user_id, currency_code, is_note_private, is_recurring
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const info = stmt.run(
    payload.donor_name,
    payload.amount,
    payload.year,
    payload.donated_at,
    payload.note || '',
    payload.payment_method || '',
    payload.is_anonymous_public ? 1 : 0,
    status,
    isRollover,
    externalId,
    source,
    discordUserId,
    currencyCode,
    isNotePrivate,
    isRecurring
  );
  return db.prepare('SELECT * FROM donations WHERE id = ?').get(info.lastInsertRowid);
}

function approveDonation(db, id) {
  const existing = db.prepare('SELECT * FROM donations WHERE id = ?').get(id);
  if (!existing) return { status: 'not_found', donation: null };
  if (existing.status !== 'pending') {
    return { status: 'already_approved', donation: existing };
  }
  const info = db
    .prepare(
      "UPDATE donations SET status = 'approved', updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
    )
    .run(id);
  const updated = db.prepare('SELECT * FROM donations WHERE id = ?').get(id);
  if (info.changes === 0) {
    return { status: 'already_approved', donation: updated };
  }
  return { status: 'approved', donation: updated };
}

function getRolloverForYear(db, toYear) {
  return (
    db
      .prepare("SELECT * FROM donations WHERE year = ? AND is_rollover = 1 AND status = 'approved' LIMIT 1")
      .get(toYear) || null
  );
}

function upsertRolloverDonation(db, { fromYear, toYear, amount }) {
  const rounded = Math.round(Number(amount) * 100) / 100;
  const donorName = `${fromYear} Surplus Rollover`;
  const note = `Surplus funds rolled over from ${fromYear}`;
  const donatedAt = `${toYear}-01-01`;
  const existing = getRolloverForYear(db, toYear);

  if (existing) {
    db.prepare(
      `UPDATE donations
       SET donor_name = ?, amount = ?, donated_at = ?, note = ?, payment_method = 'Rollover', updated_at = datetime('now')
       WHERE id = ?`
    ).run(donorName, rounded, donatedAt, note, existing.id);
    return db.prepare('SELECT * FROM donations WHERE id = ?').get(existing.id);
  }

  return createDonation(db, {
    donor_name: donorName,
    amount: rounded,
    year: toYear,
    donated_at: donatedAt,
    note,
    payment_method: 'Rollover',
    is_anonymous_public: false,
    status: 'approved',
    is_rollover: true,
    source: 'rollover'
  });
}

function updateDonation(db, id, payload) {
  const existing = db.prepare('SELECT * FROM donations WHERE id = ?').get(id);
  if (!existing) return null;

  db.prepare(
    `UPDATE donations
     SET donor_name = ?, amount = ?, year = ?, donated_at = ?, note = ?, payment_method = ?,
         is_anonymous_public = ?, is_note_private = ?, is_recurring = ?, discord_user_id = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    payload.donor_name ?? existing.donor_name,
    payload.amount ?? existing.amount,
    payload.year ?? existing.year,
    payload.donated_at ?? existing.donated_at,
    payload.note !== undefined ? payload.note : existing.note,
    payload.payment_method !== undefined ? payload.payment_method : existing.payment_method,
    payload.is_anonymous_public !== undefined
      ? (payload.is_anonymous_public ? 1 : 0)
      : existing.is_anonymous_public,
    payload.is_note_private !== undefined
      ? (payload.is_note_private ? 1 : 0)
      : existing.is_note_private,
    payload.is_recurring !== undefined
      ? (payload.is_recurring ? 1 : 0)
      : existing.is_recurring,
    payload.discord_user_id !== undefined
      ? String(payload.discord_user_id || '').trim().slice(0, 32)
      : existing.discord_user_id,
    id
  );
  return db.prepare('SELECT * FROM donations WHERE id = ?').get(id);
}

function resolveDiscordUserIdForDonor(db, donorName, explicitDiscordUserId = '') {
  const direct = String(explicitDiscordUserId || '').trim();
  if (/^\d{17,20}$/.test(direct)) return direct;
  const cleanName = String(donorName || '').trim().toLowerCase();
  if (!cleanName) return '';
  const row = db
    .prepare(
      `SELECT discord_user_id FROM donor_aliases
       WHERE discord_user_id != ''
         AND (LOWER(alias_name) = ? OR LOWER(canonical_name) = ?)
       LIMIT 1`
    )
    .get(cleanName, cleanName);
  const found = String(row?.discord_user_id || '').trim();
  return /^\d{17,20}$/.test(found) ? found : '';
}

function getApprovedTotalForDiscordUser(db, discordUserId, year) {
  const uid = String(discordUserId || '').trim();
  if (!/^\d{17,20}$/.test(uid)) return 0;

  const aliasRows = db
    .prepare('SELECT alias_name, canonical_name FROM donor_aliases WHERE discord_user_id = ?')
    .all(uid);
  const matchedNames = new Set();
  for (const r of aliasRows) {
    if (r.alias_name) matchedNames.add(String(r.alias_name).trim().toLowerCase());
    if (r.canonical_name) matchedNames.add(String(r.canonical_name).trim().toLowerCase());
  }

  const rows = db
    .prepare(
      `SELECT amount, donor_name, discord_user_id
       FROM donations
       WHERE year = ? AND status = 'approved' AND is_rollover = 0 AND is_anonymous_public = 0`
    )
    .all(Number(year));

  let total = 0;
  for (const row of rows) {
    const rowUid = String(row.discord_user_id || '').trim();
    const rowName = String(row.donor_name || '').trim().toLowerCase();
    if (rowUid === uid || (rowName && matchedNames.has(rowName))) {
      total += Number(row.amount) || 0;
    }
  }
  return Math.round(total * 100) / 100;
}

function deleteDonation(db, id) {
  const info = db.prepare('DELETE FROM donations WHERE id = ?').run(id);
  return info.changes > 0;
}

// ===== Wallos Cache & Yearly Snapshots =====
function getWallosCache(db, cacheKey) {
  const row = db.prepare('SELECT * FROM wallos_cache WHERE cache_key = ?').get(cacheKey);
  if (!row) return null;
  return {
    cache_key: row.cache_key,
    yearly_target: row.yearly_target,
    currency_symbol: row.currency_symbol,
    currency_code: row.currency_code,
    subscriptions: safeJsonParse(row.subscriptions_json, []),
    monthly_breakdown: safeJsonParse(row.monthly_breakdown_json, []),
    categories: safeJsonParse(row.categories_json, []),
    source: row.source,
    synced_at: row.synced_at,
    error_message: row.error_message,
    is_estimated: Boolean(row.is_estimated),
    last_attempt_at: row.last_attempt_at || row.synced_at || ''
  };
}

function saveWallosCache(db, entry) {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO wallos_cache (
      cache_key, yearly_target, currency_symbol, currency_code,
      subscriptions_json, monthly_breakdown_json, categories_json,
      source, synced_at, error_message, is_estimated, last_attempt_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      yearly_target = excluded.yearly_target,
      currency_symbol = excluded.currency_symbol,
      currency_code = excluded.currency_code,
      subscriptions_json = excluded.subscriptions_json,
      monthly_breakdown_json = excluded.monthly_breakdown_json,
      categories_json = excluded.categories_json,
      source = excluded.source,
      synced_at = excluded.synced_at,
      error_message = excluded.error_message,
      is_estimated = excluded.is_estimated,
      last_attempt_at = excluded.last_attempt_at`
  ).run(
    entry.cache_key,
    entry.yearly_target,
    entry.currency_symbol || '$',
    entry.currency_code || 'USD',
    JSON.stringify(entry.subscriptions || []),
    JSON.stringify(entry.monthly_breakdown || []),
    JSON.stringify(entry.categories || []),
    entry.source || 'wallos',
    entry.synced_at || nowIso,
    entry.error_message || '',
    entry.is_estimated ? 1 : 0,
    entry.last_attempt_at || nowIso
  );
}

function getYearlySnapshot(db, year) {
  return db.prepare('SELECT * FROM yearly_snapshots WHERE year = ?').get(Number(year)) || null;
}

function saveYearlySnapshot(db, { year, yearlyTarget, targetOverride = null, currencySymbol = '$', currencyCode = 'USD', source = 'snapshot' }) {
  db.prepare(
    `INSERT INTO yearly_snapshots (year, yearly_target, target_override, currency_symbol, currency_code, source, frozen_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(year) DO UPDATE SET
       yearly_target = excluded.yearly_target,
       target_override = excluded.target_override,
       currency_symbol = excluded.currency_symbol,
       currency_code = excluded.currency_code,
       source = excluded.source,
       frozen_at = datetime('now')`
  ).run(
    Number(year),
    Math.round(Number(yearlyTarget || 0) * 100) / 100,
    targetOverride !== null && targetOverride !== undefined ? Math.round(Number(targetOverride) * 100) / 100 : null,
    String(currencySymbol || '$').slice(0, 5),
    String(currencyCode || 'USD').slice(0, 5),
    String(source || 'snapshot').slice(0, 32)
  );
  return getYearlySnapshot(db, year);
}

function deleteYearlySnapshot(db, year) {
  const info = db.prepare('DELETE FROM yearly_snapshots WHERE year = ?').run(Number(year));
  return info.changes > 0;
}

// ===== Perk Fulfillments =====
function listPerkFulfillments(db, year) {
  const rows = db
    .prepare('SELECT id, year, donor_name, perk_title, fulfilled, fulfilled_at, expires_at, note FROM perk_fulfillments WHERE year = ? ORDER BY donor_name ASC, perk_title ASC')
    .all(Number(year));
  return rows.map((r) => ({ ...r, fulfilled: Boolean(r.fulfilled) }));
}

function upsertPerkFulfillment(db, { year, donorName, perkTitle, fulfilled, expiresAt = null, note = '' }) {
  const isFulfilled = fulfilled ? 1 : 0;
  const fulfilledAt = isFulfilled ? new Date().toISOString() : null;
  db.prepare(
    `INSERT INTO perk_fulfillments (year, donor_name, perk_title, fulfilled, fulfilled_at, expires_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(year, donor_name, perk_title) DO UPDATE SET
       fulfilled = excluded.fulfilled,
       fulfilled_at = excluded.fulfilled_at,
       expires_at = excluded.expires_at,
       note = excluded.note`
  ).run(
    Number(year),
    String(donorName || '').trim().slice(0, 100),
    String(perkTitle || '').trim().slice(0, 80),
    isFulfilled,
    fulfilledAt,
    expiresAt ? String(expiresAt).trim().slice(0, 32) : null,
    String(note || '').trim().slice(0, 200)
  );
  return db
    .prepare('SELECT * FROM perk_fulfillments WHERE year = ? AND donor_name = ? AND perk_title = ?')
    .get(Number(year), String(donorName || '').trim().slice(0, 100), String(perkTitle || '').trim().slice(0, 80));
}

// ===== Backup & Health =====
function checkDatabaseHealth(db) {
  const row = db.prepare('SELECT 1 AS ok').get();
  return Number(row?.ok) === 1;
}

function backupDatabase(db, backupPath) {
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  if (fs.existsSync(backupPath)) {
    fs.unlinkSync(backupPath);
  }
  const escaped = String(backupPath).replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}';`);
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems
  }
  return backupPath;
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MILESTONES,
  DEFAULT_DISCORD_ELEMENTS,
  DEFAULT_DISCORD_IMAGE_CONFIG,
  DEFAULT_PORTAL_THERMOMETER_CONFIG,
  DEFAULT_PERKS_INTRO,
  getLocalDateString,
  getLocalYear,
  createDatabase,
  getAllSettings,
  getEffectiveActiveYear,
  setSetting,
  setSettings,
  bumpSessionVersion,
  countAdminUsers,
  listAdminUsers,
  getAdminUserByUsername,
  getAdminUserById,
  createAdminUser,
  upsertAdminUserPassword,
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
  getDonorStreaks,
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
  getApprovedTotalForDiscordUser,
  getWallosCache,
  saveWallosCache,
  getYearlySnapshot,
  saveYearlySnapshot,
  deleteYearlySnapshot,
  listPerkFulfillments,
  upsertPerkFulfillment,
  checkDatabaseHealth,
  backupDatabase,
  safeJsonParse
};
