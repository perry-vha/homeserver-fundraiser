const {
  DEFAULT_MILESTONES,
  getWallosCache,
  saveWallosCache,
  getYearlySnapshot
} = require('./db');
const { isSafeHttpUrl } = require('./notify');

const REQUEST_TIMEOUT_MS = 8000;
const ERROR_BACKOFF_MS = 2 * 60 * 1000; // Cache failed Wallos attempts for 2 minutes
const inFlightSyncs = new Map();

function sanitizeCurrencySymbol(raw, fallback = '$') {
  const cleaned = String(raw ?? '')
    .replace(/[<>"'`&\\]/g, '')
    .trim()
    .slice(0, 5);
  return cleaned || fallback;
}

function sanitizeCurrencyCode(raw, fallback = 'USD') {
  const cleaned = String(raw ?? '')
    .replace(/[^a-zA-Z]/g, '')
    .toUpperCase()
    .slice(0, 5);
  return cleaned || fallback;
}

function sanitizeWallosError(err) {
  const msg = String(err?.message || 'Failed to reach Wallos API');
  // Never expose api_key query parameters in error strings
  return msg.replace(/api_key=[^&\s]+/gi, 'api_key=REDACTED').slice(0, 240);
}

function formatMilestoneBucketLabel(subs, maxLen = 48) {
  const names = subs.map((s) => String(s.name || 'Subscription').trim()).filter(Boolean);
  if (names.length === 0) return 'Services';
  if (names.length === 1) return names[0].slice(0, maxLen);
  if (names.length === 2) {
    const joined = `${names[0]} & ${names[1]}`;
    if (joined.length <= maxLen) return joined;
    return `${names[0].slice(0, maxLen - 9)} + 1 more`;
  }
  const twoPlus = `${names[0]}, ${names[1]} +${names.length - 2}`;
  if (twoPlus.length <= maxLen) return twoPlus;
  const onePlus = `${names[0]} +${names.length - 1} more`;
  if (onePlus.length <= maxLen) return onePlus;
  return `${names[0].slice(0, Math.max(8, maxLen - 10))} +${names.length - 1} more`;
}

/**
 * Generates cumulative thermometer milestones dynamically from active recurring Wallos subscriptions.
 * Falls back to DEFAULT_MILESTONES when no recurring subscriptions are available.
 */
function generateDynamicMilestones(subscriptions = []) {
  const recurring = (Array.isArray(subscriptions) ? subscriptions : [])
    .filter((s) => s && !s.is_lifetime && Number(s.yearly_cost) > 0)
    .sort((a, b) => Number(b.yearly_cost) - Number(a.yearly_cost));

  if (recurring.length === 0) {
    return { milestones: DEFAULT_MILESTONES, source: 'default' };
  }

  if (recurring.length === 1) {
    return {
      milestones: [
        { percent: 50, label: 'Halfway Funded' },
        { percent: 100, label: formatMilestoneBucketLabel([recurring[0]]) }
      ],
      source: 'wallos'
    };
  }

  const totalRecurring = recurring.reduce((sum, s) => sum + Number(s.yearly_cost), 0);
  if (totalRecurring <= 0) {
    return { milestones: DEFAULT_MILESTONES, source: 'default' };
  }

  const maxBuckets = Math.min(4, recurring.length);
  let buckets = [];

  if (recurring.length <= maxBuckets) {
    buckets = recurring.map((s) => [s]);
  } else {
    const thresholds = [0.25, 0.5, 0.75];
    let current = [];
    let cumCost = 0;

    for (let i = 0; i < recurring.length; i += 1) {
      const sub = recurring[i];
      const cost = Number(sub.yearly_cost);
      const remainingAfter = recurring.length - i - 1;
      const bucketsRemaining = maxBuckets - buckets.length - 1;

      if (buckets.length < thresholds.length && current.length > 0) {
        const target = thresholds[buckets.length];
        const ratioBefore = cumCost / totalRecurring;
        const ratioWith = (cumCost + cost) / totalRecurring;
        if (Math.abs(ratioBefore - target) <= Math.abs(ratioWith - target)) {
          buckets.push(current);
          current = [];
        }
      }

      current.push(sub);
      cumCost += cost;

      if (buckets.length < thresholds.length) {
        const target = thresholds[buckets.length];
        const ratioNow = cumCost / totalRecurring;
        const mustReserve = remainingAfter === bucketsRemaining;
        if (ratioNow >= target || mustReserve) {
          buckets.push(current);
          current = [];
        }
      }
    }

    if (current.length > 0) {
      buckets.push(current);
    }
  }

  const milestones = [];
  let running = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    const group = buckets[i];
    const groupCost = group.reduce((sum, s) => sum + Number(s.yearly_cost), 0);
    running += groupCost;
    const isLast = i === buckets.length - 1;
    let percent = isLast ? 100 : Math.min(99, Math.max(1, Math.round((running / totalRecurring) * 100)));

    if (!isLast && milestones.length > 0 && percent <= milestones[milestones.length - 1].percent) {
      const mergedSubs = [...buckets[i - 1], ...group];
      buckets[i - 1] = mergedSubs;
      milestones[milestones.length - 1] = {
        percent: milestones[milestones.length - 1].percent,
        label: formatMilestoneBucketLabel(mergedSubs)
      };
      continue;
    }

    milestones.push({
      percent,
      label: formatMilestoneBucketLabel(group)
    });
  }

  return { milestones, source: 'wallos' };
}

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function isValidWallosUrl(rawUrl) {
  return isSafeHttpUrl(normalizeBaseUrl(rawUrl));
}

function parseNumericCost(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val !== 'string') return 0;
  const cleaned = val.trim().replace(/[^0-9.,-]/g, '');
  if (!cleaned) return 0;

  const lastDot = cleaned.lastIndexOf('.');
  const lastComma = cleaned.lastIndexOf(',');
  let normalized = cleaned;

  if (lastComma > lastDot && lastComma >= cleaned.length - 3) {
    // European decimal comma: "1.234,56" or "25,50"
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (lastComma === -1 && /^-?\d{1,3}(\.\d{3})+$/.test(cleaned)) {
    // European thousands separator without decimals: "1.200" or "12.345.678"
    normalized = cleaned.replace(/\./g, '');
  } else {
    normalized = cleaned.replace(/,/g, '');
  }

  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : 0;
}

function isLifetimeCycle(cycle) {
  const raw = String(cycle ?? '').trim().toLowerCase();
  return raw === '5' || raw === 'lifetime' || raw === 'one-time' || raw === 'onetime' || raw === 'once';
}

function getCycleMultiplierPerYear(cycle, frequency = 1) {
  if (isLifetimeCycle(cycle)) {
    return 0;
  }
  const freq = Math.max(1, Number(frequency) || 1);
  const raw = String(cycle ?? '').trim().toLowerCase();

  if (raw === '1' || raw === 'daily' || raw === 'day' || raw === 'days') {
    return 365 / freq;
  }
  if (raw === '2' || raw === 'weekly' || raw === 'week' || raw === 'weeks') {
    return 52 / freq;
  }
  if (raw === '3' || raw === 'monthly' || raw === 'month' || raw === 'months') {
    return 12 / freq;
  }
  if (raw === '4' || raw === 'yearly' || raw === 'year' || raw === 'years' || raw === 'annually') {
    return 1 / freq;
  }
  return 12 / freq;
}

function annualizeSubscription(sub) {
  if (isLifetimeCycle(sub.cycle)) return 0;
  const price = parseNumericCost(sub.price);
  const multiplier = getCycleMultiplierPerYear(sub.cycle, sub.frequency);
  return Math.round(price * multiplier * 100) / 100;
}

function isSubscriptionActive(sub) {
  const inactive = sub.inactive === 1 || sub.inactive === true || sub.inactive === '1';
  const archived = sub.archived === 1 || sub.archived === true || sub.archived === '1';
  return !inactive && !archived;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

/**
 * Computes how many calendar months of server costs are covered by `totalRaised`,
 * using Wallos monthly_breakdown when available or an even 12-month spread of yearlyTarget.
 */
function computeCoveredThrough(monthlyBreakdown = [], totalRaised = 0, yearlyTarget = 0, year = new Date().getFullYear()) {
  const raised = Number(totalRaised) || 0;
  const target = Number(yearlyTarget) || 0;
  if (target <= 0) return null;

  let monthlyCosts = [];
  if (Array.isArray(monthlyBreakdown) && monthlyBreakdown.length === 12) {
    const sum = monthlyBreakdown.reduce((s, m) => s + (Number(m?.cost) || 0), 0);
    if (sum > 0) {
      monthlyCosts = monthlyBreakdown
        .slice()
        .sort((a, b) => Number(a.month) - Number(b.month))
        .map((m) => Math.max(0, Number(m.cost) || 0));
    }
  }
  if (monthlyCosts.length !== 12) {
    const perMonth = target / 12;
    monthlyCosts = Array.from({ length: 12 }, () => perMonth);
  }

  let remaining = raised;
  let fullMonths = 0;
  let partialFraction = 0;

  for (let i = 0; i < 12; i += 1) {
    const cost = monthlyCosts[i];
    if (cost <= 0) {
      if (remaining > 0 || fullMonths > 0) fullMonths = i + 1;
      continue;
    }
    if (remaining + 0.005 >= cost) {
      remaining = Math.max(0, remaining - cost);
      fullMonths = i + 1;
    } else {
      partialFraction = Math.min(0.99, Math.max(0, remaining / cost));
      break;
    }
  }

  const fullyCovered = raised >= target || fullMonths >= 12;
  const monthName = fullMonths > 0 ? MONTH_NAMES[Math.min(11, fullMonths - 1)] : null;
  const nextMonthName = fullMonths < 12 ? MONTH_NAMES[fullMonths] : null;
  const label = fullyCovered
    ? `Covered all of ${year}`
    : fullMonths > 0
      ? `Covered through ${monthName} ${year}`
      : raised > 0
        ? `${Math.round(partialFraction * 100)}% of ${MONTH_NAMES[0]} covered`
        : `0 months covered yet`;

  return {
    months_covered: fullMonths,
    partial_month_percent: Math.round(partialFraction * 100),
    month_name: monthName,
    next_month_name: nextMonthName,
    fully_covered: fullyCovered,
    label
  };
}

async function fetchJson(url, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`Wallos HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data && typeof data === 'object' && data.success === false) {
      throw new Error(data.title || data.message || 'Wallos API returned success=false');
    }
    return data;
  } catch (err) {
    throw new Error(sanitizeWallosError(err));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWallosCategories(baseUrl, apiKey, fetchImpl) {
  try {
    const url = `${baseUrl}/api/categories/get_categories.php?api_key=${encodeURIComponent(apiKey)}`;
    const data = await fetchJson(url, fetchImpl);
    const list = Array.isArray(data) ? data : data?.categories || [];
    return list
      .filter((c) => c && (c.id !== undefined || c.name))
      .map((c) => ({ id: String(c.id ?? ''), name: String(c.name ?? '') }));
  } catch {
    return [];
  }
}

async function fetchWallosMonthlyCosts(baseUrl, apiKey, year, fetchImpl) {
  const months = Array.from({ length: 12 }, (_, idx) => idx + 1);
  const results = await Promise.all(
    months.map(async (month) => {
      const url = `${baseUrl}/api/subscriptions/get_monthly_cost.php?api_key=${encodeURIComponent(apiKey)}&month=${month}&year=${year}`;
      const data = await fetchJson(url, fetchImpl);
      return {
        month,
        title: data.title || `${year}-${String(month).padStart(2, '0')}`,
        cost: parseNumericCost(data.monthly_cost),
        currency_symbol: sanitizeCurrencySymbol(data.currency_symbol, ''),
        currency_code: sanitizeCurrencyCode(data.currency_code, '')
      };
    })
  );
  return results;
}

async function syncFromWallos({ wallosUrl, apiKey, year, categoryFilter = '', fetchImpl = fetch }) {
  const baseUrl = normalizeBaseUrl(wallosUrl);
  if (!baseUrl || !apiKey) {
    throw new Error('Wallos URL and API Key are required');
  }
  if (!isValidWallosUrl(baseUrl)) {
    throw new Error('Wallos URL must be a valid http:// or https:// address (metadata hosts blocked)');
  }

  const subsUrl = `${baseUrl}/api/subscriptions/get_subscriptions.php?api_key=${encodeURIComponent(apiKey)}&state=0`;
  const [subsData, categories] = await Promise.all([
    fetchJson(subsUrl, fetchImpl),
    fetchWallosCategories(baseUrl, apiKey, fetchImpl)
  ]);

  const categoryMap = new Map(categories.map((c) => [String(c.id), c.name]));
  const rawSubs = Array.isArray(subsData) ? subsData : subsData?.subscriptions || [];

  const activeSubs = rawSubs.filter(isSubscriptionActive).map((sub) => {
    const categoryId = sub.category_id !== undefined && sub.category_id !== null ? String(sub.category_id) : '';
    const categoryName = sub.category_name || categoryMap.get(categoryId) || (categoryId ? `Category ${categoryId}` : 'General');
    const isLifetime = isLifetimeCycle(sub.cycle);
    const yearlyEstimate = annualizeSubscription(sub);
    return {
      id: sub.id,
      name: String(sub.name || 'Subscription').slice(0, 120),
      price: parseNumericCost(sub.price),
      cycle: sub.cycle,
      frequency: Number(sub.frequency) || 1,
      is_lifetime: isLifetime,
      yearly_cost: yearlyEstimate,
      category_id: categoryId,
      category_name: String(categoryName).slice(0, 80),
      next_payment: sub.next_payment || null
    };
  });

  const normalizedFilter = String(categoryFilter || '').trim().toLowerCase();
  const filteredSubs = normalizedFilter
    ? activeSubs.filter(
        (s) =>
          s.category_name.toLowerCase() === normalizedFilter ||
          s.category_id.toLowerCase() === normalizedFilter
      )
    : activeSubs;

  filteredSubs.sort(
    (a, b) =>
      b.yearly_cost - a.yearly_cost ||
      Number(a.is_lifetime) - Number(b.is_lifetime) ||
      b.price - a.price
  );

  let monthlyBreakdown = [];
  let yearlyTarget = 0;
  let currencySymbol = '$';
  let currencyCode = 'USD';
  let isEstimated = false;

  if (!normalizedFilter) {
    try {
      monthlyBreakdown = await fetchWallosMonthlyCosts(baseUrl, apiKey, year, fetchImpl);
      yearlyTarget = Math.round(monthlyBreakdown.reduce((sum, m) => sum + m.cost, 0) * 100) / 100;
      const firstWithCurrency = monthlyBreakdown.find((m) => m.currency_symbol || m.currency_code);
      if (firstWithCurrency) {
        currencySymbol = sanitizeCurrencySymbol(firstWithCurrency.currency_symbol, currencySymbol);
        currencyCode = sanitizeCurrencyCode(firstWithCurrency.currency_code, currencyCode);
      }
    } catch {
      // Fall back to annualized subscription sum and explicitly mark as estimated
      yearlyTarget = Math.round(filteredSubs.reduce((sum, s) => sum + s.yearly_cost, 0) * 100) / 100;
      isEstimated = true;
    }
  } else {
    yearlyTarget = Math.round(filteredSubs.reduce((sum, s) => sum + s.yearly_cost, 0) * 100) / 100;
    isEstimated = true;
    try {
      const sample = await fetchJson(
        `${baseUrl}/api/subscriptions/get_monthly_cost.php?api_key=${encodeURIComponent(apiKey)}&month=1&year=${year}`,
        fetchImpl
      );
      currencySymbol = sanitizeCurrencySymbol(sample.currency_symbol, currencySymbol);
      currencyCode = sanitizeCurrencyCode(sample.currency_code, currencyCode);
    } catch {
      // Ignore currency probe error
    }
  }

  const nowIso = new Date().toISOString();
  return {
    yearly_target: yearlyTarget,
    currency_symbol: sanitizeCurrencySymbol(currencySymbol),
    currency_code: sanitizeCurrencyCode(currencyCode),
    subscriptions: filteredSubs,
    monthly_breakdown: monthlyBreakdown,
    categories,
    source: 'wallos',
    synced_at: nowIso,
    last_attempt_at: nowIso,
    is_estimated: isEstimated,
    error_message: ''
  };
}

function buildCacheKey(year, categoryFilter, wallosUrl) {
  return `v2::${year}::${String(categoryFilter || '').trim().toLowerCase()}::${normalizeBaseUrl(wallosUrl)}`;
}

async function resolveTargetForYear(
  db,
  settings,
  year,
  { forceRefresh = false, cacheOnly = false, fetchImpl = fetch } = {}
) {
  const snapshot = getYearlySnapshot(db, year);
  const overrideRaw = String(settings.target_override || '').trim();
  const globalOverrideVal = overrideRaw ? Number.parseFloat(overrideRaw) : NaN;
  const hasGlobalOverride = Number.isFinite(globalOverrideVal) && globalOverrideVal > 0;
  const hasPerYearOverride = snapshot && Number.isFinite(Number(snapshot.target_override)) && Number(snapshot.target_override) > 0;

  const wallosUrl = normalizeBaseUrl(settings.wallos_url);
  const apiKey = String(settings.wallos_api_key || '').trim();
  const categoryFilter = String(settings.wallos_category_filter || '').trim();
  const cacheMinutes = Math.max(1, Number(process.env.WALLOS_CACHE_MINUTES || 15));

  // If year has a frozen snapshot and caller didn't forceRefresh, honor frozen target immediately
  if (snapshot && !forceRefresh && snapshot.source === 'frozen') {
    const cacheKey = wallosUrl ? buildCacheKey(year, categoryFilter, wallosUrl) : '';
    const cached = cacheKey ? getWallosCache(db, cacheKey) : null;
    return {
      yearly_target: hasPerYearOverride
        ? Math.round(Number(snapshot.target_override) * 100) / 100
        : Math.round(Number(snapshot.yearly_target) * 100) / 100,
      currency_symbol: sanitizeCurrencySymbol(snapshot.currency_symbol || settings.currency_symbol),
      currency_code: sanitizeCurrencyCode(snapshot.currency_code || settings.currency_code),
      subscriptions: cached?.subscriptions || [],
      monthly_breakdown: cached?.monthly_breakdown || [],
      categories: cached?.categories || [],
      source: hasPerYearOverride ? 'override' : 'frozen',
      synced_at: snapshot.frozen_at || cached?.synced_at || null,
      last_attempt_at: cached?.last_attempt_at || snapshot.frozen_at || null,
      is_estimated: false,
      is_frozen: true,
      error_message: ''
    };
  }

  if (!wallosUrl || !apiKey) {
    const targetVal = hasPerYearOverride
      ? Math.round(Number(snapshot.target_override) * 100) / 100
      : hasGlobalOverride
        ? Math.round(globalOverrideVal * 100) / 100
        : 0;
    return {
      yearly_target: targetVal,
      currency_symbol: sanitizeCurrencySymbol(settings.currency_symbol),
      currency_code: sanitizeCurrencyCode(settings.currency_code),
      subscriptions: [],
      monthly_breakdown: [],
      categories: [],
      source: targetVal > 0 ? 'override' : 'unconfigured',
      synced_at: null,
      last_attempt_at: null,
      is_estimated: false,
      is_frozen: false,
      error_message: ''
    };
  }

  const cacheKey = buildCacheKey(year, categoryFilter, wallosUrl);
  const cached = getWallosCache(db, cacheKey);
  const nowMs = Date.now();
  const syncedAgeMs = cached?.synced_at ? nowMs - Date.parse(cached.synced_at) : Infinity;
  const attemptAgeMs = cached?.last_attempt_at ? nowMs - Date.parse(cached.last_attempt_at) : syncedAgeMs;
  const isFreshSuccess = cached && !cached.error_message && syncedAgeMs < cacheMinutes * 60 * 1000;
  const isInErrorBackoff = cached && Boolean(cached.error_message) && attemptAgeMs < ERROR_BACKOFF_MS;

  let wallosData = cached;
  if (cacheOnly) {
    if (!wallosData) {
      wallosData = {
        yearly_target: 0,
        currency_symbol: sanitizeCurrencySymbol(settings.currency_symbol),
        currency_code: sanitizeCurrencyCode(settings.currency_code),
        subscriptions: [],
        monthly_breakdown: [],
        categories: [],
        source: 'unconfigured',
        synced_at: null,
        last_attempt_at: null,
        is_estimated: false,
        error_message: ''
      };
    }
  } else if (forceRefresh || (!isFreshSuccess && !isInErrorBackoff)) {
    const dedupeKey = `${cacheKey}::${fetchImpl === fetch ? 'default' : 'custom'}`;
    let syncPromise = !forceRefresh ? inFlightSyncs.get(dedupeKey) : null;
    if (!syncPromise) {
      syncPromise = syncFromWallos({ wallosUrl, apiKey, year, categoryFilter, fetchImpl }).finally(() => {
        if (inFlightSyncs.get(dedupeKey) === syncPromise) {
          inFlightSyncs.delete(dedupeKey);
        }
      });
      if (!forceRefresh) {
        inFlightSyncs.set(dedupeKey, syncPromise);
      }
    }

    try {
      const fresh = await syncPromise;
      saveWallosCache(db, { cache_key: cacheKey, ...fresh });
      wallosData = fresh;
    } catch (err) {
      const message = sanitizeWallosError(err);
      const attemptIso = new Date().toISOString();
      if (cached) {
        wallosData = { ...cached, error_message: message, last_attempt_at: attemptIso };
        saveWallosCache(db, { cache_key: cacheKey, ...wallosData });
      } else {
        wallosData = {
          yearly_target: 0,
          currency_symbol: sanitizeCurrencySymbol(settings.currency_symbol),
          currency_code: sanitizeCurrencyCode(settings.currency_code),
          subscriptions: [],
          monthly_breakdown: [],
          categories: [],
          source: 'error',
          synced_at: null,
          last_attempt_at: attemptIso,
          is_estimated: false,
          error_message: message
        };
        saveWallosCache(db, { cache_key: cacheKey, ...wallosData, synced_at: '' });
      }
    }
  }

  const sanitizedData = {
    ...wallosData,
    currency_symbol: sanitizeCurrencySymbol(wallosData?.currency_symbol || settings.currency_symbol),
    currency_code: sanitizeCurrencyCode(wallosData?.currency_code || settings.currency_code),
    is_estimated: Boolean(wallosData?.is_estimated),
    is_frozen: false
  };

  if (hasPerYearOverride) {
    return {
      ...sanitizedData,
      yearly_target: Math.round(Number(snapshot.target_override) * 100) / 100,
      source: 'override'
    };
  }

  if (hasGlobalOverride) {
    return {
      ...sanitizedData,
      yearly_target: Math.round(globalOverrideVal * 100) / 100,
      source: 'override'
    };
  }

  return sanitizedData;
}

module.exports = {
  sanitizeCurrencySymbol,
  sanitizeCurrencyCode,
  normalizeBaseUrl,
  isValidWallosUrl,
  parseNumericCost,
  isLifetimeCycle,
  getCycleMultiplierPerYear,
  annualizeSubscription,
  generateDynamicMilestones,
  computeCoveredThrough,
  syncFromWallos,
  resolveTargetForYear
};
