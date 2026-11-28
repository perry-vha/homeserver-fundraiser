const QRCode = require('qrcode');

const DEFAULT_PRESET_AMOUNTS = [10, 25, 50, 100];

function cleanHandle(raw) {
  return String(raw || '').trim();
}

function normalizeUrl(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  return `https://${val}`;
}

function parsePresetAmounts(rawJson) {
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return DEFAULT_PRESET_AMOUNTS;
    const cleaned = parsed
      .map((n) => Math.round(Number(n) * 100) / 100)
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 100000);
    return cleaned.length > 0 ? cleaned.slice(0, 8) : DEFAULT_PRESET_AMOUNTS;
  } catch {
    return DEFAULT_PRESET_AMOUNTS;
  }
}

function getConfiguredPaymentMethods(settings = {}) {
  if (settings.payments_enabled === '0') return [];
  const methods = [];

  const venmo = cleanHandle(settings.venmo_handle).replace(/^@+/, '');
  if (venmo) {
    methods.push({
      id: 'venmo',
      label: 'Venmo',
      handle: `@${venmo}`,
      raw_handle: venmo,
      supports_link: true,
      supports_amount: true,
      supports_note: true,
      hint: 'Opens Venmo with amount & note pre-filled (or scan QR from your phone).'
    });
  }

  const paypal = cleanHandle(settings.paypal_handle)
    .replace(/^https?:\/\/(www\.)?paypal\.me\//i, '')
    .replace(/^@+/, '')
    .replace(/\/.*$/, '');
  if (paypal) {
    methods.push({
      id: 'paypal',
      label: 'PayPal',
      handle: `paypal.me/${paypal}`,
      raw_handle: paypal,
      supports_link: true,
      supports_amount: true,
      supports_note: false,
      hint: 'Opens PayPal.Me with the amount pre-filled. Choose "Friends & Family" to avoid fees.'
    });
  }

  const cashapp = cleanHandle(settings.cashapp_handle)
    .replace(/^https?:\/\/(www\.)?cash\.app\//i, '')
    .replace(/^\$+/, '')
    .replace(/\/.*$/, '');
  if (cashapp) {
    methods.push({
      id: 'cashapp',
      label: 'Cash App',
      handle: `$${cashapp}`,
      raw_handle: cashapp,
      supports_link: true,
      supports_amount: true,
      supports_note: false,
      hint: 'Opens Cash App with the amount pre-filled (or scan QR).'
    });
  }

  const zelle = cleanHandle(settings.zelle_handle);
  if (zelle) {
    methods.push({
      id: 'zelle',
      label: 'Zelle',
      handle: zelle,
      raw_handle: zelle,
      supports_link: false,
      supports_amount: false,
      supports_note: false,
      hint: 'Open your banking app, send via Zelle to the handle below, then log it here.'
    });
  }

  const appleCash = cleanHandle(settings.apple_cash_handle);
  if (appleCash) {
    methods.push({
      id: 'apple_cash',
      label: 'Apple Cash',
      handle: appleCash,
      raw_handle: appleCash,
      supports_link: false,
      supports_amount: false,
      supports_note: false,
      hint: 'Send via Apple Cash in Messages to the contact below, then log it here.'
    });
  }

  const customUrl = normalizeUrl(settings.custom_payment_url);
  if (customUrl && /^https?:\/\//i.test(customUrl)) {
    methods.push({
      id: 'custom',
      label: cleanHandle(settings.custom_payment_label) || 'Direct Link',
      handle: customUrl,
      raw_handle: customUrl,
      supports_link: true,
      supports_amount: false,
      supports_note: false,
      hint: 'Opens the configured payment page in a new tab.'
    });
  }

  return methods;
}

function buildPaymentUrls(methodObj, { amount = 0, currencyCode = 'USD', note = '' } = {}) {
  const numAmount = Number(amount);
  const hasAmount = Number.isFinite(numAmount) && numAmount > 0;
  const amtStr = hasAmount ? numAmount.toFixed(2) : '';
  const cleanNote = String(note || '').trim().slice(0, 140);
  const currency = String(currencyCode || 'USD').trim().toUpperCase();

  switch (methodObj.id) {
    case 'venmo': {
      const webParams = new URLSearchParams({ txn: 'pay' });
      const appParams = new URLSearchParams({
        txn: 'pay',
        recipients: methodObj.raw_handle
      });
      if (hasAmount) {
        webParams.set('amount', amtStr);
        appParams.set('amount', amtStr);
      }
      if (cleanNote) {
        webParams.set('note', cleanNote);
        appParams.set('note', cleanNote);
      }
      const webUrl = `https://venmo.com/${encodeURIComponent(methodObj.raw_handle)}?${webParams.toString()}`;
      const mobileUrl = `venmo://paycharge?${appParams.toString()}`;
      return { url: webUrl, mobileUrl, qrValue: webUrl };
    }
    case 'paypal': {
      const pathPart = hasAmount ? `/${amtStr}${encodeURIComponent(currency)}` : '';
      const webUrl = `https://paypal.me/${encodeURIComponent(methodObj.raw_handle)}${pathPart}`;
      return { url: webUrl, mobileUrl: webUrl, qrValue: webUrl };
    }
    case 'cashapp': {
      const pathPart = hasAmount ? `/${amtStr}` : '';
      const webUrl = `https://cash.app/$${encodeURIComponent(methodObj.raw_handle)}${pathPart}`;
      return { url: webUrl, mobileUrl: webUrl, qrValue: webUrl };
    }
    case 'custom': {
      return {
        url: methodObj.raw_handle,
        mobileUrl: methodObj.raw_handle,
        qrValue: methodObj.raw_handle
      };
    }
    case 'zelle':
    case 'apple_cash':
    default: {
      return {
        url: '',
        mobileUrl: '',
        qrValue: methodObj.raw_handle
      };
    }
  }
}

async function generateQrSvg(text) {
  if (!text) return '';
  return QRCode.toString(String(text), {
    type: 'svg',
    margin: 1,
    width: 196,
    color: {
      dark: '#0f172a',
      light: '#ffffff'
    }
  });
}

async function generateQrPngBuffer(text) {
  if (!text) return null;
  return QRCode.toBuffer(String(text), {
    type: 'png',
    margin: 2,
    width: 280,
    color: {
      dark: '#0f172a',
      light: '#ffffff'
    }
  });
}

module.exports = {
  DEFAULT_PRESET_AMOUNTS,
  parsePresetAmounts,
  getConfiguredPaymentMethods,
  buildPaymentUrls,
  generateQrSvg,
  generateQrPngBuffer
};
