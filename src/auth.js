const crypto = require('node:crypto');

const COOKIE_NAME = 'hs_admin_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,32}$/;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function timingSafeMatch(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function validateUsername(raw) {
  const clean = String(raw || '').trim();
  if (!USERNAME_REGEX.test(clean)) {
    return {
      ok: false,
      value: clean,
      error: 'Username must be 3–32 characters (letters, numbers, ., _, -)'
    };
  }
  return { ok: true, value: clean };
}

function validatePassword(raw) {
  const pw = String(raw || '');
  if (pw.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`
    };
  }
  if (pw.length > MAX_PASSWORD_LENGTH) {
    return {
      ok: false,
      error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer`
    };
  }
  return { ok: true, value: pw };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(storedHash, candidatePassword) {
  const stored = String(storedHash || '');
  const candidate = String(candidatePassword || '');
  if (!stored || !candidate) return false;

  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    try {
      const derived = crypto.scryptSync(candidate, salt, 64, { N: 16384, r: 8, p: 1 });
      const expected = Buffer.from(expectedHex, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Legacy PIN migration check (for existing databases upgrading to Admin Accounts).
 * Deliberately refuses the insecure default "1234" env fallback.
 */
function hasLegacyPinConfigured(settings) {
  if (settings?.admin_pin_hash) return true;
  const envPin = String(process.env.ADMIN_PIN || '').trim();
  return Boolean(envPin && envPin !== '1234');
}

function verifyLegacyPin(settings, candidatePin) {
  const candidate = String(candidatePin || '');
  if (!candidate) return false;
  if (settings?.admin_pin_hash) {
    if (String(settings.admin_pin_hash).startsWith('scrypt$')) {
      return verifyPassword(settings.admin_pin_hash, candidate);
    }
    const candidateHash = crypto.createHash('sha256').update(candidate).digest('hex');
    return timingSafeMatch(candidateHash, settings.admin_pin_hash);
  }
  const envPin = String(process.env.ADMIN_PIN || '').trim();
  if (envPin && envPin !== '1234') {
    return timingSafeMatch(candidate, envPin);
  }
  return false;
}

function getEffectiveSessionSecret(settings) {
  const envSecret = String(process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) return envSecret;
  return String(settings?.session_secret || '');
}

function signSessionToken(secret, { username = 'admin', userId = 0, sessionVersion = 1, ttlMs = SESSION_TTL_MS } = {}) {
  const payload = JSON.stringify({
    sub: String(username || 'admin'),
    uid: Number(userId) || 0,
    role: 'admin',
    ver: Number(sessionVersion) || 1,
    exp: Date.now() + ttlMs
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token, secret, expectedVersion = 1) {
  if (!token || typeof token !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!timingSafeMatch(sig, expectedSig)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (payload.role !== 'admin') return null;
    if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
    // Reject legacy pre-v2 cookies that lack an explicit numeric session version or subject
    if (typeof payload.ver !== 'number' || typeof payload.sub !== 'string' || !payload.sub) return null;
    if (payload.ver !== (Number(expectedVersion) || 1)) return null;
    return {
      username: payload.sub,
      userId: Number(payload.uid) || 0,
      role: 'admin',
      version: payload.ver,
      exp: payload.exp
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      // Ignore malformed percent-encoding (e.g., sibling subdomain cookies)
      cookies[key] = val;
    }
  }
  return cookies;
}

function generateSetupToken() {
  const envToken = String(process.env.SETUP_TOKEN || '').trim();
  if (envToken.length >= 12) return envToken;
  return crypto.randomBytes(24).toString('hex');
}

function parseTrustProxySetting(raw = process.env.TRUST_PROXY) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return false;
  }
  const s = String(raw).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
  if (s === 'true' || s === 'on' || s === 'yes') return true;
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  return String(raw).trim();
}

function getClientIp(req, { trustCloudflare = false, trustProxy = false } = {}) {
  if (trustCloudflare && trustProxy) {
    const cfIp = String(req.headers?.['cf-connecting-ip'] || '').trim();
    if (cfIp && /^[0-9a-fA-F:.]{3,45}$/.test(cfIp)) {
      return cfIp;
    }
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function isSecureRequest(req, { trustProxy = false } = {}) {
  if (req.secure) return true;
  if (!trustProxy) return false;
  const protoHeader = String(req.headers?.['x-forwarded-proto'] || '');
  const firstProto = protoHeader.split(',')[0].trim().toLowerCase();
  return firstProto === 'https';
}

function checkForwardAuth(req, { trustProxy = false } = {}) {
  if (String(process.env.TRUST_FORWARD_AUTH || '').trim() !== '1') return null;
  if (!trustProxy) return null;
  const headerName = String(process.env.FORWARD_AUTH_HEADER || 'remote-user').trim().toLowerCase();
  const userVal = String(req.headers?.[headerName] || '').trim();
  if (!userVal) return null;
  const allowedRaw = String(process.env.FORWARD_AUTH_ALLOWED_USERS || '').trim();
  if (!allowedRaw) return null;
  const allowed = new Set(
    allowedRaw
      .split(',')
      .map((u) => u.trim().toLowerCase())
      .filter(Boolean)
  );
  if (!allowed.has(userVal.toLowerCase())) return null;
  return {
    username: userVal,
    userId: 0,
    role: 'admin',
    via: 'forward_auth'
  };
}

function createRateLimiter({ maxAttempts = DEFAULT_MAX_ATTEMPTS, windowMs = DEFAULT_WINDOW_MS, maxBuckets = 5000 } = {}) {
  const buckets = new Map();
  let lastPrune = Date.now();

  function prune(now) {
    if (now - lastPrune < Math.min(windowMs, 60000) && buckets.size < maxBuckets) return;
    lastPrune = now;
    for (const [key, entry] of buckets.entries()) {
      if (now - entry.windowStart > windowMs) {
        buckets.delete(key);
      }
    }
    if (buckets.size > maxBuckets) {
      const overflow = buckets.size - maxBuckets;
      let removed = 0;
      for (const key of buckets.keys()) {
        buckets.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  return function checkLimit(key) {
    const now = Date.now();
    prune(now);
    const id = String(key || 'unknown');
    const entry = buckets.get(id);
    if (!entry || now - entry.windowStart > windowMs) {
      buckets.set(id, { count: 1, windowStart: now });
      return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, maxAttempts - 1) };
    }
    entry.count += 1;
    if (entry.count > maxAttempts) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec, remaining: 0 };
    }
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, maxAttempts - entry.count) };
  };
}

/**
 * Login guard combining per-IP window limits with a global failure backoff counter
 * so rotating IPs (e.g. IPv6 /64) cannot brute-force the admin account.
 */
function createLoginGuard({ maxPerIp = 10, windowMs = DEFAULT_WINDOW_MS } = {}) {
  const perIp = createRateLimiter({ maxAttempts: maxPerIp, windowMs });
  let consecutiveFailures = 0;
  let globalBlockedUntil = 0;

  return {
    check(ip) {
      const now = Date.now();
      if (now < globalBlockedUntil) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((globalBlockedUntil - now) / 1000)),
          reason: 'global_backoff'
        };
      }
      const ipRes = perIp(ip);
      if (!ipRes.allowed) {
        return { ...ipRes, reason: 'ip_limit' };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    recordFailure() {
      consecutiveFailures += 1;
      // After 5 consecutive global failures, apply exponential backoff: 2s, 4s, 8s, ... capped at 15 min
      if (consecutiveFailures >= 5) {
        const expSec = Math.min(900, Math.pow(2, consecutiveFailures - 4));
        globalBlockedUntil = Date.now() + expSec * 1000;
      }
      return {
        consecutiveFailures,
        shouldAlert: consecutiveFailures === 5 || (consecutiveFailures > 5 && consecutiveFailures % 10 === 0)
      };
    },
    recordSuccess() {
      consecutiveFailures = 0;
      globalBlockedUntil = 0;
    },
    getStats() {
      return { consecutiveFailures, globalBlockedUntil };
    }
  };
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_MS,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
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
};
