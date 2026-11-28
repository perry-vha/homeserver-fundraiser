const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const crypto = require('node:crypto');
const { createDatabase, setSetting } = require('../src/db');
const { createApp, isValidIsoDate, escapeCsvCell } = require('../src/app');
const { parseCookies, hashPassword, verifyPassword, getClientIp } = require('../src/auth');
const { parseNumericCost, sanitizeCurrencySymbol, computeCoveredThrough } = require('../src/wallos');
const { escapeDiscordMarkdown, syncPinnedThermometerMessage } = require('../src/discord');
const { parseUserAmount } = require('../src/discordBot');

function dispatch(app, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = normalizedHeaders;

    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      req.headers['content-type'] = req.headers['content-type'] || 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(payload));
    }

    const res = new http.ServerResponse(req);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const result = origEnd(chunk, encoding, cb);
      const rawBuf = Buffer.concat(chunks);
      const rawText = rawBuf.toString('utf8');
      let parsed = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = null;
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), buffer: rawBuf, text: rawText, json: parsed });
      return result;
    };
    app(req, res, (err) => {
      if (err) reject(err);
    });
    process.nextTick(() => {
      if (payload !== null) req.push(payload);
      req.push(null);
    });
  });
}

async function setupAdmin(app, username = 'owner', password = 'SuperSecurePassword1!') {
  const res = await dispatch(app, {
    method: 'POST',
    url: '/api/auth/setup',
    body: { setup_token: app.setupToken, username, password }
  });
  assert.equal(res.status, 201);
  const rawCookie = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie'];
  return { cookie: rawCookie.split(';')[0], rawCookie };
}

test('Phase 0 Security: no default PIN, scrypt auth, legacy upgrade, session revocation & malformed cookie safety', async () => {
  // Unit checks: scrypt, parseCookies malformed %, CF-Connecting-IP
  const h = hashPassword('MyPassphrase99');
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(verifyPassword(h, 'MyPassphrase99'), true);
  assert.equal(verifyPassword(h, 'wrong'), false);

  const malformed = parseCookies('bad=%E0%A4%A; good=hello');
  assert.equal(malformed.good, 'hello');

  assert.equal(
    getClientIp({ ip: '127.0.0.1', headers: { 'cf-connecting-ip': '203.0.113.42' } }, { trustProxy: true, trustCloudflare: true }),
    '203.0.113.42'
  );
  assert.equal(
    getClientIp({ ip: '127.0.0.1', headers: { 'cf-connecting-ip': '203.0.113.42' } }, { trustProxy: false, trustCloudflare: true }),
    '127.0.0.1'
  );

  // Fresh DB boots into setup_required mode and never leaks is_default_pin
  const db = createDatabase(':memory:');
  const app = createApp({ db });
  try {
    const status = await dispatch(app, {
      url: '/api/auth/status',
      headers: { cookie: 'corrupt=%E0%A4%A' }
    });
    assert.equal(status.status, 200);
    assert.equal(status.json.authenticated, false);
    assert.equal(status.json.setup_required, true);
    assert.equal(status.json.is_default_pin, undefined);

    // Reject weak password & bad setup token
    const badTok = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/setup',
      body: { setup_token: 'wrong', username: 'owner', password: 'ValidPassword1!' }
    });
    assert.equal(badTok.status, 401);

    const weakPw = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/setup',
      body: { setup_token: app.setupToken, username: 'owner', password: '1234' }
    });
    assert.equal(weakPw.status, 400);

    const { cookie, rawCookie } = await setupAdmin(app);
    assert.match(rawCookie, /HttpOnly/i);
    assert.match(rawCookie, /SameSite=Strict/i);

    // Logout-all revokes existing session cookie immediately
    const logoutAll = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: { cookie }
    });
    assert.equal(logoutAll.status, 200);

    const afterRevoke = await dispatch(app, {
      url: '/api/admin/overview',
      headers: { cookie }
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    db.close();
  }

  // Legacy PIN upgrade path (existing DB with admin_pin_hash)
  const legacyDb = createDatabase(':memory:');
  setSetting(legacyDb, 'admin_pin_hash', crypto.createHash('sha256').update('8844').digest('hex'));
  const legacyApp = createApp({ db: legacyDb });
  try {
    // Legacy v1 cookie (missing ver/sub) signed with the DB's session_secret must be rejected
    const legacySecret = legacyDb.prepare("SELECT value FROM settings WHERE key='session_secret'").get().value;
    const legacyPayload = Buffer.from(JSON.stringify({ role: 'admin', exp: Date.now() + 60000 })).toString('base64url');
    const legacySig = crypto.createHmac('sha256', legacySecret).update(legacyPayload).digest('base64url');
    const legacyCookie = `hs_admin_session=${legacyPayload}.${legacySig}`;

    const legacyOverview = await dispatch(legacyApp, {
      url: '/api/admin/overview',
      headers: { cookie: legacyCookie }
    });
    assert.equal(legacyOverview.status, 401);

    const status = await dispatch(legacyApp, { url: '/api/auth/status', headers: { cookie: legacyCookie } });
    assert.equal(status.json.authenticated, false);
    assert.equal(status.json.legacy_upgrade_required, true);
    assert.equal(status.json.setup_required, false);

    const upgraded = await dispatch(legacyApp, {
      method: 'POST',
      url: '/api/auth/setup',
      body: { legacy_pin: '8844', username: 'homelab_admin', password: 'StrongUpgradedPassword!' }
    });
    assert.equal(upgraded.status, 201);
    assert.equal(upgraded.json.username, 'homelab_admin');
  } finally {
    legacyDb.close();
  }
});

test('Phase 0 Security: CSRF, secret exfiltration guards, payout re-auth, security headers & 404 handling', async () => {
  const db = createDatabase(':memory:');
  const app = createApp({ db });
  try {
    const { cookie } = await setupAdmin(app);

    // Security headers on / vs /embed, and 404 on unknown paths (/favicon.ico, /wp-login.php)
    const home = await dispatch(app, { url: '/' });
    assert.equal(home.status, 200);
    assert.equal(home.headers['x-powered-by'], undefined);
    assert.equal(home.headers['x-content-type-options'], 'nosniff');
    assert.equal(home.headers['x-frame-options'], 'DENY');
    assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(home.text.includes('Default PIN'), false);
    assert.equal(home.text.includes('default PIN'), false);

    const embed = await dispatch(app, { url: '/embed' });
    assert.equal(embed.status, 200);
    assert.equal(embed.headers['x-frame-options'], undefined);
    assert.match(embed.headers['content-security-policy'], /frame-ancestors \*/);

    const missing = await dispatch(app, { url: '/wp-login.php' });
    assert.equal(missing.status, 404);

    // Cross-site Origin & form-urlencoded blocked on admin routes (H3)
    const csrfOrigin = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie, host: 'fundraiser.home.tld', origin: 'https://evil.home.tld' },
      body: { donor_name: 'Attacker', amount: 10, donated_at: '2026-01-01', year: 2026 }
    });
    assert.equal(csrfOrigin.status, 403);

    const csrfForm = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/wallos/sync',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'wallos_url=https://evil.tld'
    });
    assert.equal(csrfForm.status, 415);

    // Payout handle change requires current_password (M5)
    const payoutNoPw = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: { venmo_handle: 'attacker-venmo' }
    });
    assert.equal(payoutNoPw.status, 403);
    assert.equal(payoutNoPw.json.requires_password, true);

    // Saved Wallos API key cannot be sent to a different wallos_url via test_only (H3 / L2)
    setSetting(db, 'wallos_url', 'http://wallos:80');
    setSetting(db, 'wallos_api_key', 'super-secret-wallos-key');
    const exfil = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/wallos/sync',
      headers: { cookie },
      body: { test_only: true, wallos_url: 'https://attacker.tld' }
    });
    assert.equal(exfil.status, 400);

    // Metadata IP blocked for Wallos URL (L2)
    const ssrfMeta = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: { wallos_url: 'http://169.254.169.254/latest/meta-data' }
    });
    assert.equal(ssrfMeta.status, 400);
  } finally {
    db.close();
  }
});

test('Phase 1 Bugs: idempotent approve, Ko-fi dedupe/private note, EU parsing, webhook PNG config, Wallos XSS & CSV', async () => {
  // H4: currency_symbol sanitization
  assert.equal(sanitizeCurrencySymbol('<img src=x onerror=1>'), 'img s');
  assert.equal(sanitizeCurrencySymbol('€'), '€');

  // B11: EU number & Discord amount parsing
  assert.equal(parseNumericCost('1.200'), 1200);
  assert.equal(parseNumericCost('1.234,56'), 1234.56);
  assert.equal(parseUserAmount('$25,50'), '25.50');
  assert.equal(parseUserAmount('1,250.75'), '1250.75');

  // B12: strict calendar validation & CSV whitespace formula guard
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('2026-02-28'), true);
  assert.equal(escapeCsvCell('  =CMD()'), "'  =CMD()");

  // L1: Discord markdown escaping neutralizes masked phishing links
  assert.equal(
    escapeDiscordMarkdown('[click here](https://evil.tld) @everyone'),
    '\\[click here\\]\\(https://evil.tld\\) @\u200beveryone'
  );

  // B5: Webhook mode passes settings to renderThermometerPng (horizontal layout = 1200x340 PNG)
  const db = createDatabase(':memory:');
  const webhookCalls = [];
  const mockFetch = async (url, opts = {}) => {
    webhookCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'wh-msg-1' }) };
  };
  const app = createApp({ db, fetchImpl: mockFetch });
  try {
    const { cookie } = await setupAdmin(app);
    await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 200,
        current_password: 'SuperSecurePassword1!',
        venmo_handle: 'my-venmo',
        kofi_verification_token: 'kofi-tok-1',
        discord_webhook_url: 'https://discord.com/api/webhooks/111/tok',
        discord_auto_update_pinned: false,
        discord_notify_donations: true,
        discord_image_config: { layout: 'horizontal', theme: 'dark', accent: 'ocean' }
      }
    });

    // B5 check: inspect PNG IHDR width/height bytes (bytes 16..23) sent by webhook sync
    const dash = (await dispatch(app, { url: '/api/dashboard?year=2026' })).json;
    await syncPinnedThermometerMessage(db, dash, { fetchImpl: mockFetch });
    const postForm = webhookCalls[webhookCalls.length - 1].body;
    const pngBlob = postForm.get('files[0]');
    const pngBuf = Buffer.from(await pngBlob.arrayBuffer());
    const width = pngBuf.readUInt32BE(16);
    const height = pngBuf.readUInt32BE(20);
    assert.equal(width, 1200);
    assert.equal(height, 340);

    // B1: Idempotent approve (second approve returns 409)
    const pledge = await dispatch(app, {
      method: 'POST',
      url: '/api/pledges',
      body: { donor_name: 'Pat', amount: 40, payment_method: 'Venmo', year: 2020 }
    });
    assert.equal(pledge.status, 201);
    const firstApprove = await dispatch(app, {
      method: 'POST',
      url: `/api/admin/donations/${pledge.json.pending_id}/approve`,
      headers: { cookie },
      body: { silent: true }
    });
    assert.equal(firstApprove.status, 200);
    // Client-supplied year=2020 was ignored in favor of active_year=2026 (B7/L4)
    assert.equal(firstApprove.json.donation.year, 2026);

    const secondApprove = await dispatch(app, {
      method: 'POST',
      url: `/api/admin/donations/${pledge.json.pending_id}/approve`,
      headers: { cookie }
    });
    assert.equal(secondApprove.status, 409);

    // B3: Ko-fi deduplication + private note hidden publicly
    const kofiBody = {
      data: JSON.stringify({
        verification_token: 'kofi-tok-1',
        kofi_transaction_id: 'tx-abc-123',
        type: 'Donation',
        amount: '30.00',
        from_name: 'Private Friend',
        message: 'Secret personal note',
        is_public: false,
        timestamp: '2026-04-01T12:00:00Z'
      })
    };
    const k1 = await dispatch(app, { method: 'POST', url: '/api/webhooks/kofi', body: kofiBody });
    assert.equal(k1.status, 200);
    assert.equal(k1.json.duplicate, undefined);

    const k2 = await dispatch(app, { method: 'POST', url: '/api/webhooks/kofi', body: kofiBody });
    assert.equal(k2.status, 200);
    assert.equal(k2.json.duplicate, true);
    assert.equal(k2.json.id, k1.json.id);

    const pubDash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(pubDash.text.includes('Secret personal note'), false);
    assert.equal(pubDash.json.total_raised, 70);
  } finally {
    db.close();
  }
});

test('Phase 3 Features: covered_through, /api/badge.svg, /api/widget, aliases, perk fulfillment, year freeze, audit & backup', async () => {
  const cov = computeCoveredThrough(
    Array.from({ length: 12 }, (_, i) => ({ month: i + 1, cost: 20 })),
    110,
    240,
    2026
  );
  assert.equal(cov.months_covered, 5);
  assert.equal(cov.month_name, 'May');
  assert.equal(cov.label, 'Covered through May 2026');

  const db = createDatabase(':memory:');
  const app = createApp({ db });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-backup-'));
  process.env.BACKUP_DIR = tmpDir;
  try {
    const { cookie } = await setupAdmin(app);
    await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 240,
        perks_enabled: true,
        perks: [{ amount: 50, title: 'Extra Streams', description: '4 streams' }]
      }
    });

    // Donor aliases merge "@alex-venmo" and "Alex M" into "Alex"
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/aliases',
      headers: { cookie },
      body: { alias_name: '@alex-venmo', canonical_name: 'Alex', discord_user_id: '123456789012345678' }
    });
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: '@alex-venmo', amount: 30, year: 2026, donated_at: '2026-02-01', is_recurring: true }
    });
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Alex', amount: 30, year: 2026, donated_at: '2026-03-01' }
    });

    const dash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dash.json.leaderboard.length, 1);
    assert.equal(dash.json.leaderboard[0].donor_name, 'Alex');
    assert.equal(dash.json.leaderboard[0].total_amount, 60);
    assert.equal(dash.json.covered_through.months_covered, 3);
    assert.equal(dash.json.recurring_monthly_total, 30);

    // Badge SVG & JSON widget
    const badge = await dispatch(app, { url: '/api/badge.svg?year=2026' });
    assert.equal(badge.status, 200);
    assert.match(badge.headers['content-type'], /image\/svg\+xml/);
    assert.match(badge.text, /25%/);

    const widget = await dispatch(app, { url: '/api/widget?year=2026' });
    assert.equal(widget.status, 200);
    assert.equal(widget.json.raised, 60);
    assert.equal(widget.json.covered_through, 'Covered through March 2026');

    // Perk fulfillment
    const fulfill = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/perks/fulfillment',
      headers: { cookie },
      body: { year: 2026, donor_name: 'Alex', perk_title: 'Extra Streams', fulfilled: true }
    });
    assert.equal(fulfill.status, 200);

    // Freeze year snapshot
    const freeze = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/years/2026/freeze',
      headers: { cookie },
      body: {}
    });
    assert.equal(freeze.status, 200);
    assert.equal(freeze.json.snapshot.yearly_target, 240);

    // Audit log & JSON export (redacts secrets) + SQLite VACUUM INTO backup
    const audit = await dispatch(app, { url: '/api/admin/audit', headers: { cookie } });
    assert.equal(audit.status, 200);
    assert.ok(audit.json.logs.length >= 3);

    const jsonBackup = await dispatch(app, { url: '/api/admin/backup/json', headers: { cookie } });
    assert.equal(jsonBackup.status, 200);
    assert.equal(jsonBackup.json.settings.session_secret, undefined);
    assert.equal(jsonBackup.json.donations.length, 2);

    const dbBackup = await dispatch(app, { method: 'POST', url: '/api/admin/backup', headers: { cookie }, body: {} });
    assert.equal(dbBackup.status, 200);
    assert.ok(fs.existsSync(path.join(tmpDir, dbBackup.json.filename)));
  } finally {
    delete process.env.BACKUP_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    db.close();
  }
});

test('Discord @Supporter role auto-assigns on approval, revokes on delete, and supports manual endpoint', async () => {
  const roleCalls = [];
  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/members/') && u.includes('/roles/')) {
      roleCalls.push({ method: opts.method, url: u, auth: opts.headers?.Authorization });
      return { ok: true, status: 204, text: async () => '' };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: '999999999999999999' }) };
  };

  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: mockFetch, enableDiscordBot: false });
  const { cookie } = await setupAdmin(app);
  try {
    const guildId = '1340039247494774936';
    const roleId = '1576076135597605054';
    const userId = '123456789012345678';
    const token = 'BotTokenExampleValueWithAtLeastTwentyCharacters';

    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        discord_bot_token: token,
        discord_guild_id: guildId,
        discord_supporter_role_id: roleId,
        discord_supporter_role_enabled: true,
        discord_supporter_min_amount: 20
      }
    });
    assert.equal(saveRes.status, 200);

    // Below minimum ($10 < $20) -> revokes / does not grant
    const small = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Tester', amount: 10, year: 2026, donated_at: '2026-04-01', discord_user_id: userId }
    });
    assert.equal(small.status, 201);
    assert.equal(roleCalls.at(-1).method, 'DELETE');

    // Second donation pushes total to $25 >= $20 -> assigns @Supporter via PUT
    const second = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Tester', amount: 15, year: 2026, donated_at: '2026-04-02', discord_user_id: userId }
    });
    assert.equal(second.status, 201);
    assert.equal(roleCalls.at(-1).method, 'PUT');
    assert.equal(
      roleCalls.at(-1).url,
      `https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`
    );
    assert.equal(roleCalls.at(-1).auth, `Bot ${token}`);

    // Deleting second donation drops total back to $10 < $20 -> revokes via DELETE
    const del = await dispatch(app, {
      method: 'DELETE',
      url: `/api/admin/donations/${second.json.donation.id}`,
      headers: { cookie }
    });
    assert.equal(del.status, 200);
    assert.equal(roleCalls.at(-1).method, 'DELETE');

    // Manual assign & revoke endpoint
    const manualAssign = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/supporter-role',
      headers: { cookie },
      body: { discord_user_id: userId, action: 'assign' }
    });
    assert.equal(manualAssign.status, 200);
    assert.equal(manualAssign.json.action, 'assigned');
    assert.equal(roleCalls.at(-1).method, 'PUT');

    const manualRevoke = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/supporter-role',
      headers: { cookie },
      body: { discord_user_id: userId, action: 'revoke' }
    });
    assert.equal(manualRevoke.status, 200);
    assert.equal(manualRevoke.json.action, 'revoked');
    assert.equal(roleCalls.at(-1).method, 'DELETE');

    // Anonymous gifts never hoist the donor into the public @Supporter group
    const anonUser = '223456789012345678';
    const anon = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: {
        donor_name: 'Shy Donor',
        amount: 50,
        year: 2026,
        donated_at: '2026-04-03',
        discord_user_id: anonUser,
        is_anonymous_public: true
      }
    });
    assert.equal(anon.status, 201);
    assert.ok(!roleCalls.some((c) => c.method === 'PUT' && c.url.includes(anonUser)));

    // Moving an approved donation out of the active year revokes @Supporter
    const moverUser = '323456789012345678';
    const mover = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Mover', amount: 30, year: 2026, donated_at: '2026-04-04', discord_user_id: moverUser }
    });
    assert.equal(mover.status, 201);
    assert.equal(roleCalls.at(-1).method, 'PUT');
    const moved = await dispatch(app, {
      method: 'PUT',
      url: `/api/admin/donations/${mover.json.donation.id}`,
      headers: { cookie },
      body: { year: 2025, donated_at: '2025-04-04' }
    });
    assert.equal(moved.status, 200);
    assert.equal(roleCalls.at(-1).method, 'DELETE');
    assert.ok(roleCalls.at(-1).url.includes(moverUser));
  } finally {
    db.close();
  }
});
