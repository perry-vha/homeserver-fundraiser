const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const http = require('node:http');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/app');
const { annualizeSubscription, generateDynamicMilestones } = require('../src/wallos');
const { getConfiguredPaymentMethods, buildPaymentUrls, generateQrPngBuffer } = require('../src/payments');
const {
  resolveDiscordElements,
  buildPerksField,
  buildThermometerComponents,
  buildPinnedEmbed
} = require('../src/discord');
const {
  resolveDiscordImageConfig,
  getThermometerImageDimensions,
  buildThermometerSvg
} = require('../src/thermometerImage');

/**
 * Dispatches an HTTP request directly through the Express app without binding a TCP port.
 */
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
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        buffer: rawBuf,
        text: rawText,
        json: parsed
      });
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

const TEST_ADMIN_USER = 'admin';
const TEST_ADMIN_PASS = 'Str0ngPassw0rd!';

async function setupAndLoginAdmin(app, { username = TEST_ADMIN_USER, password = TEST_ADMIN_PASS } = {}) {
  const setupRes = await dispatch(app, {
    method: 'POST',
    url: '/api/auth/setup',
    body: {
      setup_token: app.setupToken,
      username,
      password
    }
  });
  assert.equal(setupRes.status, 201);
  const rawCookie = Array.isArray(setupRes.headers['set-cookie'])
    ? setupRes.headers['set-cookie'][0]
    : setupRes.headers['set-cookie'];
  return rawCookie.split(';')[0];
}

function createWallosMockFetch() {
  return async (url) => {
    const u = String(url);
    if (u.includes('get_subscriptions.php')) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          subscriptions: [
            { id: 1, name: 'Cloudflare Domain', price: 12, cycle: 4, frequency: 1, category_id: 1, category_name: 'Homeserver', inactive: 0, archived: 0 },
            { id: 2, name: 'Backblaze B2', price: 10, cycle: 3, frequency: 1, category_id: 1, category_name: 'Homeserver', inactive: 0, archived: 0 },
            { id: 5, name: 'NinjaCentral', price: 60.52, cycle: 5, frequency: 1, category_id: 1, category_name: 'Homeserver', inactive: 0, archived: 0 },
            { id: 3, name: 'Spotify', price: 15, cycle: 3, frequency: 1, category_id: 2, category_name: 'Personal', inactive: 0, archived: 0 },
            { id: 4, name: 'Old VPS', price: 20, cycle: 3, frequency: 1, category_id: 1, category_name: 'Homeserver', inactive: 1, archived: 0 }
          ]
        })
      };
    }
    if (u.includes('get_categories.php')) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          categories: [
            { id: 1, name: 'Homeserver' },
            { id: 2, name: 'Personal' }
          ]
        })
      };
    }
    if (u.includes('get_monthly_cost.php')) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          monthly_cost: '26.00',
          currency_symbol: '$',
          currency_code: 'USD'
        })
      };
    }
    throw new Error(`Unexpected URL in mock: ${u}`);
  };
}

test('annualizeSubscription handles daily, weekly, monthly, yearly, and lifetime cycles', () => {
  assert.equal(annualizeSubscription({ price: 1, cycle: 1, frequency: 1 }), 365);
  assert.equal(annualizeSubscription({ price: 10, cycle: 2, frequency: 1 }), 520);
  assert.equal(annualizeSubscription({ price: 15, cycle: 3, frequency: 1 }), 180);
  assert.equal(annualizeSubscription({ price: 120, cycle: 4, frequency: 1 }), 120);
  assert.equal(annualizeSubscription({ price: 30, cycle: 3, frequency: 3 }), 120);
  assert.equal(annualizeSubscription({ price: 60.52, cycle: 5, frequency: 1 }), 0);
  assert.equal(annualizeSubscription({ price: 60, cycle: 'Lifetime', frequency: 1 }), 0);
});

test('generateDynamicMilestones builds cumulative tiers from Wallos subs and falls back cleanly', () => {
  // No recurring subscriptions -> falls back to defaults
  const empty = generateDynamicMilestones([{ name: 'Lifetime Sub', is_lifetime: true, yearly_cost: 0 }]);
  assert.equal(empty.source, 'default');
  assert.equal(empty.milestones.length, 4);

  // Single recurring subscription -> 50% + 100%
  const single = generateDynamicMilestones([{ name: 'Server Host', is_lifetime: false, yearly_cost: 120 }]);
  assert.equal(single.source, 'wallos');
  assert.deepEqual(single.milestones, [
    { percent: 50, label: 'Halfway Funded' },
    { percent: 100, label: 'Server Host' }
  ]);

  // 2 recurring subscriptions -> one per sub
  const pair = generateDynamicMilestones([
    { name: 'Backblaze B2', is_lifetime: false, yearly_cost: 120 },
    { name: 'Cloudflare Domain', is_lifetime: false, yearly_cost: 12 }
  ]);
  assert.equal(pair.source, 'wallos');
  assert.equal(pair.milestones.length, 2);
  assert.equal(pair.milestones[0].label, 'Backblaze B2');
  assert.equal(pair.milestones[0].percent, 91);
  assert.equal(pair.milestones[1].label, 'Cloudflare Domain');
  assert.equal(pair.milestones[1].percent, 100);

  // Many subscriptions -> 4 well-spaced tiers ending at 100%
  const many = generateDynamicMilestones([
    { name: 'AEON/BP', is_lifetime: false, yearly_cost: 96 },
    { name: 'Eweka', is_lifetime: false, yearly_cost: 30 },
    { name: 'NewsgroupNinja', is_lifetime: false, yearly_cost: 30 },
    { name: 'Dream4K', is_lifetime: false, yearly_cost: 27.52 },
    { name: 'PIA', is_lifetime: false, yearly_cost: 26.33 },
    { name: 'DrunkenSlug', is_lifetime: false, yearly_cost: 25 },
    { name: 'OpenSubtitles', is_lifetime: false, yearly_cost: 20 },
    { name: 'Porkbun', is_lifetime: false, yearly_cost: 14.21 },
    { name: 'abNZB', is_lifetime: false, yearly_cost: 12 },
    { name: 'NewsDemon', is_lifetime: false, yearly_cost: 10 }
  ]);
  assert.equal(many.source, 'wallos');
  assert.equal(many.milestones.length, 4);
  assert.equal(many.milestones[many.milestones.length - 1].percent, 100);
  for (let i = 1; i < many.milestones.length; i += 1) {
    assert.ok(many.milestones[i].percent > many.milestones[i - 1].percent);
  }
});

test('public dashboard, PIN auth, donations CRUD, leaderboard, and anonymous masking', async () => {
  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: createWallosMockFetch() });

  try {
    // 1. Health & HTML page
    const health = await dispatch(app, { url: '/api/health' });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const html = await dispatch(app, { url: '/' });
    assert.equal(html.status, 200);
    assert.match(html.text, /thermo-mercury/);

    // 2. Unauthenticated admin call rejected
    const unauth = await dispatch(app, { url: '/api/admin/overview' });
    assert.equal(unauth.status, 401);

    // 3. First-run setup creates admin account, then wrong password rejected & valid login sets cookie
    const setupCookie = await setupAndLoginAdmin(app);
    assert.ok(setupCookie.startsWith('hs_admin_session='));

    const badLogin = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/login',
      body: { username: TEST_ADMIN_USER, password: 'WrongPassword123' }
    });
    assert.equal(badLogin.status, 401);

    // 4. Valid login sets cookie
    const login = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/login',
      body: { username: TEST_ADMIN_USER, password: TEST_ADMIN_PASS }
    });
    assert.equal(login.status, 200);
    const setCookieHeader = login.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
    const cookie = rawCookie.split(';')[0];

    // 5. Configure Wallos with category filter "Homeserver" ($12/yr + $10*12/yr = $132/yr)
    const syncRes = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/wallos/sync',
      headers: { cookie },
      body: {
        year: 2026,
        wallos_url: 'https://wallos.local',
        wallos_api_key: 'secret-key-123',
        wallos_category_filter: 'Homeserver'
      }
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.result.yearly_target, 132);
    assert.equal(syncRes.json.result.subscriptions.length, 3);
    const lifetimeSub = syncRes.json.result.subscriptions.find((s) => s.name === 'NinjaCentral');
    assert.equal(lifetimeSub.is_lifetime, true);
    assert.equal(lifetimeSub.yearly_cost, 0);
    assert.equal(lifetimeSub.price, 60.52);

    // 6. Add two donations (one public, one anonymous-public)
    const d1 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: {
        donor_name: 'Uncle Bob',
        amount: 50,
        year: 2026,
        donated_at: '2026-03-10',
        payment_method: 'Venmo',
        note: 'For Plex!'
      }
    });
    assert.equal(d1.status, 201);

    const d2 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: {
        donor_name: 'Aunt Sue',
        amount: 16,
        year: 2026,
        donated_at: '2026-04-01',
        payment_method: 'Zelle',
        is_anonymous_public: true
      }
    });
    assert.equal(d2.status, 201);

    // 7. Verify public dashboard masks Aunt Sue, never leaks wallos_api_key, and computes 50% thermometer
    const dash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dash.status, 200);
    assert.equal(dash.json.yearly_target, 132);
    assert.equal(dash.json.total_raised, 66);
    assert.equal(dash.json.remaining, 66);
    assert.equal(dash.json.percent, 50);
    assert.equal(dash.json.thermometer_percent, 50);
    assert.equal(dash.json.donations.some((d) => d.donor_name === 'Anonymous Friend'), true);
    assert.equal(dash.json.donations.some((d) => d.donor_name === 'Aunt Sue'), false);
    assert.equal(dash.text.includes('secret-key-123'), false);
    assert.equal(dash.json.milestones_mode, 'auto');
    assert.equal(dash.json.milestones_source, 'wallos');
    assert.equal(dash.json.show_milestones, true);
    assert.deepEqual(dash.json.milestones, [
      { percent: 91, label: 'Backblaze B2' },
      { percent: 100, label: 'Cloudflare Domain' }
    ]);

    // 8. Admin overview sees real name + masked API key preview
    const admin = await dispatch(app, {
      url: '/api/admin/overview?year=2026',
      headers: { cookie }
    });
    assert.equal(admin.status, 200);
    assert.equal(admin.json.donations.some((d) => d.donor_name === 'Aunt Sue'), true);
    assert.equal(admin.json.settings.wallos_api_key_set, true);
    assert.equal(admin.json.settings.wallos_api_key_preview, '••••-123');

    // 9. Update and delete donation
    const editRes = await dispatch(app, {
      method: 'PUT',
      url: `/api/admin/donations/${d1.json.donation.id}`,
      headers: { cookie },
      body: { amount: 66 }
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.json.donation.amount, 66);

    // 10. Unfiltered Wallos uses 12-month get_monthly_cost sum (12 * 26 = 312)
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/wallos/sync',
      headers: { cookie },
      body: {
        year: 2026,
        wallos_category_filter: ''
      }
    });
    const dashUnfiltered = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashUnfiltered.json.yearly_target, 312);

    // 11. CSV Export works
    const csvRes = await dispatch(app, {
      url: '/api/admin/donations/export?year=2026',
      headers: { cookie }
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.text, /Uncle Bob/);
    assert.match(csvRes.text, /Aunt Sue/);

    // 12. Delete donation
    const delRes = await dispatch(app, {
      method: 'DELETE',
      url: `/api/admin/donations/${d2.json.donation.id}`,
      headers: { cookie }
    });
    assert.equal(delRes.status, 200);

    // 13. Leaderboard aggregation across multiple gifts from the same donor
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: {
        donor_name: 'Uncle Bob',
        amount: 34,
        year: 2026,
        donated_at: '2026-05-15'
      }
    });
    const dashAgg = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashAgg.json.leaderboard[0].donor_name, 'Uncle Bob');
    assert.equal(dashAgg.json.leaderboard[0].total_amount, 100);
    assert.equal(dashAgg.json.leaderboard[0].donation_count, 2);

    // 14. Manual target override & Admin password update (revokes old sessions)
    const settingsRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        target_override: 500
      }
    });
    assert.equal(settingsRes.status, 200);
    const dashOverride = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashOverride.json.yearly_target, 500);
    assert.equal(dashOverride.json.target_source, 'override');

    const pwChangeRes = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/account/password',
      headers: { cookie },
      body: {
        current_password: TEST_ADMIN_PASS,
        new_password: 'NewStr0ngPassword!'
      }
    });
    assert.equal(pwChangeRes.status, 200);
    const refreshedRawCookie = Array.isArray(pwChangeRes.headers['set-cookie'])
      ? pwChangeRes.headers['set-cookie'][0]
      : pwChangeRes.headers['set-cookie'];
    const refreshedCookie = refreshedRawCookie.split(';')[0];

    // Old session cookie is now revoked
    const oldSessionCheck = await dispatch(app, {
      url: '/api/admin/overview?year=2026',
      headers: { cookie }
    });
    assert.equal(oldSessionCheck.status, 401);

    const oldPwRes = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/login',
      body: { username: TEST_ADMIN_USER, password: TEST_ADMIN_PASS }
    });
    assert.equal(oldPwRes.status, 401);

    const newPwRes = await dispatch(app, {
      method: 'POST',
      url: '/api/auth/login',
      body: { username: TEST_ADMIN_USER, password: 'NewStr0ngPassword!' }
    });
    assert.equal(newPwRes.status, 200);

    // 15. Custom milestone override, hide toggle, and switch back to auto
    const customMsRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: refreshedCookie },
      body: {
        milestones_mode: 'custom',
        show_milestones: true,
        milestones: [
          { percent: 100, label: 'All Set!' },
          { percent: 40, label: 'Core Services' }
        ]
      }
    });
    assert.equal(customMsRes.status, 200);
    const dashCustomMs = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashCustomMs.json.milestones_mode, 'custom');
    assert.equal(dashCustomMs.json.milestones_source, 'custom');
    assert.deepEqual(dashCustomMs.json.milestones, [
      { percent: 40, label: 'Core Services' },
      { percent: 100, label: 'All Set!' }
    ]);

    const autoBackRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: refreshedCookie },
      body: { milestones_mode: 'auto', show_milestones: false }
    });
    assert.equal(autoBackRes.status, 200);
    const dashAutoBack = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashAutoBack.json.milestones_mode, 'auto');
    assert.equal(dashAutoBack.json.milestones_source, 'wallos');
    assert.equal(dashAutoBack.json.show_milestones, false);
  } finally {
    db.close();
  }
});

test('payment links, QR generation, pending pledges, Ko-fi webhook, Discord sync, PNG, stretch goals & rollover', async () => {
  // Unit check for buildPaymentUrls
  const methods = getConfiguredPaymentMethods({
    payments_enabled: '1',
    venmo_handle: '@test-user',
    paypal_handle: 'https://paypal.me/testuser',
    cashapp_handle: '$testtag',
    zelle_handle: 'pay@example.com',
    custom_payment_label: 'Ko-fi',
    custom_payment_url: 'https://ko-fi.com/testuser'
  });
  assert.equal(methods.length, 5);
  const venmoUrls = buildPaymentUrls(
    methods.find((m) => m.id === 'venmo'),
    { amount: 25, note: 'Plex 2026' }
  );
  assert.match(venmoUrls.url, /^https:\/\/venmo\.com\/test-user\?/);
  assert.match(venmoUrls.mobileUrl, /^venmo:\/\/paycharge\?/);
  assert.match(venmoUrls.mobileUrl, /amount=25\.00/);

  const paypalUrls = buildPaymentUrls(
    methods.find((m) => m.id === 'paypal'),
    { amount: 14.5, currencyCode: 'USD' }
  );
  assert.equal(paypalUrls.url, 'https://paypal.me/testuser/14.50USD');

  const cashUrls = buildPaymentUrls(
    methods.find((m) => m.id === 'cashapp'),
    { amount: 50 }
  );
  assert.equal(cashUrls.url, 'https://cash.app/$testtag/50.00');

  // Track Discord webhook calls
  const discordCalls = [];
  const wallosMock = createWallosMockFetch();
  const combinedFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/api/webhooks/')) {
      discordCalls.push({ url: u, method: opts.method || 'GET', body: opts.body });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: '999888777666' })
      };
    }
    return wallosMock(url, opts);
  };

  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: combinedFetch });

  try {
    // Login as admin
    const cookie = await setupAndLoginAdmin(app);

    // Configure target, payments, stretch goal, fair share, Ko-fi token, and Discord webhooks
    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 200,
        payments_enabled: true,
        current_password: TEST_ADMIN_PASS,
        venmo_handle: 'my-venmo',
        paypal_handle: 'my-paypal',
        zelle_handle: 'me@example.com',
        preset_amounts: [15, 30, 60],
        kofi_verification_token: 'kofi-secret-999',
        fair_share_users: 4,
        stretch_goal_enabled: true,
        stretch_goal_label: 'New 18TB Drive',
        stretch_goal_amount: 100,
        public_base_url: 'https://fund.example.com',
        discord_webhook_url: 'https://discord.com/api/webhooks/111/public-token',
        discord_admin_webhook_url: 'https://discord.com/api/webhooks/222/admin-token',
        discord_auto_update_pinned: true,
        discord_notify_donations: true,
        discord_notify_milestones: true
      }
    });
    assert.equal(saveRes.status, 200);
    // Allow queued Discord sync from settings save to settle
    await new Promise((r) => setTimeout(r, 30));

    // QR code endpoint works for configured method and rejects unconfigured
    const qrOk = await dispatch(app, { url: '/api/payments/qr?method=venmo&amount=30&note=Server' });
    assert.equal(qrOk.status, 200);
    assert.match(qrOk.json.svg, /<svg/);
    assert.match(qrOk.json.url, /my-venmo/);

    const qrBad = await dispatch(app, { url: '/api/payments/qr?method=cashapp&amount=30' });
    assert.equal(qrBad.status, 404);

    // Public pledge creates pending donation (excluded from dashboard) & pings admin Discord webhook
    const pledgeRes = await dispatch(app, {
      method: 'POST',
      url: '/api/pledges',
      body: {
        donor_name: 'Secret Sam',
        amount: 150,
        year: 2026,
        payment_method: 'Venmo',
        note: 'Enjoy!',
        is_anonymous_public: true
      }
    });
    assert.equal(pledgeRes.status, 201);
    assert.ok(discordCalls.some((c) => c.url.includes('/222/admin-token')));

    const dashBeforeApprove = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashBeforeApprove.json.total_raised, 0);
    assert.equal(dashBeforeApprove.json.fair_share.users, 4);
    assert.equal(dashBeforeApprove.json.fair_share.yearly_per_user, 50);
    assert.equal(dashBeforeApprove.json.payments_enabled, true);
    assert.equal(dashBeforeApprove.json.payment_methods.length, 3);

    // Admin approves pledge -> updates dashboard, creates Discord pinned message + sends anonymous donation alert + milestone alert
    const approveRes = await dispatch(app, {
      method: 'POST',
      url: `/api/admin/donations/${pledgeRes.json.pending_id}/approve`,
      headers: { cookie }
    });
    assert.equal(approveRes.status, 200);

    const dashAfterApprove = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashAfterApprove.json.total_raised, 150);
    assert.equal(dashAfterApprove.json.percent, 75);

    // Verify Discord POST ?wait=true happened and saved message ID, and anonymous donor name wasn't leaked to public webhook
    const publicDiscordCalls = discordCalls.filter((c) => c.url.includes('/111/public-token'));
    assert.ok(publicDiscordCalls.some((c) => c.method === 'POST' && c.url.includes('?wait=true')));
    const donationAlerts = publicDiscordCalls.filter(
      (c) => typeof c.body === 'string' && c.body.includes('New Contribution')
    );
    assert.equal(donationAlerts.length, 1);
    assert.equal(donationAlerts[0].body.includes('Secret Sam'), false);
    assert.equal(donationAlerts[0].body.includes('Anonymous Friend'), true);

    // Ko-fi webhook rejects invalid token, accepts valid token and pushes over 100% into Stretch Goal
    const kofiBad = await dispatch(app, {
      method: 'POST',
      url: '/api/webhooks/kofi',
      body: { data: JSON.stringify({ verification_token: 'wrong', amount: '10', from_name: 'X' }) }
    });
    assert.equal(kofiBad.status, 401);

    const kofiOk = await dispatch(app, {
      method: 'POST',
      url: '/api/webhooks/kofi',
      body: {
        data: JSON.stringify({
          verification_token: 'kofi-secret-999',
          amount: '100.00',
          from_name: 'Cousin Riley',
          message: 'Keep Plex alive!',
          is_public: true,
          timestamp: '2026-06-15T12:00:00Z'
        })
      }
    });
    assert.equal(kofiOk.status, 200);
    // Allow async Discord update queue from Ko-fi webhook to finish
    await new Promise((r) => setTimeout(r, 40));

    // Verify PATCH was called on existing pinned message ID after second donation
    assert.ok(
      discordCalls.some((c) => c.method === 'PATCH' && c.url.includes('/messages/999888777666'))
    );

    // Check Stretch Goal unlocked ($250 raised on $200 target -> $50 / $100 stretch = 50%)
    const dashStretched = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashStretched.json.total_raised, 250);
    assert.equal(dashStretched.json.surplus, 50);
    assert.equal(dashStretched.json.stretch_goal.unlocked, true);
    assert.equal(dashStretched.json.stretch_goal.stretch_raised, 50);
    assert.equal(dashStretched.json.stretch_goal.stretch_percent, 50);

    // Add a 2025 donation for Cousin Riley and check multi-year streak badge on 2026 leaderboard
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: {
        donor_name: 'Cousin Riley',
        amount: 40,
        year: 2025,
        donated_at: '2025-05-01'
      }
    });
    const dashBadges = await dispatch(app, { url: '/api/dashboard?year=2026' });
    const riley = dashBadges.json.leaderboard.find((e) => e.donor_name === 'Cousin Riley');
    assert.ok(riley);
    assert.equal(riley.years_supported, 2);
    assert.ok(riley.badges.includes('2-Year Supporter'));
    assert.ok(riley.badges.includes('Founding Backer'));

    // Rollover $50 surplus from 2026 into 2027
    const rolloverRes = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/rollover',
      headers: { cookie },
      body: { from_year: 2026 }
    });
    assert.equal(rolloverRes.status, 200);
    assert.equal(rolloverRes.json.to_year, 2027);
    const dash2027 = await dispatch(app, { url: '/api/dashboard?year=2027' });
    assert.equal(dash2027.json.total_raised, 50);

    // OpenGraph PNG returns real PNG bytes & HTML injects og:image
    const pngRes = await dispatch(app, { url: '/api/og-image.png?year=2026' });
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers['content-type'], 'image/png');
    assert.deepEqual(Array.from(pngRes.buffer.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const htmlRes = await dispatch(app, { url: '/' });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /property="og:image" content="https:\/\/fund\.example\.com\/api\/og-image\.png\?year=2026"/);
    assert.match(htmlRes.text, /125\.0% Funded/);
  } finally {
    db.close();
  }
});

test('private tracker Discord embeds include payment links and interactive Discord Bot handles Chip in & Modal pledges', async () => {
  const qrPng = await generateQrPngBuffer('https://venmo.com/test?amount=25.00');
  assert.ok(Buffer.isBuffer(qrPng) && qrPng.length > 0);
  assert.deepEqual(Array.from(qrPng.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  // 1. Unit check: buildPinnedEmbed with blank public_base_url (private tracker) + all payment methods
  const embedWithPayments = buildPinnedEmbed(
    {
      app_title: 'Private Server',
      selected_year: 2026,
      currency_symbol: '$',
      currency_code: 'USD',
      yearly_target: 400,
      total_raised: 100,
      remaining: 300,
      percent: 25,
      donor_count: 1,
      donation_count: 1,
      show_milestones: true,
      milestones: [{ percent: 50, label: 'Halfway' }],
      leaderboard: [{ donor_name: 'Alex', total_amount: 100 }],
      fair_share: { users: 8, yearly_per_user: 50, monthly_per_user: 4.17 }
    },
    {
      public_base_url: '',
      payments_enabled: '1',
      discord_include_payment_links: '1',
      discord_contribute_note: 'DM me if you prefer cash!',
      venmo_handle: 'my-venmo',
      paypal_handle: 'my-paypal',
      cashapp_handle: 'my-cash',
      zelle_handle: 'zelle@example.com',
      apple_cash_handle: '555-0199',
      custom_payment_label: 'Ko-fi',
      custom_payment_url: 'https://ko-fi.com/myserver',
      preset_amounts_json: JSON.stringify([10, 25, 50, 100])
    }
  );
  assert.equal(embedWithPayments.url, undefined);
  assert.equal(embedWithPayments.description.includes('View Live Thermometer'), false);
  const chipInField = embedWithPayments.fields.find((f) => f.name.includes('Ways to Chip In'));
  assert.ok(chipInField);
  assert.ok(chipInField.value.length <= 1024);
  assert.match(chipInField.value, /\*\*Venmo\*\*/);
  assert.match(chipInField.value, /https:\/\/venmo\.com\/my-venmo/);
  assert.match(chipInField.value, /https:\/\/paypal\.me\/my-paypal/);
  assert.match(chipInField.value, /https:\/\/cash\.app\/\$my-cash/);
  assert.match(chipInField.value, /\*\*Zelle\*\* — `zelle@example\.com`/);
  assert.match(chipInField.value, /\*\*Apple Cash\*\* — `555-0199`/);
  assert.match(chipInField.value, /https:\/\/ko-fi\.com\/myserver/);
  assert.match(chipInField.value, /Fair share \(8 users\)/);
  assert.match(chipInField.value, /DM me if you prefer cash!/);

  const embedHiddenPayments = buildPinnedEmbed(
    {
      app_title: 'Private Server',
      selected_year: 2026,
      currency_symbol: '$',
      yearly_target: 400,
      total_raised: 100,
      remaining: 300,
      percent: 25,
      donor_count: 1,
      donation_count: 1,
      milestones: [],
      leaderboard: []
    },
    {
      public_base_url: '',
      payments_enabled: '1',
      discord_include_payment_links: '0',
      venmo_handle: 'my-venmo'
    }
  );
  assert.equal(embedHiddenPayments.fields.some((f) => f.name.includes('Ways to Chip In')), false);

  // 2. Integration test: Bot REST sync, Bot test, and full interactive Discord Bot flows
  const discordRequests = [];
  const combinedFetch = async (url, opts = {}) => {
    const u = String(url);
    let parsedJson = null;
    let fileNames = [];
    if (opts.body instanceof FormData) {
      const payloadRaw = opts.body.get('payload_json');
      if (typeof payloadRaw === 'string') parsedJson = JSON.parse(payloadRaw);
      const f0 = opts.body.get('files[0]');
      if (f0) fileNames.push(f0.name || 'file');
    } else if (typeof opts.body === 'string') {
      try {
        parsedJson = JSON.parse(opts.body);
      } catch {
        parsedJson = null;
      }
    }

    discordRequests.push({
      url: u,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      json: parsedJson,
      fileNames
    });

    if (u.endsWith('/users/@me')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: '123456', username: 'ServerFundBot', discriminator: '0' })
      };
    }
    if (u.includes('/api/v10/channels/') && u.endsWith('/messages')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: '777666555444' })
      };
    }
    if (u.includes('/api/v10/channels/') && u.includes('/messages/')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: '777666555444' })
      };
    }
    if (u.includes('/interactions/') && u.endsWith('/callback')) {
      return { ok: true, status: 204, text: async () => '' };
    }
    if (u.startsWith('https://discord.com/api/webhooks/')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: '555' }) };
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: combinedFetch, enableDiscordBot: false });

  try {
    const cookie = await setupAndLoginAdmin(app);

    const secretBotToken = 'bot-token-super-secret-value-123456';
    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 300,
        payments_enabled: true,
        current_password: TEST_ADMIN_PASS,
        venmo_handle: 'homelab-venmo',
        zelle_handle: 'homelab@example.com',
        preset_amounts: [15, 30, 75],
        fair_share_users: 6,
        public_base_url: '',
        discord_include_payment_links: true,
        discord_contribute_note: 'Tap Chip in below to pay!',
        discord_bot_token: secretBotToken,
        discord_channel_id: '123456789012345678',
        discord_admin_webhook_url: 'https://discord.com/api/webhooks/999/admin-secret',
        discord_notify_donations: true
      }
    });
    assert.equal(saveRes.status, 200);

    // Ensure bot token is never leaked in public dashboard or raw in admin overview
    const pubDash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(pubDash.text.includes(secretBotToken), false);
    const adminOverview = await dispatch(app, { url: '/api/admin/overview?year=2026', headers: { cookie } });
    assert.equal(adminOverview.text.includes(secretBotToken), false);
    assert.equal(adminOverview.json.settings.discord_bot_token_set, true);
    assert.equal(adminOverview.json.settings.discord_bot_token_preview, '••••123456');
    assert.equal(adminOverview.json.settings.discord_active_mode, 'bot');

    // Test Bot endpoint
    const testBotRes = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/test',
      headers: { cookie },
      body: { target: 'bot' }
    });
    assert.equal(testBotRes.status, 200);
    assert.equal(testBotRes.json.bot_user, 'ServerFundBot');

    // Sync thermometer via Bot (POST first, then PATCH on second sync)
    const sync1 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/sync',
      headers: { cookie },
      body: { year: 2026 }
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.mode, 'bot');
    assert.equal(sync1.json.action, 'created');
    assert.equal(sync1.json.message_id, '777666555444');

    const botPostCall = discordRequests.find(
      (r) =>
        r.method === 'POST' &&
        r.url.endsWith('/channels/123456789012345678/messages') &&
        r.fileNames.includes('thermometer.png')
    );
    assert.ok(botPostCall);
    assert.equal(botPostCall.headers.Authorization, `Bot ${secretBotToken}`);
    const rowButtons = botPostCall.json.components[0].components;
    assert.equal(rowButtons.some((b) => b.custom_id === 'hs_chip_in'), true);
    assert.equal(rowButtons.some((b) => b.custom_id === 'hs_pledge_open'), true);
    assert.equal(rowButtons.some((b) => b.label === 'Live tracker'), false);

    const sync2 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/sync',
      headers: { cookie },
      body: { year: 2026 }
    });
    assert.equal(sync2.status, 200);
    assert.equal(sync2.json.action, 'updated');
    assert.ok(
      discordRequests.some(
        (r) =>
          r.method === 'PATCH' &&
          r.url.endsWith('/channels/123456789012345678/messages/777666555444')
      )
    );

    // Interaction 1: User clicks "Chip in" button -> ephemeral QR + dropdowns + buttons
    discordRequests.length = 0;
    await app.discordBot.handleInteraction({
      id: 'int-1',
      token: 'tok-1',
      type: 3,
      member: { nick: 'Sam', user: { id: 'u-1', username: 'sammy' } },
      data: { custom_id: 'hs_chip_in' }
    });
    const chipInCb = discordRequests.find((r) => r.url.includes('/int-1/tok-1/callback'));
    assert.ok(chipInCb);
    assert.equal(chipInCb.json.type, 4);
    assert.equal(chipInCb.json.data.flags, 64);
    assert.ok(chipInCb.fileNames.includes('payment-qr.png'));
    const amtSelect = chipInCb.json.data.components[0].components[0];
    assert.equal(amtSelect.custom_id, 'hs_sel_amt:venmo');
    const methodSelect = chipInCb.json.data.components[1].components[0];
    assert.equal(methodSelect.custom_id, 'hs_sel_method:30.00');
    const btnRow = chipInCb.json.data.components[2].components;
    assert.equal(btnRow[0].style, 5);
    assert.match(btnRow[0].url, /venmo\.com\/homelab-venmo/);
    assert.equal(btnRow[1].custom_id, 'hs_pledge_open:venmo:30.00');

    // Interaction 2: User selects $75 from amount dropdown -> type 7 update
    discordRequests.length = 0;
    await app.discordBot.handleInteraction({
      id: 'int-2',
      token: 'tok-2',
      type: 3,
      data: { custom_id: 'hs_sel_amt:venmo', values: ['75.00'] }
    });
    const amtCb = discordRequests.find((r) => r.url.includes('/int-2/tok-2/callback'));
    assert.equal(amtCb.json.type, 7);
    assert.match(amtCb.json.data.embeds[0].description, /\$75\.00/);
    assert.equal(amtCb.json.data.components[2].components[1].custom_id, 'hs_pledge_open:venmo:75.00');

    // Interaction 3: User switches method to Zelle -> type 7 update without Link button
    discordRequests.length = 0;
    await app.discordBot.handleInteraction({
      id: 'int-3',
      token: 'tok-3',
      type: 3,
      data: { custom_id: 'hs_sel_method:75.00', values: ['zelle'] }
    });
    const zelleCb = discordRequests.find((r) => r.url.includes('/int-3/tok-3/callback'));
    assert.equal(zelleCb.json.type, 7);
    assert.match(zelleCb.json.data.embeds[0].description, /homelab@example\.com/);
    assert.equal(zelleCb.json.data.components[2].components.length, 1);
    assert.equal(zelleCb.json.data.components[2].components[0].custom_id, 'hs_pledge_open:zelle:75.00');

    // Interaction 4: User clicks "I sent it" -> opens pre-filled Modal (type 9)
    discordRequests.length = 0;
    await app.discordBot.handleInteraction({
      id: 'int-4',
      token: 'tok-4',
      type: 3,
      member: { nick: 'Sam', user: { id: 'u-1', username: 'sammy' } },
      data: { custom_id: 'hs_pledge_open:venmo:75.00' }
    });
    const modalCb = discordRequests.find((r) => r.url.includes('/int-4/tok-4/callback'));
    assert.equal(modalCb.json.type, 9);
    assert.equal(modalCb.json.data.custom_id, 'hs_pledge_submit');
    assert.equal(modalCb.json.data.components[0].components[0].value, 'Sam');
    assert.equal(modalCb.json.data.components[1].components[0].value, '75.00');
    assert.equal(modalCb.json.data.components[2].components[0].value, 'Venmo');

    // Interaction 5: User submits Modal -> creates pending pledge, pings admin webhook, sends ephemeral ack
    discordRequests.length = 0;
    await app.discordBot.handleInteraction({
      id: 'int-5',
      token: 'tok-5',
      type: 5,
      member: { nick: 'Sam', user: { id: 'u-1', username: 'sammy' } },
      data: {
        custom_id: 'hs_pledge_submit',
        components: [
          { type: 1, components: [{ custom_id: 'donor_name', value: 'Sam' }] },
          { type: 1, components: [{ custom_id: 'amount', value: '$75.00' }] },
          { type: 1, components: [{ custom_id: 'payment_method', value: 'Venmo' }] },
          { type: 1, components: [{ custom_id: 'note', value: 'For the NAS!' }] },
          { type: 1, components: [{ custom_id: 'anonymous', value: 'yes' }] }
        ]
      }
    });
    assert.ok(discordRequests.some((r) => r.url.includes('/999/admin-secret')));
    const submitCb = discordRequests.find((r) => r.url.includes('/int-5/tok-5/callback'));
    assert.equal(submitCb.json.type, 4);
    assert.equal(submitCb.json.data.flags, 64);
    assert.match(submitCb.json.data.embeds[0].description, /Anonymous Friend/);

    // Verify pending pledge appears in admin overview and updates thermometer when approved
    const overviewWithPending = await dispatch(app, {
      url: '/api/admin/overview?year=2026',
      headers: { cookie }
    });
    assert.equal(overviewWithPending.json.pending_count, 1);
    const pendingId = overviewWithPending.json.pending_donations[0].id;
    assert.equal(overviewWithPending.json.pending_donations[0].amount, 75);
    assert.equal(overviewWithPending.json.pending_donations[0].is_anonymous_public, true);

    discordRequests.length = 0;
    const approveRes = await dispatch(app, {
      method: 'POST',
      url: `/api/admin/donations/${pendingId}/approve`,
      headers: { cookie }
    });
    assert.equal(approveRes.status, 200);
    assert.ok(
      discordRequests.some(
        (r) =>
          r.method === 'PATCH' &&
          r.url.endsWith('/channels/123456789012345678/messages/777666555444')
      )
    );
    const dashAfter = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashAfter.json.total_raised, 75);
    assert.equal(dashAfter.json.donations[0].donor_name, 'Anonymous Friend');
  } finally {
    db.close();
  }
});

test('customizable Discord message elements control embed fields, bot components, settings sync, and image attachments', async () => {
  // 1. resolveDiscordElements defaults, partial overrides, and legacy discord_include_payment_links fallback
  const defaults = resolveDiscordElements({});
  assert.equal(defaults.progress_bar, true);
  assert.equal(defaults.raised_summary, true);
  assert.equal(defaults.stretch_goal, true);
  assert.equal(defaults.portal_link, true);
  assert.equal(defaults.milestones, true);
  assert.equal(defaults.leaderboard, true);
  assert.equal(defaults.payment_links, true);
  assert.equal(defaults.fair_share, true);
  assert.equal(defaults.thermometer_image, true);
  assert.equal(defaults.footer, true);
  assert.equal(defaults.bot_buttons, true);

  const legacyHidden = resolveDiscordElements({ discord_include_payment_links: '0' });
  assert.equal(legacyHidden.payment_links, false);
  assert.equal(legacyHidden.progress_bar, true);

  const partialOverride = resolveDiscordElements({
    discord_include_payment_links: '0',
    discord_elements_json: JSON.stringify({ payment_links: true, leaderboard: false })
  });
  assert.equal(partialOverride.payment_links, true);
  assert.equal(partialOverride.leaderboard, false);
  assert.equal(partialOverride.milestones, true);

  // 2. buildPinnedEmbed element toggles
  const sampleDash = {
    app_title: 'Homelab Fund',
    selected_year: 2026,
    currency_symbol: '$',
    currency_code: 'USD',
    yearly_target: 200,
    total_raised: 250,
    remaining: 0,
    percent: 125,
    donor_count: 3,
    donation_count: 4,
    show_milestones: true,
    milestones: [{ percent: 50, label: 'Halfway' }, { percent: 100, label: 'Full' }],
    leaderboard: [{ donor_name: 'Alex', total_amount: 150 }],
    stretch_goal: { enabled: true, unlocked: true, label: 'NVMe Mirror', amount: 100, stretch_raised: 50, stretch_percent: 50 },
    fair_share: { users: 5, yearly_per_user: 40, monthly_per_user: 3.33 }
  };
  const baseSettings = {
    public_base_url: 'https://fund.example.com',
    payments_enabled: '1',
    venmo_handle: 'homelab-venmo',
    discord_contribute_note: 'Thanks for supporting!',
    preset_amounts_json: JSON.stringify([10, 25, 50])
  };

  // Hide payment_links while keeping fair_share + note -> shown in description; hide milestones, leaderboard, stretch_goal, image, footer
  const customEmbed = buildPinnedEmbed(sampleDash, {
    ...baseSettings,
    discord_elements_json: JSON.stringify({
      progress_bar: false,
      raised_summary: true,
      stretch_goal: false,
      portal_link: false,
      milestones: false,
      leaderboard: false,
      payment_links: false,
      fair_share: true,
      thermometer_image: false,
      footer: false,
      bot_buttons: false
    })
  });
  assert.equal(customEmbed.url, undefined);
  assert.equal(customEmbed.description.includes('['), false);
  assert.match(customEmbed.description, /\*\*Raised:\*\*/);
  assert.equal(customEmbed.description.includes('Stretch Goal'), false);
  assert.equal(customEmbed.description.includes('View Live Thermometer'), false);
  assert.match(customEmbed.description, /Fair share \(5 users\)/);
  assert.match(customEmbed.description, /Thanks for supporting!/);
  assert.deepEqual(customEmbed.fields, []);
  assert.equal(customEmbed.image, undefined);
  assert.equal(customEmbed.footer, undefined);
  assert.equal(customEmbed.timestamp, undefined);

  // Hide everything -> title-only embed with empty fields and no description/image/footer
  const minimalEmbed = buildPinnedEmbed(sampleDash, {
    ...baseSettings,
    discord_contribute_note: '',
    discord_elements_json: JSON.stringify({
      progress_bar: false,
      raised_summary: false,
      stretch_goal: false,
      portal_link: false,
      milestones: false,
      leaderboard: false,
      payment_links: false,
      fair_share: false,
      thermometer_image: false,
      footer: false,
      bot_buttons: false
    })
  });
  assert.equal(minimalEmbed.title, 'Homelab Fund (2026)');
  assert.equal(minimalEmbed.description, undefined);
  assert.deepEqual(minimalEmbed.fields, []);
  assert.equal(minimalEmbed.image, undefined);
  assert.equal(minimalEmbed.footer, undefined);

  // 3. buildThermometerComponents respects bot_buttons and portal_link
  assert.deepEqual(
    buildThermometerComponents(sampleDash, {
      ...baseSettings,
      discord_elements_json: JSON.stringify({ bot_buttons: false })
    }),
    []
  );
  const noPortalComponents = buildThermometerComponents(sampleDash, {
    ...baseSettings,
    discord_elements_json: JSON.stringify({ bot_buttons: true, portal_link: false })
  });
  assert.equal(noPortalComponents.length, 1);
  assert.equal(noPortalComponents[0].components.some((b) => b.custom_id === 'hs_chip_in'), true);
  assert.equal(noPortalComponents[0].components.some((b) => b.custom_id === 'hs_pledge_open'), true);
  assert.equal(noPortalComponents[0].components.some((b) => b.label === 'Live tracker'), false);

  // 4. API persistence + syncPinnedThermometerMessage without thermometer_image (Bot & Webhook, POST & PATCH)
  const discordRequests = [];
  const combinedFetch = async (url, opts = {}) => {
    const u = String(url);
    const isForm = opts.body instanceof FormData;
    const parsedJson = isForm
      ? JSON.parse(opts.body.get('payload_json'))
      : typeof opts.body === 'string'
        ? JSON.parse(opts.body)
        : null;
    discordRequests.push({
      url: u,
      method: opts.method || 'GET',
      isForm,
      contentType: opts.headers?.['Content-Type'] || opts.headers?.['content-type'] || '',
      json: parsedJson
    });

    if (u.includes('/api/v10/channels/') && u.endsWith('/messages')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'bot-msg-1' }) };
    }
    if (u.includes('/api/v10/channels/') && u.includes('/messages/')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'bot-msg-1' }) };
    }
    if (u.startsWith('https://discord.com/api/webhooks/')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'hook-msg-1' }) };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: combinedFetch });
  try {
    const cookie = await setupAndLoginAdmin(app);

    // Save custom elements via PUT /api/admin/settings
    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        target_override: 200,
        current_password: TEST_ADMIN_PASS,
        venmo_handle: 'homelab-venmo',
        discord_bot_token: 'bot-token-super-secret-value-123456',
        discord_channel_id: '123456789012345678',
        discord_auto_update_pinned: false,
        discord_elements: {
          thermometer_image: false,
          payment_links: false,
          bot_buttons: false,
          leaderboard: false
        }
      }
    });
    assert.equal(saveRes.status, 200);

    const overview1 = await dispatch(app, { url: '/api/admin/overview?year=2026', headers: { cookie } });
    assert.equal(overview1.json.settings.discord_include_payment_links, false);
    assert.equal(overview1.json.settings.discord_elements.thermometer_image, false);
    assert.equal(overview1.json.settings.discord_elements.payment_links, false);
    assert.equal(overview1.json.settings.discord_elements.bot_buttons, false);
    assert.equal(overview1.json.settings.discord_elements.leaderboard, false);
    assert.equal(overview1.json.settings.discord_elements.progress_bar, true);

    // Sync via Bot POST without image -> JSON body (not FormData), no attachments, no components
    const botSync1 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/sync',
      headers: { cookie },
      body: { year: 2026 }
    });
    assert.equal(botSync1.status, 200);
    const botPost = discordRequests[discordRequests.length - 1];
    assert.equal(botPost.method, 'POST');
    assert.equal(botPost.isForm, false);
    assert.equal(botPost.contentType, 'application/json');
    assert.equal(botPost.json.attachments, undefined);
    assert.equal(botPost.json.embeds[0].image, undefined);
    assert.deepEqual(botPost.json.components, []);

    // Second sync via Bot PATCH without image -> sends attachments: [] to clear any prior PNG
    const botSync2 = await dispatch(app, {
      method: 'POST',
      url: '/api/admin/discord/sync',
      headers: { cookie },
      body: { year: 2026 }
    });
    assert.equal(botSync2.status, 200);
    const botPatch = discordRequests[discordRequests.length - 1];
    assert.equal(botPatch.method, 'PATCH');
    assert.equal(botPatch.isForm, false);
    assert.deepEqual(botPatch.json.attachments, []);

    // Partial update via legacy discord_include_payment_links syncs payment_links without wiping other keys
    await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        clear_discord_bot: true,
        discord_webhook_url: 'https://discord.com/api/webhooks/111/public-token',
        discord_include_payment_links: true
      }
    });
    const overview2 = await dispatch(app, { url: '/api/admin/overview?year=2026', headers: { cookie } });
    assert.equal(overview2.json.settings.discord_elements.payment_links, true);
    assert.equal(overview2.json.settings.discord_elements.thermometer_image, false);

    // Webhook POST & PATCH without image
    discordRequests.length = 0;
    await dispatch(app, { method: 'POST', url: '/api/admin/discord/sync', headers: { cookie }, body: { year: 2026 } });
    assert.equal(discordRequests[0].method, 'POST');
    assert.equal(discordRequests[0].isForm, false);
    assert.equal(discordRequests[0].json.attachments, undefined);
    assert.equal(discordRequests[0].json.embeds[0].image, undefined);

    await dispatch(app, { method: 'POST', url: '/api/admin/discord/sync', headers: { cookie }, body: { year: 2026 } });
    assert.equal(discordRequests[1].method, 'PATCH');
    assert.equal(discordRequests[1].isForm, false);
    assert.deepEqual(discordRequests[1].json.attachments, []);
  } finally {
    db.close();
  }
});

test('customizable thermometer image layouts, themes, accents, detail toggles, and portal thermometer settings', async () => {
  // 1. Config resolution & dimensions
  assert.deepEqual(getThermometerImageDimensions({ layout: 'standard' }), { width: 1200, height: 630 });
  assert.deepEqual(getThermometerImageDimensions({ layout: 'horizontal' }), { width: 1200, height: 340 });
  assert.deepEqual(getThermometerImageDimensions({ layout: 'compact' }), { width: 900, height: 240 });

  const resolvedFallback = resolveDiscordImageConfig({
    discord_image_config_json: JSON.stringify({
      layout: 'invalid',
      theme: 'neon',
      accent: 'unknown',
      show_footer: false
    })
  });
  assert.equal(resolvedFallback.layout, 'standard');
  assert.equal(resolvedFallback.theme, 'light');
  assert.equal(resolvedFallback.accent, 'terracotta');
  assert.equal(resolvedFallback.show_footer, false);
  assert.equal(resolvedFallback.show_scale, true);

  // 2. SVG generation across standard, horizontal, compact, dark theme, accents, and hidden details
  const sampleDash = {
    app_title: 'Homelab Fund',
    app_subtitle: 'Keep services online',
    selected_year: 2026,
    currency_symbol: '$',
    yearly_target: 200,
    total_raised: 250,
    remaining: 0,
    percent: 125,
    thermometer_percent: 100,
    donor_count: 3,
    donation_count: 4,
    show_milestones: true,
    milestones: [{ percent: 50, label: 'Storage' }, { percent: 100, label: 'Full' }],
    leaderboard: [{ donor_name: 'Alex', total_amount: 150, donation_count: 2 }],
    stretch_goal: { enabled: true, unlocked: true, label: 'NVMe Mirror', amount: 100, stretch_raised: 50, stretch_percent: 50 }
  };

  const stdHiddenSvg = buildThermometerSvg(sampleDash, {
    layout: 'standard',
    theme: 'dark',
    accent: 'ocean',
    show_scale: false,
    show_metrics: false,
    show_milestones: false,
    show_top_supporters: false,
    show_stretch_goal: false,
    show_footer: false
  });
  assert.match(stdHiddenSvg, /width="1200" height="630"/);
  assert.match(stdHiddenSvg, /#161412/); // dark paper
  assert.match(stdHiddenSvg, /#5a9bd0/); // dark ocean accent
  assert.equal(stdHiddenSvg.includes('Remaining'), false);
  assert.equal(stdHiddenSvg.includes('Funding milestones'), false);
  assert.equal(stdHiddenSvg.includes('Top supporters'), false);
  assert.equal(stdHiddenSvg.includes('Stretch goal:'), false);
  assert.equal(stdHiddenSvg.includes('>0%</text>'), false);

  const horizSvg = buildThermometerSvg(sampleDash, {
    layout: 'horizontal',
    theme: 'light',
    accent: 'brass',
    show_scale: true,
    show_metrics: true,
    show_milestones: true,
    show_top_supporters: true,
    show_stretch_goal: true,
    show_footer: true
  });
  assert.match(horizSvg, /width="1200" height="340"/);
  assert.match(horizSvg, /#9a6b16/);
  assert.match(horizSvg, /Stretch \(NVMe Mirror\)/);

  const compactMinimalSvg = buildThermometerSvg(sampleDash, {
    layout: 'compact',
    theme: 'dark',
    accent: 'forest',
    show_scale: false,
    show_metrics: false,
    show_milestones: false,
    show_top_supporters: false,
    show_stretch_goal: false,
    show_footer: false
  });
  assert.match(compactMinimalSvg, /width="900" height="240"/);
  assert.equal(compactMinimalSvg.includes('supporter'), false);
  assert.equal(compactMinimalSvg.includes('>0%</text>'), false);

  // 3. API persistence, preview endpoint, og-image endpoint, and OG meta dimensions
  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: createWallosMockFetch() });
  try {
    const unauthPreview = await dispatch(app, { url: '/api/admin/thermometer/preview.png?layout=compact' });
    assert.equal(unauthPreview.status, 401);

    const cookie = await setupAndLoginAdmin(app);

    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        target_override: 300,
        discord_image_config: {
          layout: 'horizontal',
          theme: 'dark',
          accent: 'ocean',
          show_milestones: false,
          show_footer: false
        },
        portal_thermometer: {
          layout: 'compact',
          accent: 'forest',
          show_scale: false,
          show_bulb: false,
          show_metrics: false,
          show_percent_pill: true,
          show_source_badge: false,
          show_celebration: false
        }
      }
    });
    assert.equal(saveRes.status, 200);

    const overview = await dispatch(app, { url: '/api/admin/overview?year=2026', headers: { cookie } });
    assert.equal(overview.json.settings.discord_image_config.layout, 'horizontal');
    assert.equal(overview.json.settings.discord_image_config.theme, 'dark');
    assert.equal(overview.json.settings.discord_image_config.accent, 'ocean');
    assert.equal(overview.json.settings.discord_image_config.show_milestones, false);
    assert.equal(overview.json.settings.discord_image_config.show_footer, false);
    assert.equal(overview.json.settings.portal_thermometer.layout, 'compact');
    assert.equal(overview.json.settings.portal_thermometer.accent, 'forest');
    assert.equal(overview.json.settings.portal_thermometer.show_bulb, false);
    assert.equal(overview.json.settings.portal_thermometer.show_celebration, false);

    const dash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dash.json.portal_thermometer.layout, 'compact');
    assert.equal(dash.json.portal_thermometer.accent, 'forest');
    assert.equal(dash.json.portal_thermometer.show_scale, false);
    assert.equal(dash.json.portal_thermometer.show_metrics, false);

    // OG meta tags reflect horizontal 1200x340 dimensions
    const htmlRes = await dispatch(app, { url: '/' });
    assert.match(htmlRes.text, /property="og:image:width" content="1200"/);
    assert.match(htmlRes.text, /property="og:image:height" content="340"/);

    // Live OG image & Admin preview PNG return valid PNG bytes
    const ogPng = await dispatch(app, { url: '/api/og-image.png?year=2026' });
    assert.equal(ogPng.status, 200);
    assert.equal(ogPng.headers['content-type'], 'image/png');
    assert.deepEqual(Array.from(ogPng.buffer.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const previewPng = await dispatch(app, {
      url: '/api/admin/thermometer/preview.png?year=2026&layout=compact&theme=dark&accent=brass&show_scale=0',
      headers: { cookie }
    });
    assert.equal(previewPng.status, 200);
    assert.equal(previewPng.headers['content-type'], 'image/png');
    assert.deepEqual(Array.from(previewPng.buffer.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    db.close();
  }
});

test('Kickstarter-style supporter perks & donation unlocks work across portal API, Discord embed, and Discord bot', async () => {
  const discordCalls = [];
  const combinedFetch = async (url, opts = {}) => {
    const u = String(url);
    let json = null;
    if (opts.body instanceof FormData) {
      const raw = opts.body.get('payload_json');
      if (typeof raw === 'string') json = JSON.parse(raw);
    } else if (typeof opts.body === 'string') {
      json = JSON.parse(opts.body);
    }
    discordCalls.push({ url: u, method: opts.method || 'GET', json });
    if (u.includes('/interactions/') && u.endsWith('/callback')) {
      return { ok: true, status: 204, text: async () => '' };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: combinedFetch });

  try {
    const cookie = await setupAndLoginAdmin(app);

    // 1. Validation rejects incomplete perk tier
    const badPerkRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        perks_enabled: true,
        perks: [{ amount: 0, title: 'Missing price' }]
      }
    });
    assert.equal(badPerkRes.status, 400);

    // 2. Save unsorted perks + custom intro + payment methods
    const saveRes = await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 300,
        current_password: TEST_ADMIN_PASS,
        venmo_handle: 'homelab-venmo',
        preset_amounts: [10, 25, 50],
        perks_enabled: true,
        perks_title: 'Optional Bonus Unlocks',
        perks_intro: 'Server is free for friends & family; chipping in unlocks extras!',
        perks: [
          { amount: 50, title: 'IPTV Access', description: 'Live channels & DVR' },
          { amount: 25, title: 'Extra Emby Streams', description: 'Up to 4 concurrent streams' }
        ]
      }
    });
    assert.equal(saveRes.status, 200);

    // Add two donors: $60 (unlocks both $25 and $50) and $30 (unlocks $25 only)
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Alice', amount: 60, year: 2026, donated_at: '2026-04-01' }
    });
    await dispatch(app, {
      method: 'POST',
      url: '/api/admin/donations',
      headers: { cookie },
      body: { donor_name: 'Bob', amount: 30, year: 2026, donated_at: '2026-04-02' }
    });

    // 3. Dashboard returns sorted perks with accurate backer_count
    const dash = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dash.status, 200);
    assert.equal(dash.json.perks.enabled, true);
    assert.equal(dash.json.perks.title, 'Optional Bonus Unlocks');
    assert.match(dash.json.perks.intro, /free for friends & family/);
    assert.equal(dash.json.perks.items.length, 2);
    assert.equal(dash.json.perks.items[0].amount, 25);
    assert.equal(dash.json.perks.items[0].title, 'Extra Emby Streams');
    assert.equal(dash.json.perks.items[0].backer_count, 2);
    assert.equal(dash.json.perks.items[1].amount, 50);
    assert.equal(dash.json.perks.items[1].title, 'IPTV Access');
    assert.equal(dash.json.perks.items[1].backer_count, 1);

    // 4. buildPerksField & buildPinnedEmbed render perks before Ways to Chip In and respect toggle
    const embed = buildPinnedEmbed(dash.json, {
      payments_enabled: '1',
      venmo_handle: 'homelab-venmo',
      discord_elements_json: JSON.stringify({ perks: true, payment_links: true })
    });
    const perksIdx = embed.fields.findIndex((f) => f.name.includes('Optional Bonus Unlocks'));
    const payIdx = embed.fields.findIndex((f) => f.name.includes('Ways to Chip In'));
    assert.ok(perksIdx >= 0);
    assert.ok(payIdx > perksIdx);
    assert.match(embed.fields[perksIdx].value, /free for friends & family/);
    assert.match(embed.fields[perksIdx].value, /\$25\+ — Extra Emby Streams/);
    assert.match(embed.fields[perksIdx].value, /\$50\+ — IPTV Access/);

    const embedHiddenPerks = buildPinnedEmbed(dash.json, {
      payments_enabled: '1',
      venmo_handle: 'homelab-venmo',
      discord_elements_json: JSON.stringify({ perks: false })
    });
    assert.equal(embedHiddenPerks.fields.some((f) => f.name.includes('Optional Bonus Unlocks')), false);

    // 1024-char truncation safety
    const longPerksField = buildPerksField(
      {
        currency_symbol: '$',
        perks: {
          enabled: true,
          title: 'Perks',
          intro: 'A'.repeat(400),
          items: Array.from({ length: 10 }, (_, i) => ({
            amount: (i + 1) * 10,
            title: `Tier ${i + 1}`,
            description: 'B'.repeat(90)
          }))
        }
      },
      {}
    );
    assert.ok(longPerksField.value.length <= 1024);
    assert.equal(longPerksField.value.endsWith('…'), true);

    // 5. Discord Bot hs_chip_in includes perk labels in amount dropdown and unlocks in description
    await app.discordBot.handleInteraction({
      id: 'int-perks-1',
      token: 'tok-perks-1',
      type: 3,
      data: { custom_id: 'hs_chip_in' }
    });
    const chipCb = discordCalls.find((c) => c.url.includes('/int-perks-1/tok-perks-1/callback'));
    assert.ok(chipCb);
    const amtOpts = chipCb.json.data.components[0].components[0].options;
    assert.ok(amtOpts.some((o) => o.value === '25.00' && o.label.includes('Extra Emby Streams')));
    assert.ok(amtOpts.some((o) => o.value === '50.00' && o.label.includes('IPTV Access')));
    // Default selected amount is $25.00 (from perk/preset), which unlocks Extra Emby Streams
    assert.match(chipCb.json.data.embeds[0].description, /Unlocks:.*Extra Emby Streams/);
  } finally {
    db.close();
  }
});

test('anonymous donors stay separate on leaderboard while repeat anonymous gifts by one donor aggregate', async () => {
  const db = createDatabase(':memory:');
  const app = createApp({ db, fetchImpl: createWallosMockFetch() });

  try {
    const cookie = await setupAndLoginAdmin(app);

    await dispatch(app, {
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie },
      body: {
        active_year_mode: 'manual',
        active_year: 2026,
        target_override: 500,
        perks_enabled: true,
        perks: [{ amount: 200, title: 'VIP Rack' }]
      }
    });

    // 1. Distinct anonymous donors + repeat anonymous gifts from Alice (60 + 80 = 140) and Bob (100)
    const addDonation = (body) =>
      dispatch(app, {
        method: 'POST',
        url: '/api/admin/donations',
        headers: { cookie },
        body
      });

    await addDonation({ donor_name: 'Alice', amount: 60, year: 2026, donated_at: '2026-01-10', is_anonymous_public: true });
    await addDonation({ donor_name: 'Alice', amount: 80, year: 2026, donated_at: '2026-02-10', is_anonymous_public: true });
    await addDonation({ donor_name: 'Bob', amount: 100, year: 2026, donated_at: '2026-02-15', is_anonymous_public: true });

    const dashTwo = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashTwo.status, 200);
    assert.equal(dashTwo.json.donor_count, 2);
    assert.equal(dashTwo.json.donation_count, 3);
    assert.equal(dashTwo.json.leaderboard.length, 2);
    assert.deepEqual(
      dashTwo.json.leaderboard.map((e) => ({
        donor_name: e.donor_name,
        total_amount: e.total_amount,
        donation_count: e.donation_count
      })),
      [
        { donor_name: 'Anonymous Friend', total_amount: 140, donation_count: 2 },
        { donor_name: 'Anonymous Friend', total_amount: 100, donation_count: 1 }
      ]
    );
    assert.equal(dashTwo.text.includes('Alice'), false);
    assert.equal(dashTwo.text.includes('Bob'), false);

    // 2. Public + anonymous gifts from the same donor stay separate; generic "Anonymous" names stay separate
    await addDonation({ donor_name: 'Charlie', amount: 50, year: 2026, donated_at: '2026-03-01', is_anonymous_public: false });
    await addDonation({ donor_name: 'Charlie', amount: 75, year: 2026, donated_at: '2026-03-02', is_anonymous_public: true });
    await addDonation({ donor_name: 'Anonymous', amount: 25, year: 2026, donated_at: '2026-03-05', is_anonymous_public: true });
    await addDonation({ donor_name: 'Anonymous Friend', amount: 15, year: 2026, donated_at: '2026-03-06', is_anonymous_public: false });

    const dashMixed = await dispatch(app, { url: '/api/dashboard?year=2026' });
    assert.equal(dashMixed.status, 200);
    assert.equal(dashMixed.json.donor_count, 6);
    assert.deepEqual(
      dashMixed.json.leaderboard.map((e) => ({
        donor_name: e.donor_name,
        total_amount: e.total_amount,
        donation_count: e.donation_count
      })),
      [
        { donor_name: 'Anonymous Friend', total_amount: 140, donation_count: 2 },
        { donor_name: 'Anonymous Friend', total_amount: 100, donation_count: 1 },
        { donor_name: 'Anonymous Friend', total_amount: 75, donation_count: 1 },
        { donor_name: 'Charlie', total_amount: 50, donation_count: 1 },
        { donor_name: 'Anonymous Friend', total_amount: 25, donation_count: 1 },
        { donor_name: 'Anonymous Friend', total_amount: 15, donation_count: 1 }
      ]
    );

    // 3. Perks backer_count checks each donor individually (combined anonymous $140 + $100 does not unlock $200 tier)
    assert.equal(dashMixed.json.perks.items[0].backer_count, 0);

    // 4. Discord pinned embed shows separate Anonymous Friend rows and accurate supporter count in footer
    const embed = buildPinnedEmbed(dashMixed.json, {
      discord_elements_json: JSON.stringify({ leaderboard: true, footer: true })
    });
    const topField = embed.fields.find((f) => f.name === 'Top Supporters');
    assert.ok(topField);
    assert.match(topField.value, /\*\*1\.\*\* Anonymous Friend — \$140\.00/);
    assert.match(topField.value, /\*\*2\.\*\* Anonymous Friend — \$100\.00/);
    assert.match(topField.value, /\*\*3\.\*\* Anonymous Friend — \$75\.00/);
    assert.match(topField.value, /\*\*4\.\*\* Charlie — \$50\.00/);
    assert.match(embed.footer.text, /^6 supporters · 7 gifts logged/);
  } finally {
    db.close();
  }
});
