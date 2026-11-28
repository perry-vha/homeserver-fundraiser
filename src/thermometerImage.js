const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { initWasm, Resvg } = require('@resvg/resvg-wasm');
const { DEFAULT_DISCORD_IMAGE_CONFIG, safeJsonParse } = require('./db');

const VALID_IMAGE_LAYOUTS = new Set(['standard', 'horizontal', 'compact']);
const VALID_IMAGE_THEMES = new Set(['light', 'dark']);
const VALID_THERMO_ACCENTS = new Set(['terracotta', 'forest', 'brass', 'ocean']);
const IMAGE_TOGGLE_KEYS = [
  'show_scale',
  'show_metrics',
  'show_milestones',
  'show_top_supporters',
  'show_stretch_goal',
  'show_footer'
];

let wasmInitPromise = null;
let cachedFontBuffers = null;
const pngCache = new Map();
const MAX_CACHE_ENTRIES = 32;

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(str, maxLen) {
  const s = String(str ?? '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatMoney(amount, symbol = '$') {
  const num = Number(amount) || 0;
  return `${symbol}${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function resolveDiscordImageConfig(settingsOrConfig = {}) {
  const result = { ...DEFAULT_DISCORD_IMAGE_CONFIG };
  let parsed = null;

  if (settingsOrConfig && typeof settingsOrConfig === 'object' && !Array.isArray(settingsOrConfig)) {
    if (Object.prototype.hasOwnProperty.call(settingsOrConfig, 'discord_image_config_json')) {
      const raw = settingsOrConfig.discord_image_config_json;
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
    if (VALID_IMAGE_LAYOUTS.has(layout)) result.layout = layout;

    const theme = String(parsed.theme || '').trim().toLowerCase();
    if (VALID_IMAGE_THEMES.has(theme)) result.theme = theme;

    const accent = String(parsed.accent || '').trim().toLowerCase();
    if (VALID_THERMO_ACCENTS.has(accent)) result.accent = accent;

    for (const key of IMAGE_TOGGLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) {
        result[key] = Boolean(parsed[key]);
      }
    }
  }

  return result;
}

function getThermometerImageDimensions(configOrSettings = {}) {
  const cfg = resolveDiscordImageConfig(configOrSettings);
  if (cfg.layout === 'horizontal') return { width: 1200, height: 340 };
  if (cfg.layout === 'compact') return { width: 900, height: 240 };
  return { width: 1200, height: 630 };
}

function getPalette(theme, accent, funded) {
  const isDark = theme === 'dark';
  const base = isDark
    ? {
        paper: '#161412',
        surface: '#1f1c19',
        surfaceTint: '#282420',
        ink: '#f2ece2',
        inkSecondary: '#afa69a',
        inkTertiary: '#8c8377',
        rule: '#302a24',
        ruleStrong: '#473f36',
        tubeBg: '#141210',
        tubeBorder: '#4a4239',
        stretchBg: '#2b2419',
        glareOpacity: 0.16,
        tickLineColor: '#ffffff',
        tickLineOpacity: 0.22
      }
    : {
        paper: '#f7f3ec',
        surface: '#fffdf9',
        surfaceTint: '#efe9de',
        ink: '#1c1917',
        inkSecondary: '#5c544b',
        inkTertiary: '#786e63',
        rule: '#ddd4c5',
        ruleStrong: '#c7bba7',
        tubeBg: '#ebe4d7',
        tubeBorder: '#b8ab96',
        stretchBg: '#f3ebd8',
        glareOpacity: 0.34,
        tickLineColor: '#1c1917',
        tickLineOpacity: 0.2
      };

  const effectiveAccent = accent === 'terracotta' && funded ? 'forest' : accent;

  const accentMap = isDark
    ? {
        terracotta: {
          primary: '#d96b43',
          deep: '#b84a27',
          pillFill: '#332018',
          pillText: '#eb8b67'
        },
        forest: {
          primary: '#499b79',
          deep: '#2f7256',
          pillFill: '#182b23',
          pillText: '#6dc49f'
        },
        brass: {
          primary: '#d4a13e',
          deep: '#a6761b',
          pillFill: '#2d2414',
          pillText: '#e6b85c'
        },
        ocean: {
          primary: '#5a9bd0',
          deep: '#366f9e',
          pillFill: '#182532',
          pillText: '#82b9e6'
        }
      }
    : {
        terracotta: {
          primary: '#b84a27',
          deep: '#8f3518',
          pillFill: '#f3e3dc',
          pillText: '#b84a27'
        },
        forest: {
          primary: '#1e4d3b',
          deep: '#173d2e',
          pillFill: '#e3eee9',
          pillText: '#1e4d3b'
        },
        brass: {
          primary: '#9a6b16',
          deep: '#754f0d',
          pillFill: '#f4ecd8',
          pillText: '#8a5d0e'
        },
        ocean: {
          primary: '#245982',
          deep: '#193f5d',
          pillFill: '#e2edf5',
          pillText: '#245982'
        }
      };

  const chosen = accentMap[effectiveAccent] || accentMap.terracotta;
  const forestColor = isDark ? '#499b79' : '#1e4d3b';
  const brassColor = isDark ? '#d4a13e' : '#9a6b16';

  return {
    ...base,
    forest: forestColor,
    brass: brassColor,
    mercuryStart: chosen.primary,
    mercuryEnd: chosen.deep,
    pillFill: chosen.pillFill,
    pillStroke: chosen.primary,
    pillText: chosen.pillText
  };
}

async function ensureResvgInitialized() {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const wasmPath = require.resolve('@resvg/resvg-wasm/index_bg.wasm');
      const wasmBytes = fs.readFileSync(wasmPath);
      await initWasm(wasmBytes);
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  await wasmInitPromise;
}

function getFontBuffers() {
  if (!cachedFontBuffers) {
    // Prefer single canonical font directory in public/fonts, falling back to src/assets/fonts
    const primaryDir = path.resolve(__dirname, '..', 'public', 'fonts');
    const fallbackDir = path.resolve(__dirname, 'assets', 'fonts');
    const fontsDir = fs.existsSync(primaryDir) ? primaryDir : fallbackDir;
    const files = [
      'Newsreader-Regular.ttf',
      'Newsreader-SemiBold.ttf',
      'DMSans-Regular.ttf',
      'DMSans-Bold.ttf'
    ];
    const buffers = [];
    for (const file of files) {
      const fullPath = path.join(fontsDir, file);
      if (fs.existsSync(fullPath)) {
        buffers.push(new Uint8Array(fs.readFileSync(fullPath)));
      }
    }
    cachedFontBuffers = buffers;
  }
  return cachedFontBuffers;
}

function buildStandardThermometerSvg(data, cfg, pal) {
  const width = 1200;
  const height = 630;
  const sym = data.currency_symbol || '$';
  const title = truncateText(data.app_title || 'Homeserver Fundraiser', 36);
  const year = data.selected_year || new Date().getFullYear();
  const totalRaised = Number(data.total_raised) || 0;
  const yearlyTarget = Number(data.yearly_target) || 0;
  const remaining = Number(data.remaining) || 0;
  const percent = Number(data.percent) || 0;
  const thermoPct = Math.min(100, Math.max(0, Number(data.thermometer_percent ?? percent) || 0));
  const funded = yearlyTarget > 0 && totalRaised >= yearlyTarget;
  const donorCount = Number(data.donor_count) || 0;
  const donationCount = Number(data.donation_count) || 0;

  const tubeX = 148;
  const tubeY = 78;
  const tubeW = 64;
  const tubeH = 382;
  const bulbCx = tubeX + tubeW / 2;
  const bulbCy = tubeY + tubeH + 44;
  const mercuryH = Math.round((tubeH * thermoPct) / 100);
  const mercuryY = tubeY + tubeH - mercuryH;

  const raisedFormatted = formatMoney(totalRaised, sym);
  const heroFontSize = raisedFormatted.length > 13 ? 44 : raisedFormatted.length > 10 ? 54 : 66;
  const pctLabel = `${percent.toFixed(1)}%`;
  const pillW = Math.max(134, Math.min(196, pctLabel.length * 16 + 44));
  const pillX = 1134 - pillW;

  const majorPcts = [100, 75, 50, 25, 0];
  const minorPcts = [87.5, 62.5, 37.5, 12.5];
  const scaleTicks = cfg.show_scale
    ? [
        ...majorPcts.map((pct) => {
          const y = tubeY + tubeH - Math.round((tubeH * pct) / 100);
          return `
            <text x="${tubeX - 22}" y="${y + 5}" text-anchor="end" font-family="DM Sans" font-size="15" font-weight="700" fill="${pal.inkTertiary}">${pct}%</text>
            <line x1="${tubeX - 15}" y1="${y}" x2="${tubeX - 4}" y2="${y}" stroke="${pal.ruleStrong}" stroke-width="1.5" />
          `;
        }),
        ...minorPcts.map((pct) => {
          const y = tubeY + tubeH - Math.round((tubeH * pct) / 100);
          return `<line x1="${tubeX - 10}" y1="${y}" x2="${tubeX - 4}" y2="${y}" stroke="${pal.rule}" stroke-width="1.2" />`;
        })
      ].join('')
    : '';

  const canShowMilestones =
    cfg.show_milestones &&
    data.show_milestones !== false &&
    Array.isArray(data.milestones) &&
    data.milestones.length > 0;
  const milestones = canShowMilestones ? data.milestones.slice(0, 4) : [];

  const milestoneTickLines = milestones
    .filter((m) => m.percent > 0 && m.percent < 100)
    .map((m) => {
      const y = tubeY + tubeH - Math.round((tubeH * m.percent) / 100);
      return `<line x1="${tubeX + 5}" y1="${y}" x2="${tubeX + tubeW - 5}" y2="${y}" stroke="${pal.tickLineColor}" stroke-opacity="${pal.tickLineOpacity}" stroke-width="1.2" />`;
    })
    .join('');

  const stretch =
    cfg.show_stretch_goal && data.stretch_goal && data.stretch_goal.enabled && data.stretch_goal.unlocked
      ? data.stretch_goal
      : null;

  const stretchBarSection = stretch
    ? (() => {
        const barX = 326;
        const barY = 334;
        const barW = 808;
        const stretchPct = Math.min(100, Math.max(0, Number(stretch.stretch_percent) || 0));
        const fillW = Math.round(((barW - 32) * stretchPct) / 100);
        const label = truncateText(stretch.label || 'Stretch Goal', 40);
        return `
          <rect x="${barX}" y="${barY - 26}" width="${barW}" height="64" rx="8" fill="${pal.stretchBg}" stroke="${pal.brass}" stroke-opacity="0.45" stroke-width="1.2" />
          <text x="${barX + 16}" y="${barY - 3}" font-family="Newsreader 16pt, Newsreader" font-size="18" font-weight="600" fill="${pal.ink}">Stretch goal: ${escapeXml(label)}</text>
          <text x="${barX + barW - 16}" y="${barY - 3}" text-anchor="end" font-family="DM Sans" font-size="15" font-weight="700" fill="${pal.brass}">${escapeXml(formatMoney(stretch.stretch_raised, sym))} / ${escapeXml(formatMoney(stretch.amount, sym))} (${stretchPct.toFixed(0)}%)</text>
          <rect x="${barX + 16}" y="${barY + 10}" width="${barW - 32}" height="10" rx="5" fill="${pal.surface}" stroke="${pal.rule}" stroke-width="1" />
          ${fillW > 0 ? `<rect x="${barX + 16}" y="${barY + 10}" width="${Math.max(10, fillW)}" height="10" rx="5" fill="${pal.brass}" />` : ''}
        `;
      })()
    : '';

  const sectionStartY = stretch ? 404 : 332;
  const maxVisibleRows = stretch ? 3 : 4;
  const visibleMilestones = milestones.slice(0, maxVisibleRows);
  const topSupporters =
    cfg.show_top_supporters && Array.isArray(data.leaderboard) ? data.leaderboard.slice(0, 4) : [];

  let middleSection = '';
  let showingSupportersInMiddle = false;

  if (visibleMilestones.length > 0) {
    middleSection = `
      <text x="326" y="${sectionStartY}" font-family="Newsreader 16pt, Newsreader" font-size="21" font-weight="600" fill="${pal.ink}">Funding milestones</text>
      <line x1="326" y1="${sectionStartY + 12}" x2="1134" y2="${sectionStartY + 12}" stroke="${pal.rule}" stroke-width="1" />
      ${visibleMilestones
        .map((m, idx) => {
          const rowY = sectionStartY + 12 + idx * 41;
          const reached = yearlyTarget > 0 && percent >= m.percent;
          const amt = yearlyTarget > 0 ? (yearlyTarget * m.percent) / 100 : 0;
          const badgeText = amt > 0 ? `${m.percent}% — ${formatMoney(amt, sym)}` : `${m.percent}%`;
          const textColor = reached ? pal.ink : pal.inkSecondary;
          const badgeColor = reached ? pal.forest : pal.inkTertiary;
          const marker = reached
            ? `<circle cx="336" cy="${rowY + 21}" r="5" fill="${pal.forest}" />`
            : `<circle cx="336" cy="${rowY + 21}" r="4.5" fill="none" stroke="${pal.ruleStrong}" stroke-width="1.5" />`;
          return `
            ${marker}
            <text x="352" y="${rowY + 26}" font-family="DM Sans" font-size="16" font-weight="${reached ? '700' : '400'}" fill="${textColor}">${escapeXml(truncateText(m.label, 46))}</text>
            <text x="1134" y="${rowY + 26}" text-anchor="end" font-family="DM Sans" font-size="15" font-weight="700" fill="${badgeColor}">${escapeXml(badgeText)}</text>
            <line x1="326" y1="${rowY + 41}" x2="1134" y2="${rowY + 41}" stroke="${pal.rule}" stroke-width="1" />
          `;
        })
        .join('')}
    `;
  } else if (topSupporters.length > 0) {
    showingSupportersInMiddle = true;
    middleSection = `
      <text x="326" y="${sectionStartY}" font-family="Newsreader 16pt, Newsreader" font-size="21" font-weight="600" fill="${pal.ink}">Top supporters</text>
      <line x1="326" y1="${sectionStartY + 12}" x2="1134" y2="${sectionStartY + 12}" stroke="${pal.rule}" stroke-width="1" />
      ${topSupporters
        .slice(0, maxVisibleRows)
        .map((s, idx) => {
          const rowY = sectionStartY + 12 + idx * 43;
          const rankColor = idx === 0 ? pal.brass : pal.inkTertiary;
          const giftText = `${s.donation_count} gift${s.donation_count === 1 ? '' : 's'}`;
          return `
            <text x="326" y="${rowY + 27}" font-family="Newsreader 16pt, Newsreader" font-size="18" font-weight="600" fill="${rankColor}">${idx + 1}.</text>
            <text x="356" y="${rowY + 27}" font-family="DM Sans" font-size="16" font-weight="700" fill="${pal.ink}">${escapeXml(truncateText(s.donor_name, 34))}</text>
            <text x="990" y="${rowY + 27}" text-anchor="end" font-family="DM Sans" font-size="14" font-weight="400" fill="${pal.inkTertiary}">${escapeXml(giftText)}</text>
            <text x="1134" y="${rowY + 27}" text-anchor="end" font-family="Newsreader 16pt, Newsreader" font-size="19" font-weight="600" fill="${pal.forest}">${escapeXml(formatMoney(s.total_amount, sym))}</text>
            <line x1="326" y1="${rowY + 43}" x2="1134" y2="${rowY + 43}" stroke="${pal.rule}" stroke-width="1" />
          `;
        })
        .join('')}
    `;
  } else if (donorCount === 0 && cfg.show_top_supporters) {
    const subText = truncateText(data.app_subtitle || 'Help keep our homeserver online all year!', 76);
    middleSection = `
      <line x1="326" y1="${sectionStartY - 8}" x2="1134" y2="${sectionStartY - 8}" stroke="${pal.rule}" stroke-width="1" />
      <text x="326" y="${sectionStartY + 34}" font-family="Newsreader 16pt, Newsreader" font-size="22" font-weight="600" fill="${pal.ink}">Be the first friend or family member to chip in.</text>
      <text x="326" y="${sectionStartY + 64}" font-family="DM Sans" font-size="16" font-weight="400" fill="${pal.inkSecondary}">${escapeXml(subText)}</text>
    `;
  } else if (data.app_subtitle) {
    const subText = truncateText(data.app_subtitle, 76);
    middleSection = `
      <line x1="326" y1="${sectionStartY - 8}" x2="1134" y2="${sectionStartY - 8}" stroke="${pal.rule}" stroke-width="1" />
      <text x="326" y="${sectionStartY + 34}" font-family="DM Sans" font-size="16" font-weight="400" fill="${pal.inkSecondary}">${escapeXml(subText)}</text>
    `;
  }

  const remainingText = funded ? 'Goal met' : formatMoney(remaining, sym);
  const remainingColor = funded ? pal.forest : pal.ink;
  const remainingFontSize = remainingText.length > 10 ? 20 : 25;

  const metricsSection = cfg.show_metrics
    ? `
      <line x1="766" y1="164" x2="1134" y2="164" stroke="${pal.rule}" stroke-width="1" />
      <line x1="766" y1="246" x2="1134" y2="246" stroke="${pal.rule}" stroke-width="1" />

      <text x="774" y="191" font-family="DM Sans" font-size="14" font-weight="400" fill="${pal.inkTertiary}">Remaining</text>
      <text x="774" y="228" font-family="Newsreader 16pt, Newsreader" font-size="${remainingFontSize}" font-weight="600" fill="${remainingColor}">${escapeXml(remainingText)}</text>

      <line x1="922" y1="176" x2="922" y2="234" stroke="${pal.rule}" stroke-width="1" />
      <text x="938" y="191" font-family="DM Sans" font-size="14" font-weight="400" fill="${pal.inkTertiary}">Supporters</text>
      <text x="938" y="228" font-family="Newsreader 16pt, Newsreader" font-size="27" font-weight="600" fill="${pal.ink}">${donorCount}</text>

      <line x1="1038" y1="176" x2="1038" y2="234" stroke="${pal.rule}" stroke-width="1" />
      <text x="1054" y="191" font-family="DM Sans" font-size="14" font-weight="400" fill="${pal.inkTertiary}">Gifts</text>
      <text x="1054" y="228" font-family="Newsreader 16pt, Newsreader" font-size="27" font-weight="600" fill="${pal.ink}">${donationCount}</text>
    `
    : '';

  const footerText = showingSupportersInMiddle
    ? data.app_subtitle || 'Help keep our homeserver & self-hosted services online all year.'
    : topSupporters.length > 0
      ? `Top supporters: ${topSupporters
          .slice(0, 3)
          .map((s) => `${truncateText(s.donor_name, 18)} (${formatMoney(s.total_amount, sym)})`)
          .join('  ·  ')}`
      : data.app_subtitle || 'Community-supported homeserver fundraiser';

  const footerSection = cfg.show_footer
    ? `
      <rect x="326" y="544" width="808" height="36" rx="6" fill="${pal.surfaceTint}" />
      <text x="344" y="567" font-family="DM Sans" font-size="14" font-weight="400" fill="${pal.inkSecondary}">${escapeXml(truncateText(footerText, 88))}</text>
    `
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="mercuryGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.mercuryStart}" />
      <stop offset="100%" stop-color="${pal.mercuryEnd}" />
    </linearGradient>
    <radialGradient id="bulbGrad" cx="35%" cy="30%" r="68%">
      <stop offset="0%" stop-color="${pal.mercuryStart}" />
      <stop offset="82%" stop-color="${pal.mercuryEnd}" />
    </radialGradient>
    <clipPath id="tubeClip">
      <rect x="${tubeX + 6}" y="${tubeY + 6}" width="${tubeW - 12}" height="${tubeH + 12}" rx="26" />
    </clipPath>
  </defs>

  <rect width="${width}" height="${height}" fill="${pal.paper}" />
  <rect x="26" y="26" width="${width - 52}" height="${height - 52}" rx="14" fill="${pal.surface}" stroke="${pal.ruleStrong}" stroke-width="1.2" />

  ${scaleTicks}
  <rect x="${tubeX}" y="${tubeY}" width="${tubeW}" height="${tubeH + 16}" rx="32" fill="${pal.tubeBg}" stroke="${pal.tubeBorder}" stroke-width="2.5" />

  <g clip-path="url(#tubeClip)">
    ${
      mercuryH > 0
        ? `<rect x="${tubeX + 6}" y="${mercuryY}" width="${tubeW - 12}" height="${mercuryH + 18}" rx="10" fill="url(#mercuryGrad)" />
           <rect x="${tubeX + 10}" y="${mercuryY}" width="${tubeW - 20}" height="4" rx="2" fill="#ffffff" fill-opacity="0.32" />`
        : ''
    }
  </g>
  <rect x="${tubeX + 11}" y="${tubeY + 18}" width="5" height="${tubeH - 28}" rx="2.5" fill="#ffffff" fill-opacity="${pal.glareOpacity}" />
  ${milestoneTickLines}

  <circle cx="${bulbCx}" cy="${bulbCy}" r="52" fill="${pal.tubeBg}" stroke="${pal.tubeBorder}" stroke-width="2.5" />
  <circle cx="${bulbCx}" cy="${bulbCy}" r="41" fill="url(#bulbGrad)" />
  <ellipse cx="${bulbCx - 13}" cy="${bulbCy - 15}" rx="11" ry="6.5" transform="rotate(-28 ${bulbCx - 13} ${bulbCy - 15})" fill="#ffffff" fill-opacity="${pal.glareOpacity}" />

  <text x="326" y="106" font-family="Newsreader 16pt, Newsreader" font-size="36" font-weight="600" fill="${pal.ink}">${escapeXml(title)}</text>
  <text x="326" y="136" font-family="DM Sans" font-size="16" font-weight="400" fill="${pal.inkTertiary}">${escapeXml(`${year} funding ledger`)}</text>

  <rect x="${pillX}" y="76" width="${pillW}" height="42" rx="21" fill="${pal.pillFill}" stroke="${pal.pillStroke}" stroke-opacity="0.45" stroke-width="1.2" />
  <text x="${pillX + pillW / 2}" y="103" text-anchor="middle" font-family="DM Sans" font-size="21" font-weight="700" fill="${pal.pillText}">${escapeXml(pctLabel)}</text>

  <text x="326" y="218" font-family="Newsreader 16pt, Newsreader" font-size="${heroFontSize}" font-weight="600" fill="${pal.ink}">${escapeXml(raisedFormatted)}</text>
  <text x="326" y="250" font-family="DM Sans" font-size="19" font-weight="400" fill="${pal.inkSecondary}">raised toward the <tspan font-weight="700" fill="${pal.ink}">${escapeXml(formatMoney(yearlyTarget, sym))}</tspan> annual goal</text>

  ${metricsSection}
  ${stretchBarSection}
  ${middleSection}
  ${footerSection}
</svg>`;
}

function buildHorizontalThermometerSvg(data, cfg, pal) {
  const width = 1200;
  const height = 340;
  const sym = data.currency_symbol || '$';
  const title = truncateText(data.app_title || 'Homeserver Fundraiser', 34);
  const year = data.selected_year || new Date().getFullYear();
  const totalRaised = Number(data.total_raised) || 0;
  const yearlyTarget = Number(data.yearly_target) || 0;
  const remaining = Number(data.remaining) || 0;
  const percent = Number(data.percent) || 0;
  const thermoPct = Math.min(100, Math.max(0, Number(data.thermometer_percent ?? percent) || 0));
  const funded = yearlyTarget > 0 && totalRaised >= yearlyTarget;
  const donorCount = Number(data.donor_count) || 0;
  const donationCount = Number(data.donation_count) || 0;

  const pctLabel = `${percent.toFixed(1)}%`;
  const pillW = Math.max(116, Math.min(176, pctLabel.length * 14 + 38));
  const pillX = 1148 - pillW;
  const raisedX = pillX - 18;

  const canShowMilestones =
    cfg.show_milestones &&
    data.show_milestones !== false &&
    Array.isArray(data.milestones) &&
    data.milestones.length > 0;
  const milestones = canShowMilestones ? data.milestones.slice(0, 4) : [];
  const topSupporters =
    cfg.show_top_supporters && Array.isArray(data.leaderboard) ? data.leaderboard.slice(0, 3) : [];
  const stretch =
    cfg.show_stretch_goal && data.stretch_goal && data.stretch_goal.enabled && data.stretch_goal.unlocked
      ? data.stretch_goal
      : null;

  let bottomRightText = '';
  if (stretch) {
    bottomRightText = `Stretch (${truncateText(stretch.label || 'Upgrade', 22)}): ${formatMoney(stretch.stretch_raised, sym)} / ${formatMoney(stretch.amount, sym)} (${Number(stretch.stretch_percent || 0).toFixed(0)}%)`;
  } else if (topSupporters.length > 0) {
    bottomRightText = `Top: ${topSupporters
      .slice(0, 2)
      .map((s) => `${truncateText(s.donor_name, 16)} (${formatMoney(s.total_amount, sym)})`)
      .join(' · ')}`;
  } else if (canShowMilestones) {
    const reachedCount = milestones.filter((m) => yearlyTarget > 0 && percent >= m.percent).length;
    bottomRightText = `${reachedCount}/${milestones.length} milestones reached`;
  } else if (cfg.show_footer) {
    bottomRightText = truncateText(data.app_subtitle || 'Community-supported homeserver fundraiser', 54);
  }

  const showBottomStrip = Boolean(cfg.show_metrics || bottomRightText);
  const tubeX = 112;
  const tubeY = showBottomStrip ? 148 : 168;
  const tubeW = 1034;
  const tubeH = 50;
  const bulbCx = 90;
  const bulbCy = tubeY + tubeH / 2;
  const innerX = tubeX + 5;
  const innerY = tubeY + 5;
  const innerW = tubeW - 10;
  const innerH = tubeH - 10;
  const mercuryW = Math.round((innerW * thermoPct) / 100);

  const scaleTicks = cfg.show_scale
    ? [
        ...[0, 25, 50, 75, 100].map((pct) => {
          const x = innerX + Math.round((innerW * pct) / 100);
          const anchor = pct === 0 ? 'start' : pct === 100 ? 'end' : 'middle';
          return `
            <line x1="${x}" y1="${tubeY + tubeH + 3}" x2="${x}" y2="${tubeY + tubeH + 11}" stroke="${pal.ruleStrong}" stroke-width="1.4" />
            <text x="${x}" y="${tubeY + tubeH + 27}" text-anchor="${anchor}" font-family="DM Sans" font-size="13" font-weight="700" fill="${pal.inkTertiary}">${pct}%</text>
          `;
        }),
        ...[12.5, 37.5, 62.5, 87.5].map((pct) => {
          const x = innerX + Math.round((innerW * pct) / 100);
          return `<line x1="${x}" y1="${tubeY + tubeH + 3}" x2="${x}" y2="${tubeY + tubeH + 8}" stroke="${pal.rule}" stroke-width="1.1" />`;
        })
      ].join('')
    : '';

  const milestoneTicks = milestones
    .filter((m) => m.percent > 0 && m.percent < 100)
    .map((m) => {
      const x = innerX + Math.round((innerW * m.percent) / 100);
      return `<line x1="${x}" y1="${innerY}" x2="${x}" y2="${innerY + innerH}" stroke="${pal.tickLineColor}" stroke-opacity="${pal.tickLineOpacity}" stroke-width="1.3" />`;
    })
    .join('');

  const bottomLeftText = cfg.show_metrics
    ? `${funded ? 'Goal met' : `Remaining ${formatMoney(remaining, sym)}`}  ·  ${donorCount} supporter${donorCount === 1 ? '' : 's'}  ·  ${donationCount} gift${donationCount === 1 ? '' : 's'}`
    : '';

  const bottomStrip = showBottomStrip
    ? `
      <line x1="52" y1="258" x2="1148" y2="258" stroke="${pal.rule}" stroke-width="1" />
      ${bottomLeftText ? `<text x="52" y="290" font-family="DM Sans" font-size="15" font-weight="700" fill="${pal.inkSecondary}">${escapeXml(bottomLeftText)}</text>` : ''}
      ${bottomRightText ? `<text x="1148" y="290" text-anchor="end" font-family="DM Sans" font-size="14" font-weight="400" fill="${stretch ? pal.brass : pal.inkTertiary}">${escapeXml(bottomRightText)}</text>` : ''}
    `
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="mercuryHGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${pal.mercuryEnd}" />
      <stop offset="100%" stop-color="${pal.mercuryStart}" />
    </linearGradient>
    <radialGradient id="bulbHGrad" cx="35%" cy="32%" r="68%">
      <stop offset="0%" stop-color="${pal.mercuryStart}" />
      <stop offset="85%" stop-color="${pal.mercuryEnd}" />
    </radialGradient>
    <clipPath id="hTubeClip">
      <rect x="${innerX}" y="${innerY}" width="${innerW}" height="${innerH}" rx="20" />
    </clipPath>
  </defs>

  <rect width="${width}" height="${height}" fill="${pal.paper}" />
  <rect x="22" y="20" width="${width - 44}" height="${height - 40}" rx="14" fill="${pal.surface}" stroke="${pal.ruleStrong}" stroke-width="1.2" />

  <text x="52" y="66" font-family="Newsreader 16pt, Newsreader" font-size="31" font-weight="600" fill="${pal.ink}">${escapeXml(title)}</text>
  <text x="52" y="94" font-family="DM Sans" font-size="15" font-weight="400" fill="${pal.inkTertiary}">${escapeXml(`${year} funding ledger`)}</text>

  <text x="${raisedX}" y="70" text-anchor="end" font-family="Newsreader 16pt, Newsreader" font-size="34" font-weight="600" fill="${pal.ink}">${escapeXml(formatMoney(totalRaised, sym))}</text>
  <text x="${raisedX}" y="95" text-anchor="end" font-family="DM Sans" font-size="15" font-weight="400" fill="${pal.inkSecondary}">of <tspan font-weight="700" fill="${pal.ink}">${escapeXml(formatMoney(yearlyTarget, sym))}</tspan> annual goal</text>

  <rect x="${pillX}" y="42" width="${pillW}" height="38" rx="19" fill="${pal.pillFill}" stroke="${pal.pillStroke}" stroke-opacity="0.45" stroke-width="1.2" />
  <text x="${pillX + pillW / 2}" y="67" text-anchor="middle" font-family="DM Sans" font-size="19" font-weight="700" fill="${pal.pillText}">${escapeXml(pctLabel)}</text>

  <rect x="${tubeX}" y="${tubeY}" width="${tubeW}" height="${tubeH}" rx="25" fill="${pal.tubeBg}" stroke="${pal.tubeBorder}" stroke-width="2.2" />
  <g clip-path="url(#hTubeClip)">
    ${
      mercuryW > 0
        ? `<rect x="${innerX - 8}" y="${innerY}" width="${mercuryW + 8}" height="${innerH}" rx="12" fill="url(#mercuryHGrad)" />
           <rect x="${innerX + Math.max(4, mercuryW) - 4}" y="${innerY + 3}" width="4" height="${innerH - 6}" rx="2" fill="#ffffff" fill-opacity="0.32" />`
        : ''
    }
  </g>
  <rect x="${innerX + 12}" y="${innerY + 5}" width="${innerW - 24}" height="4" rx="2" fill="#ffffff" fill-opacity="${pal.glareOpacity}" />
  ${milestoneTicks}

  <circle cx="${bulbCx}" cy="${bulbCy}" r="36" fill="${pal.tubeBg}" stroke="${pal.tubeBorder}" stroke-width="2.2" />
  <circle cx="${bulbCx}" cy="${bulbCy}" r="27" fill="url(#bulbHGrad)" />
  <ellipse cx="${bulbCx - 9}" cy="${bulbCy - 10}" rx="8" ry="4.5" transform="rotate(-28 ${bulbCx - 9} ${bulbCy - 10})" fill="#ffffff" fill-opacity="${pal.glareOpacity}" />

  ${scaleTicks}
  ${bottomStrip}
</svg>`;
}

function buildCompactThermometerSvg(data, cfg, pal) {
  const width = 900;
  const height = 240;
  const sym = data.currency_symbol || '$';
  const title = truncateText(data.app_title || 'Homeserver Fundraiser', 30);
  const year = data.selected_year || new Date().getFullYear();
  const totalRaised = Number(data.total_raised) || 0;
  const yearlyTarget = Number(data.yearly_target) || 0;
  const remaining = Number(data.remaining) || 0;
  const percent = Number(data.percent) || 0;
  const thermoPct = Math.min(100, Math.max(0, Number(data.thermometer_percent ?? percent) || 0));
  const funded = yearlyTarget > 0 && totalRaised >= yearlyTarget;
  const donorCount = Number(data.donor_count) || 0;
  const donationCount = Number(data.donation_count) || 0;

  const pctLabel = `${percent.toFixed(1)}%`;
  const pillW = Math.max(110, Math.min(164, pctLabel.length * 13 + 34));
  const pillX = 860 - pillW;
  const raisedX = pillX - 16;

  const canShowMilestones =
    cfg.show_milestones &&
    data.show_milestones !== false &&
    Array.isArray(data.milestones) &&
    data.milestones.length > 0;
  const milestones = canShowMilestones ? data.milestones.slice(0, 4) : [];
  const topSupporters =
    cfg.show_top_supporters && Array.isArray(data.leaderboard) ? data.leaderboard.slice(0, 2) : [];
  const stretch =
    cfg.show_stretch_goal && data.stretch_goal && data.stretch_goal.enabled && data.stretch_goal.unlocked
      ? data.stretch_goal
      : null;

  let bottomRightText = '';
  if (stretch) {
    bottomRightText = `Stretch: ${formatMoney(stretch.stretch_raised, sym)} / ${formatMoney(stretch.amount, sym)} (${Number(stretch.stretch_percent || 0).toFixed(0)}%)`;
  } else if (cfg.show_footer && topSupporters.length > 0) {
    bottomRightText = `Top: ${topSupporters
      .map((s) => `${truncateText(s.donor_name, 14)} (${formatMoney(s.total_amount, sym)})`)
      .join(' · ')}`;
  } else if (cfg.show_footer) {
    bottomRightText = truncateText(data.app_subtitle || 'Community-supported homeserver fundraiser', 48);
  }

  const hasBottom = Boolean(cfg.show_metrics || bottomRightText);
  const barX = 40;
  const barW = 820;
  const barH = 28;
  const barY = hasBottom ? 98 : 114;
  const innerX = barX + 3;
  const innerY = barY + 3;
  const innerW = barW - 6;
  const innerH = barH - 6;
  const mercuryW = Math.round((innerW * thermoPct) / 100);

  const scaleTicks = cfg.show_scale
    ? [0, 25, 50, 75, 100]
        .map((pct) => {
          const x = innerX + Math.round((innerW * pct) / 100);
          const anchor = pct === 0 ? 'start' : pct === 100 ? 'end' : 'middle';
          return `<text x="${x}" y="${barY + barH + 19}" text-anchor="${anchor}" font-family="DM Sans" font-size="12" font-weight="700" fill="${pal.inkTertiary}">${pct}%</text>`;
        })
        .join('')
    : '';

  const milestoneTicks = milestones
    .filter((m) => m.percent > 0 && m.percent < 100)
    .map((m) => {
      const x = innerX + Math.round((innerW * m.percent) / 100);
      return `<line x1="${x}" y1="${innerY}" x2="${x}" y2="${innerY + innerH}" stroke="${pal.tickLineColor}" stroke-opacity="${pal.tickLineOpacity}" stroke-width="1.2" />`;
    })
    .join('');

  const bottomLeftText = cfg.show_metrics
    ? `${funded ? 'Goal met' : `${formatMoney(remaining, sym)} left`} · ${donorCount} supporter${donorCount === 1 ? '' : 's'} · ${donationCount} gift${donationCount === 1 ? '' : 's'}`
    : '';

  const bottomStrip = hasBottom
    ? `
      <line x1="40" y1="170" x2="860" y2="170" stroke="${pal.rule}" stroke-width="1" />
      ${bottomLeftText ? `<text x="40" y="198" font-family="DM Sans" font-size="14" font-weight="700" fill="${pal.inkSecondary}">${escapeXml(bottomLeftText)}</text>` : ''}
      ${bottomRightText ? `<text x="860" y="198" text-anchor="end" font-family="DM Sans" font-size="13" font-weight="400" fill="${stretch ? pal.brass : pal.inkTertiary}">${escapeXml(bottomRightText)}</text>` : ''}
    `
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="mercuryCGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${pal.mercuryEnd}" />
      <stop offset="100%" stop-color="${pal.mercuryStart}" />
    </linearGradient>
    <clipPath id="cTubeClip">
      <rect x="${innerX}" y="${innerY}" width="${innerW}" height="${innerH}" rx="11" />
    </clipPath>
  </defs>

  <rect width="${width}" height="${height}" fill="${pal.paper}" />
  <rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="12" fill="${pal.surface}" stroke="${pal.ruleStrong}" stroke-width="1.2" />

  <text x="40" y="61" font-family="Newsreader 16pt, Newsreader" font-size="26" font-weight="600" fill="${pal.ink}">${escapeXml(`${title} (${year})`)}</text>

  <text x="${raisedX}" y="60" text-anchor="end" font-family="Newsreader 16pt, Newsreader" font-size="22" font-weight="600" fill="${pal.ink}">${escapeXml(formatMoney(totalRaised, sym))} <tspan font-family="DM Sans" font-size="15" font-weight="400" fill="${pal.inkSecondary}">/ ${escapeXml(formatMoney(yearlyTarget, sym))}</tspan></text>

  <rect x="${pillX}" y="34" width="${pillW}" height="34" rx="17" fill="${pal.pillFill}" stroke="${pal.pillStroke}" stroke-opacity="0.45" stroke-width="1.2" />
  <text x="${pillX + pillW / 2}" y="57" text-anchor="middle" font-family="DM Sans" font-size="17" font-weight="700" fill="${pal.pillText}">${escapeXml(pctLabel)}</text>

  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="14" fill="${pal.tubeBg}" stroke="${pal.tubeBorder}" stroke-width="1.8" />
  <g clip-path="url(#cTubeClip)">
    ${
      mercuryW > 0
        ? `<rect x="${innerX}" y="${innerY}" width="${Math.max(12, mercuryW)}" height="${innerH}" rx="11" fill="url(#mercuryCGrad)" />`
        : ''
    }
  </g>
  <rect x="${innerX + 8}" y="${innerY + 3}" width="${innerW - 16}" height="3" rx="1.5" fill="#ffffff" fill-opacity="${pal.glareOpacity}" />
  ${milestoneTicks}

  ${scaleTicks}
  ${bottomStrip}
</svg>`;
}

function buildThermometerSvg(data, configOrSettings = null) {
  const cfg = resolveDiscordImageConfig(configOrSettings ?? data?.discord_image_config ?? {});
  const totalRaised = Number(data?.total_raised) || 0;
  const yearlyTarget = Number(data?.yearly_target) || 0;
  const funded = yearlyTarget > 0 && totalRaised >= yearlyTarget;
  const pal = getPalette(cfg.theme, cfg.accent, funded);

  if (cfg.layout === 'horizontal') {
    return buildHorizontalThermometerSvg(data, cfg, pal);
  }
  if (cfg.layout === 'compact') {
    return buildCompactThermometerSvg(data, cfg, pal);
  }
  return buildStandardThermometerSvg(data, cfg, pal);
}

/**
 * Shields.io-style live SVG badge for READMEs, Homepage, Homarr, and Glance dashboards.
 */
function buildBadgeSvg(data = {}) {
  const sym = data.currency_symbol || '$';
  const year = data.selected_year || new Date().getFullYear();
  const title = truncateText(data.app_title || 'Fundraiser', 24);
  const pct = Number(data.percent) || 0;
  const raised = Number(data.total_raised) || 0;
  const target = Number(data.yearly_target) || 0;
  const funded = target > 0 && raised >= target;

  const leftText = `${title} ${year}`;
  const rightText = target > 0
    ? `${pct.toFixed(0)}% · ${formatMoney(raised, sym)} / ${formatMoney(target, sym)}`
    : `${formatMoney(raised, sym)} raised`;

  const leftW = Math.max(88, Math.round(leftText.length * 6.8) + 18);
  const rightW = Math.max(94, Math.round(rightText.length * 6.5) + 18);
  const totalW = leftW + rightW;
  const color = funded ? '#1e4d3b' : pct >= 50 ? '#9a6b16' : '#b84a27';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="22" role="img" aria-label="${escapeXml(`${leftText}: ${rightText}`)}">
  <clipPath id="bClip"><rect width="${totalW}" height="22" rx="4" fill="#fff"/></clipPath>
  <g clip-path="url(#bClip)">
    <rect width="${leftW}" height="22" fill="#2c2723"/>
    <rect x="${leftW}" width="${rightW}" height="22" fill="${color}"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
    <text x="${leftW / 2}" y="15">${escapeXml(leftText)}</text>
    <text x="${leftW + rightW / 2}" y="15" font-weight="700">${escapeXml(rightText)}</text>
  </g>
</svg>`;
}

async function renderThermometerPng(dashboardData, configOrSettings = null) {
  const cfg = resolveDiscordImageConfig(configOrSettings ?? dashboardData?.discord_image_config ?? {});
  const cacheKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        v: 4,
        cfg,
        title: dashboardData.app_title,
        subtitle: dashboardData.app_subtitle,
        year: dashboardData.selected_year,
        sym: dashboardData.currency_symbol,
        raised: dashboardData.total_raised,
        target: dashboardData.yearly_target,
        remaining: dashboardData.remaining,
        percent: dashboardData.percent,
        donors: dashboardData.donor_count,
        gifts: dashboardData.donation_count,
        show_milestones: dashboardData.show_milestones,
        milestones: dashboardData.milestones,
        stretch: dashboardData.stretch_goal,
        top: (dashboardData.leaderboard || []).slice(0, 4)
      })
    )
    .digest('hex');

  if (pngCache.has(cacheKey)) {
    return pngCache.get(cacheKey);
  }

  await ensureResvgInitialized();
  const svg = buildThermometerSvg(dashboardData, cfg);
  let resvg = null;
  let rendered = null;
  let pngBuffer = null;
  try {
    resvg = new Resvg(svg, {
      fitTo: { mode: 'original' },
      font: {
        fontBuffers: getFontBuffers(),
        loadSystemFonts: false,
        defaultFontFamily: 'DM Sans'
      }
    });
    rendered = resvg.render();
    pngBuffer = Buffer.from(rendered.asPng());
  } finally {
    try {
      rendered?.free?.();
    } catch {
      // Ignore WASM free errors
    }
    try {
      resvg?.free?.();
    } catch {
      // Ignore WASM free errors
    }
  }

  if (pngCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = pngCache.keys().next().value;
    pngCache.delete(oldestKey);
  }
  pngCache.set(cacheKey, pngBuffer);
  return pngBuffer;
}

module.exports = {
  VALID_IMAGE_LAYOUTS,
  VALID_IMAGE_THEMES,
  VALID_THERMO_ACCENTS,
  resolveDiscordImageConfig,
  getThermometerImageDimensions,
  buildThermometerSvg,
  buildBadgeSvg,
  renderThermometerPng
};
