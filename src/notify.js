const NOTIFY_TIMEOUT_MS = 8000;

function isBlockedMetadataHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:')
  ) {
    return true;
  }
  return false;
}

function isSafeHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (isBlockedMetadataHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, options, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function sendNtfyNotification(settings, { title, message, priority = 3, tags = [] }, { fetchImpl = fetch } = {}) {
  const rawUrl = String(settings?.ntfy_url || '').trim();
  if (!rawUrl || !isSafeHttpUrl(rawUrl)) return { skipped: true };

  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: String(title || 'Homeserver Fundraiser').replace(/[\r\n]/g, ' ').slice(0, 120),
    Priority: String(priority)
  };
  if (Array.isArray(tags) && tags.length > 0) {
    headers.Tags = tags.join(',');
  }
  const token = String(settings?.ntfy_token || '').trim();
  if (token) {
    headers.Authorization = token.startsWith('Bearer ') || token.startsWith('Basic ') ? token : `Bearer ${token}`;
  }

  const res = await fetchWithTimeout(
    rawUrl,
    {
      method: 'POST',
      headers,
      body: String(message || '')
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(`ntfy returned HTTP ${res.status}`);
  }
  return { sent: true };
}

async function sendGotifyNotification(settings, { title, message, priority = 5 }, { fetchImpl = fetch } = {}) {
  const rawUrl = String(settings?.gotify_url || '').trim().replace(/\/+$/, '');
  const token = String(settings?.gotify_token || '').trim();
  if (!rawUrl || !token || !isSafeHttpUrl(rawUrl)) return { skipped: true };

  const endpoint = rawUrl.endsWith('/message') ? rawUrl : `${rawUrl}/message`;
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Gotify-Key': token
      },
      body: JSON.stringify({
        title: String(title || 'Homeserver Fundraiser').slice(0, 120),
        message: String(message || '').slice(0, 2000),
        priority: Number(priority) || 5
      })
    },
    fetchImpl
  );
  if (!res.ok) {
    throw new Error(`Gotify returned HTTP ${res.status}`);
  }
  return { sent: true };
}

async function sendAdminAlert(settings, { title, message, priority = 4, tags = ['shield'], discordAdminFn = null }, { fetchImpl = fetch } = {}) {
  const tasks = [];
  if (typeof discordAdminFn === 'function') {
    tasks.push(discordAdminFn());
  }
  if (settings?.ntfy_url) {
    tasks.push(sendNtfyNotification(settings, { title, message, priority, tags }, { fetchImpl }));
  }
  if (settings?.gotify_url && settings?.gotify_token) {
    tasks.push(sendGotifyNotification(settings, { title, message, priority }, { fetchImpl }));
  }
  if (tasks.length === 0) return { skipped: true };
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error('[notify]', r.reason?.message || r.reason);
    }
  }
  return { sent: true };
}

module.exports = {
  isBlockedMetadataHost,
  isSafeHttpUrl,
  sendNtfyNotification,
  sendGotifyNotification,
  sendAdminAlert
};
