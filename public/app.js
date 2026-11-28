(function () {
  const state = {
    selectedYear: null,
    adminYear: null,
    dashboard: null,
    authenticated: false,
    username: null,
    setupRequired: false,
    legacyUpgradeRequired: false,
    pendingCount: 0,
    adminOverview: null,
    milestonesMode: 'auto',
    autoMilestones: [],
    customMilestones: [],
    perks: [],
    donateMethod: null,
    donateAmount: 25,
    donateQrTimer: null,
    discordPreviewTimer: null,
    celebratedYears: new Set(),
    lastFocusedEl: null
  };

  const DISCORD_IMAGE_DEFAULTS = {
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

  const PORTAL_THERMO_DEFAULTS = {
    layout: 'vertical',
    accent: 'terracotta',
    show_scale: true,
    show_bulb: true,
    show_metrics: true,
    show_percent_pill: true,
    show_source_badge: true,
    show_celebration: true
  };

  const DISCORD_ELEMENT_DEFAULTS = {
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

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(amount, symbol = '$') {
    const num = Number(amount) || 0;
    return `${symbol}${num.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}`;
  }

  function formatMoneyHtml(amount, symbol = '$') {
    return escapeHtml(formatMoney(amount, symbol));
  }

  function getLocalTodayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function isMobileDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function showToast(text, isError = false) {
    const container = $('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast ${isError ? 'toast-error' : ''}`;
    toast.textContent = text;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('toast-leaving');
      setTimeout(() => toast.remove(), 220);
    }, 3200);
  }

  async function withBusy(btn, fn) {
    if (!btn) return fn();
    if (btn.disabled) return undefined;
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.dataset.busy = '1';
    try {
      return await fn();
    } finally {
      btn.disabled = false;
      delete btn.dataset.busy;
      if (btn.textContent === prevText) {
        btn.textContent = prevText;
      }
    }
  }

  function showFormMsg(el, text, isError = false) {
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden', 'is-error');
    if (isError) el.classList.add('is-error');
  }

  function hideEl(el) {
    if (el) el.classList.add('hidden');
  }

  function showEl(el) {
    if (el) el.classList.remove('hidden');
  }

  function launchConfetti() {
    if (prefersReducedMotion()) return;
    const canvas = $('confetti-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    showEl(canvas);

    const colors = ['#b84a27', '#1e4d3b', '#9a6b16', '#d96b43', '#499b79'];
    const particles = Array.from({ length: 85 }, () => ({
      x: Math.random() * canvas.width,
      y: -20 - Math.random() * 140,
      r: 4 + Math.random() * 5,
      vx: (Math.random() - 0.5) * 4,
      vy: 2.5 + Math.random() * 3.5,
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.2,
      color: colors[Math.floor(Math.random() * colors.length)]
    }));

    const start = performance.now();
    function frame(now) {
      const elapsed = now - start;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      let alive = false;
      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.04;
        p.rot += p.vrot;
        if (p.y < canvas.height + 20) alive = true;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.globalAlpha = Math.max(0, 1 - elapsed / 3200);
        ctx.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 0.65);
        ctx.restore();
      }
      if (alive && elapsed < 3200) {
        requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        hideEl(canvas);
      }
    }
    requestAnimationFrame(frame);
  }

  // ===== Auth Status =====
  async function loadAuthStatus() {
    try {
      const data = await api('/api/auth/status');
      state.authenticated = Boolean(data.authenticated);
      state.username = data.username || null;
      state.setupRequired = Boolean(data.setup_required);
      state.legacyUpgradeRequired = Boolean(data.legacy_upgrade_required);
      state.pendingCount = Number(data.pending_count || 0);
      updateAuthUI();
    } catch {
      state.authenticated = false;
    }
  }

  function updateAuthUI() {
    const dot = $('admin-lock-dot');
    const label = $('admin-btn-label');
    const badge = $('admin-pending-badge');
    const tabBadge = $('tab-pending-badge');
    const accountBadge = $('admin-account-label');

    if (state.authenticated) {
      dot.classList.add('unlocked');
      label.textContent = 'Admin (Unlocked)';
      if (state.username && accountBadge) {
        accountBadge.textContent = state.username;
        showEl(accountBadge);
      }
      showEl($('admin-logout-btn'));
      showEl($('admin-logout-all-btn'));
      showEl($('admin-year-picker-wrap'));
      if (state.pendingCount > 0) {
        badge.textContent = String(state.pendingCount);
        tabBadge.textContent = String(state.pendingCount);
        showEl(badge);
        showEl(tabBadge);
      } else {
        hideEl(badge);
        hideEl(tabBadge);
      }
    } else {
      dot.classList.remove('unlocked');
      label.textContent = state.setupRequired ? 'Setup Admin' : 'Admin';
      hideEl(accountBadge);
      hideEl($('admin-logout-btn'));
      hideEl($('admin-logout-all-btn'));
      hideEl($('admin-year-picker-wrap'));
      hideEl(badge);
      hideEl(tabBadge);
    }
  }

  async function loadDashboard(year = state.selectedYear) {
    const query = year ? `?year=${encodeURIComponent(year)}` : '';
    const data = await api(`/api/dashboard${query}`);
    hideEl($('load-error-banner'));
    state.dashboard = data;
    state.selectedYear = data.selected_year;
    if (!state.adminYear) {
      state.adminYear = data.selected_year;
    }
    renderDashboard(data);
  }

  function renderMilestoneTickElements(container, milestones, prop) {
    if (!container) return;
    container.textContent = '';
    const className = prop === 'bottom' ? 'thermo-milestone-line' : 'thermo-h-milestone-line';
    for (const m of milestones) {
      const pct = Number(m.percent);
      if (pct <= 0 || pct >= 100) continue;
      const div = document.createElement('div');
      div.className = className;
      div.style[prop] = `${pct}%`;
      container.appendChild(div);
    }
  }

  function renderDashboard(d) {
    document.title = d.app_title || 'Homeserver Fundraiser';
    $('app-title').textContent = d.app_title;
    $('app-subtitle').textContent = d.app_subtitle || '';
    $('hero-year').textContent = d.selected_year;

    // Year dropdown
    const yearSelect = $('year-select');
    yearSelect.innerHTML = d.years
      .map((y) => `<option value="${Number(y)}" ${y === d.selected_year ? 'selected' : ''}>${Number(y)}</option>`)
      .join('');

    // Setup banner
    if (d.target_source === 'unconfigured') showEl($('setup-banner'));
    else hideEl($('setup-banner'));

    // Donate buttons & Fair share inline hint
    const sym = d.currency_symbol || '$';
    if (d.payments_enabled && d.payment_methods?.length > 0) {
      showEl($('open-donate-btn'));
      showEl($('hero-donate-bar'));
      $('hero-donate-btn').textContent = `Chip in toward ${d.active_year || d.selected_year}`;
      if (d.fair_share) {
        $('hero-fair-share').textContent = `Split across ${d.fair_share.users} users: ~${formatMoney(d.fair_share.yearly_per_user, sym)}/yr`;
        showEl($('hero-fair-share'));
      } else {
        hideEl($('hero-fair-share'));
      }
    } else {
      hideEl($('open-donate-btn'));
      hideEl($('hero-donate-bar'));
    }

    // Covered-through timeline pill & recurring monthly run-rate (Phase 3)
    const coverageRow = $('hero-coverage-row');
    const coveredPill = $('covered-through-pill');
    const recurringPill = $('recurring-summary-pill');
    let hasCoverage = false;
    if (d.covered_through?.label && d.yearly_target > 0) {
      coveredPill.textContent = d.covered_through.label;
      coveredPill.classList.toggle('is-full', Boolean(d.covered_through.fully_covered));
      showEl(coveredPill);
      hasCoverage = true;
    } else {
      hideEl(coveredPill);
    }
    if (Number(d.recurring_monthly_total) > 0) {
      recurringPill.textContent = `${formatMoney(d.recurring_monthly_total, sym)}/mo recurring pledges`;
      showEl(recurringPill);
      hasCoverage = true;
    } else {
      hideEl(recurringPill);
    }
    if (hasCoverage) showEl(coverageRow);
    else hideEl(coverageRow);

    // Portal thermometer customization
    const pt = { ...PORTAL_THERMO_DEFAULTS, ...(d.portal_thermometer || {}) };
    const heroSpread = $('hero-spread');
    if (heroSpread) {
      heroSpread.dataset.thermoLayout = pt.layout;
      heroSpread.dataset.thermoAccent = pt.accent;
    }

    const isHorizontalPortal = pt.layout === 'horizontal' || pt.layout === 'compact';
    if (isHorizontalPortal) {
      hideEl($('thermo-column'));
      showEl($('thermo-horizontal-wrap'));
    } else {
      showEl($('thermo-column'));
      hideEl($('thermo-horizontal-wrap'));
    }

    const vStage = $('thermo-stage');
    const hStage = $('thermo-h-stage');
    vStage?.classList.toggle('hide-scale', !pt.show_scale);
    vStage?.classList.toggle('hide-bulb', !pt.show_bulb);
    hStage?.classList.toggle('hide-scale', !pt.show_scale);
    hStage?.classList.toggle('hide-bulb', !pt.show_bulb || pt.layout === 'compact');

    const ariaVal = String(Math.round(d.percent));
    vStage?.setAttribute('aria-valuenow', ariaVal);
    hStage?.setAttribute('aria-valuenow', ariaVal);

    if (pt.show_metrics) showEl($('metrics-strip'));
    else hideEl($('metrics-strip'));

    // Source badge
    const badge = $('target-source-badge');
    if (d.target_source === 'frozen') {
      badge.textContent = 'Frozen year target';
    } else if (d.target_source === 'override') {
      badge.textContent = 'Manual target';
    } else if (d.target_source === 'wallos') {
      const estTag = d.is_estimated ? ' · Estimated' : '';
      badge.textContent = d.wallos_category_filter
        ? `Synced with Wallos (${d.wallos_category_filter})${estTag}`
        : `Synced with Wallos${estTag}`;
    } else if (d.target_source === 'error') {
      badge.textContent = 'Wallos sync issue';
    } else {
      badge.textContent = 'Not configured';
    }
    if (pt.show_source_badge) {
      showEl(badge);
      showEl($('sync-meta'));
    } else {
      hideEl(badge);
      hideEl($('sync-meta'));
    }

    // Hero numbers
    $('total-raised').textContent = formatMoney(d.total_raised, sym);
    $('yearly-target').textContent = formatMoney(d.yearly_target, sym);
    $('remaining-amount').textContent =
      d.yearly_target > 0 && d.total_raised >= d.yearly_target
        ? 'Goal met'
        : formatMoney(d.remaining, sym);
    $('donor-count').textContent = String(d.donor_count);
    $('donation-count').textContent = String(d.donation_count);

    // Percent & Thermometer
    const isFunded = d.yearly_target > 0 && d.percent >= 100;
    const pill = $('percent-pill');
    pill.textContent = `${d.percent.toFixed(1)}%`;
    pill.classList.toggle('funded', isFunded);
    if (pt.show_percent_pill) showEl(pill);
    else hideEl(pill);

    vStage?.classList.toggle('is-funded', isFunded);
    hStage?.classList.toggle('is-funded', isFunded);

    requestAnimationFrame(() => {
      $('thermo-mercury').style.height = `${d.thermometer_percent}%`;
      const hMercury = $('thermo-h-mercury');
      if (hMercury) hMercury.style.width = `${d.thermometer_percent}%`;
    });

    if (pt.show_celebration !== false && d.yearly_target > 0 && d.percent >= 100 && !state.celebratedYears.has(d.selected_year)) {
      state.celebratedYears.add(d.selected_year);
      launchConfetti();
    }

    // Stretch goal bar
    const sg = d.stretch_goal;
    if (sg && sg.enabled && sg.unlocked) {
      showEl($('stretch-goal-box'));
      const clampedPct = Math.min(100, Math.max(0, Number(sg.stretch_percent) || 0));
      $('stretch-goal-pct').textContent = `${Number(sg.stretch_percent || 0).toFixed(0)}%`;
      $('stretch-goal-label').textContent = sg.label || 'Stretch Goal';
      $('stretch-bar-fill').style.width = `${clampedPct}%`;
      $('stretch-goal-meta').textContent = `${formatMoney(sg.stretch_raised, sym)} raised toward ${formatMoney(sg.amount, sym)} extra goal`;
    } else {
      hideEl($('stretch-goal-box'));
    }

    // Milestones (DOM style assignment instead of inline style= in innerHTML)
    const milestones = Array.isArray(d.milestones) ? d.milestones : [];
    const showMilestones = d.show_milestones !== false && milestones.length > 0;
    if (showMilestones) {
      showEl($('milestones-box'));
      renderMilestoneTickElements($('thermo-milestones'), milestones, 'bottom');
      renderMilestoneTickElements($('thermo-h-milestones'), milestones, 'left');

      $('milestones-list').innerHTML = milestones
        .map((m) => {
          const targetAmt = d.yearly_target > 0 ? (d.yearly_target * m.percent) / 100 : 0;
          const reached = d.yearly_target > 0 && d.percent >= m.percent;
          const iconSvg = reached
            ? '<svg class="milestone-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
            : '<svg class="milestone-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="7"/></svg>';
          return `
            <li class="milestone-item ${reached ? 'reached' : ''}">
              <span class="milestone-label-wrap">${iconSvg}<span>${escapeHtml(m.label)}</span></span>
              <span class="milestone-badge">${Number(m.percent)}%${targetAmt ? ` — ${formatMoneyHtml(targetAmt, sym)}` : ''}</span>
            </li>
          `;
        })
        .join('');
    } else {
      hideEl($('milestones-box'));
      if ($('thermo-milestones')) $('thermo-milestones').textContent = '';
      if ($('thermo-h-milestones')) $('thermo-h-milestones').textContent = '';
      $('milestones-list').innerHTML = '';
    }

    // Sync meta
    const metaParts = [];
    if (d.synced_at) {
      metaParts.push(`Last synced from Wallos: ${new Date(d.synced_at).toLocaleString()}`);
    }
    if (d.wallos_error) {
      metaParts.push(`Note: ${d.wallos_error}`);
    }
    $('sync-meta').textContent = metaParts.join(' · ');

    // Supporter Perks / Unlocks
    const perksSec = $('perks-section');
    const perksGrid = $('perks-grid');
    const perksData = d.perks;
    const perkItems = Array.isArray(perksData?.items) ? perksData.items : [];
    if (perksData?.enabled && (perkItems.length > 0 || perksData.intro)) {
      showEl(perksSec);
      $('perks-heading').textContent = perksData.title || 'Supporter perks';
      $('perks-summary').textContent =
        perkItems.length > 0
          ? `${perkItems.length} optional unlock${perkItems.length === 1 ? '' : 's'}`
          : '';
      const introEl = $('perks-intro');
      if (perksData.intro) {
        introEl.textContent = perksData.intro;
        showEl(introEl);
      } else {
        introEl.textContent = '';
        hideEl(introEl);
      }
      perksGrid.innerHTML = perkItems
        .map((tier) => {
          const amtNum = Number(tier.amount) || 0;
          const amtLabel = Number.isInteger(amtNum)
            ? `${sym}${amtNum.toLocaleString('en-US')}`
            : formatMoney(amtNum, sym);
          const backersHtml =
            Number(tier.backer_count) > 0
              ? `<span class="perk-backers-tag">${Number(tier.backer_count)} unlocked</span>`
              : '';
          const descHtml = tier.description
            ? `<p class="perk-desc">${escapeHtml(tier.description)}</p>`
            : '';
          const actionBtn = d.payments_enabled
            ? `<button class="perk-unlock-btn" type="button" data-perk-amount="${amtNum}" data-perk-title="${escapeHtml(tier.title)}">Chip in ${escapeHtml(amtLabel)}+</button>`
            : '';
          return `
            <article class="perk-card">
              <div class="perk-card-top">
                <span class="perk-amount-tag">${escapeHtml(amtLabel)}+</span>
                ${backersHtml}
              </div>
              <h3 class="perk-title">${escapeHtml(tier.title)}</h3>
              ${descHtml}
              ${actionBtn}
            </article>
          `;
        })
        .join('');
    } else {
      hideEl(perksSec);
      perksGrid.innerHTML = '';
    }

    // Leaderboard
    const lb = $('leaderboard-list');
    if (!d.leaderboard || d.leaderboard.length === 0) {
      lb.innerHTML = '<p class="empty-state">No donations logged for this year yet.</p>';
    } else {
      lb.innerHTML = d.leaderboard
        .map((entry, idx) => {
          const rankClass = idx === 0 ? 'rank-1' : '';
          const badgesHtml = Array.isArray(entry.badges) && entry.badges.length > 0
            ? `<div class="supporter-badges">${entry.badges
                .map((b) => `<span class="supporter-badge ${b === 'Top Supporter' ? 'gold' : ''}">${escapeHtml(b)}</span>`)
                .join('')}</div>`
            : '';
          return `
            <div class="leader-row">
              <div class="leader-left">
                <span class="rank-num ${rankClass}">${idx + 1}.</span>
                <div class="truncate-wrap">
                  <div class="leader-name truncate-text">${escapeHtml(entry.donor_name)}</div>
                  <div class="leader-sub">${Number(entry.donation_count)} gift${entry.donation_count === 1 ? '' : 's'}</div>
                  ${badgesHtml}
                </div>
              </div>
              <div class="leader-total">${formatMoneyHtml(entry.total_amount, sym)}</div>
            </div>
          `;
        })
        .join('');
    }

    // Recent contributions
    const feed = $('donations-feed');
    if (!d.donations || d.donations.length === 0) {
      feed.innerHTML = '<p class="empty-state">Contributions will appear here once logged.</p>';
    } else {
      feed.innerHTML = d.donations
        .map((item) => {
          const methodPill = item.payment_method
            ? `<span class="pill">${escapeHtml(item.payment_method)}</span>`
            : '';
          const recurringPill = item.is_recurring ? '<span class="pill">Monthly</span>' : '';
          const noteHtml = item.note ? `<p class="donation-note">${escapeHtml(item.note)}</p>` : '';
          return `
            <div class="donation-item">
              <div class="donation-top">
                <strong class="truncate-text">${escapeHtml(item.donor_name)}</strong>
                <span class="donation-amount">${formatMoneyHtml(item.amount, sym)}</span>
              </div>
              <div class="donation-meta">
                <span>${escapeHtml(item.donated_at)}</span>
                ${methodPill}
                ${recurringPill}
              </div>
              ${noteHtml}
            </div>
          `;
        })
        .join('');
    }

    // Wallos breakdown
    const breakdownSec = $('breakdown-section');
    const breakdownGrid = $('breakdown-grid');
    if (d.show_breakdown && d.subscriptions && d.subscriptions.length > 0) {
      showEl(breakdownSec);
      const recurringCount = d.subscriptions.filter((s) => !s.is_lifetime).length;
      const lifetimeCount = d.subscriptions.length - recurringCount;
      $('breakdown-summary').textContent =
        lifetimeCount > 0
          ? `${recurringCount} recurring · ${lifetimeCount} lifetime`
          : `${d.subscriptions.length} active subscription${d.subscriptions.length === 1 ? '' : 's'}`;

      breakdownGrid.innerHTML = d.subscriptions
        .map((sub) => {
          const costLabel = sub.is_lifetime
            ? `${formatMoneyHtml(sub.price, sym)} <span class="sub-cycle-tag">Lifetime</span>`
            : `${formatMoneyHtml(sub.yearly_cost, sym)}/yr`;
          const metaLabel = sub.is_lifetime
            ? `${escapeHtml(sub.category_name || 'General')} · One-time (not in yearly goal)`
            : escapeHtml(sub.category_name || 'General');
          const sponsorBtn =
            d.payments_enabled && !sub.is_lifetime && sub.yearly_cost > 0
              ? `<button class="sponsor-btn" type="button" data-sponsor-name="${escapeHtml(sub.name)}" data-sponsor-amount="${Number(sub.yearly_cost)}">Cover this</button>`
              : '';
          return `
            <div class="sub-chip ${sub.is_lifetime ? 'sub-chip-lifetime' : ''}">
              <div class="sub-top">
                <span class="sub-name truncate-text">${escapeHtml(sub.name)}</span>
                <span class="sub-cost">${costLabel}</span>
              </div>
              <div class="sub-footer">
                <div class="sub-meta">${metaLabel}</div>
                ${sponsorBtn}
              </div>
            </div>
          `;
        })
        .join('');
    } else {
      hideEl(breakdownSec);
    }
  }

  // ===== Modal Accessibility (Escape, focus trap, focus restore) =====
  function getOpenModalBackdrop() {
    if (!$('admin-backdrop').classList.contains('hidden')) return $('admin-backdrop');
    if (!$('donate-backdrop').classList.contains('hidden')) return $('donate-backdrop');
    return null;
  }

  function trapFocusInModal(e) {
    const backdrop = getOpenModalBackdrop();
    if (!backdrop) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (backdrop.id === 'admin-backdrop') closeAdminModal();
      else closeDonateModal();
      return;
    }
    if (e.key !== 'Tab') return;

    const focusables = Array.from(
      backdrop.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
      )
    ).filter((el) => el.offsetParent !== null);

    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function restoreFocus() {
    if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
      try {
        state.lastFocusedEl.focus();
      } catch {
        // Ignore
      }
      state.lastFocusedEl = null;
    }
  }

  // ===== Public Donate Modal =====
  function openDonateModal({ amount = null, note = '' } = {}) {
    const d = state.dashboard;
    if (!d || !d.payments_enabled || !d.payment_methods?.length) return;

    state.lastFocusedEl = document.activeElement;
    const sym = d.currency_symbol || '$';
    const presets = Array.isArray(d.preset_amounts) && d.preset_amounts.length > 0 ? d.preset_amounts : [10, 25, 50, 100];
    state.donateAmount = amount && amount > 0 ? Number(amount) : presets[1] || presets[0] || 25;
    state.donateMethod = d.payment_methods[0].id;

    $('donate-amount').value = state.donateAmount.toFixed(2);
    $('pledge-note').value = note || '';
    $('pledge-recurring').checked = false;
    hideEl($('pledge-form-msg'));

    if (d.fair_share) {
      $('donate-fair-share-text').textContent = `Fair share across ${d.fair_share.users} users: ~${formatMoney(d.fair_share.yearly_per_user, sym)}/yr (${formatMoney(d.fair_share.monthly_per_user, sym)}/mo)`;
      showEl($('donate-fair-share-banner'));
    } else {
      hideEl($('donate-fair-share-banner'));
    }

    $('donate-preset-chips').innerHTML = presets
      .map(
        (amt) =>
          `<button type="button" class="preset-chip ${Number(amt) === Number(state.donateAmount) ? 'active' : ''}" data-preset="${Number(amt)}">${formatMoneyHtml(amt, sym)}</button>`
      )
      .join('');

    $('donate-method-tabs').innerHTML = d.payment_methods
      .map(
        (m, idx) =>
          `<button type="button" role="tab" aria-selected="${idx === 0 ? 'true' : 'false'}" class="method-tab ${idx === 0 ? 'active' : ''}" data-method="${escapeHtml(m.id)}">${escapeHtml(m.label)}</button>`
      )
      .join('');

    showEl($('donate-backdrop'));
    updateDonatePerksHint();
    refreshDonateQr();
    $('donate-amount').focus();
  }

  function updateDonatePerksHint() {
    const hintEl = $('donate-perks-hint');
    if (!hintEl) return;
    const d = state.dashboard;
    const items = d?.perks?.enabled && Array.isArray(d.perks.items) ? d.perks.items : [];
    if (items.length === 0) {
      hideEl(hintEl);
      hintEl.textContent = '';
      return;
    }

    const sym = d.currency_symbol || '$';
    const amt = Number($('donate-amount').value) || 0;
    const unlocked = items.filter((t) => amt >= Number(t.amount));
    const nextTier = items.find((t) => Number(t.amount) > amt);

    hintEl.classList.toggle('has-unlock', unlocked.length > 0);
    if (unlocked.length > 0) {
      const unlockedList = unlocked.map((t) => t.title).join(', ');
      const nextPart = nextTier
        ? ` · Add ${formatMoney(Number(nextTier.amount) - amt, sym)} more for ${nextTier.title}`
        : '';
      hintEl.textContent = `🎁 Unlocks: ${unlockedList}${nextPart}`;
    } else if (nextTier) {
      hintEl.textContent = `🎁 Chip in ${formatMoney(nextTier.amount, sym)}+ to unlock ${nextTier.title}`;
    }
    showEl(hintEl);
  }

  function closeDonateModal() {
    hideEl($('donate-backdrop'));
    restoreFocus();
  }

  function scheduleDonateQrRefresh() {
    clearTimeout(state.donateQrTimer);
    state.donateQrTimer = setTimeout(refreshDonateQr, 180);
  }

  async function refreshDonateQr() {
    if (!state.donateMethod) return;
    const amt = Number($('donate-amount').value) || 0;
    const note = $('pledge-note').value.trim();
    const params = new URLSearchParams({
      method: state.donateMethod,
      amount: amt > 0 ? amt.toFixed(2) : '',
      note: note || `${state.dashboard?.app_title || 'Homeserver'} ${state.dashboard?.active_year || state.selectedYear || ''}`.trim()
    });

    try {
      const res = await api(`/api/payments/qr?${params.toString()}`);
      $('donate-qr-box').innerHTML = res.svg || '';
      $('donate-handle-label').textContent = res.handle || res.label;
      $('donate-method-hint').textContent = res.hint || '';
      $('donate-copy-handle-btn').dataset.copy = res.handle || '';

      const payLink = $('donate-pay-link');
      const targetUrl = isMobileDevice() && res.mobile_url ? res.mobile_url : res.url;
      if (res.supports_link && targetUrl && /^(https?|venmo):\/\//i.test(targetUrl)) {
        payLink.href = targetUrl;
        payLink.textContent = `Pay with ${res.label}`;
        showEl(payLink);
      } else {
        hideEl(payLink);
      }
    } catch {
      $('donate-qr-box').innerHTML = '<span class="muted-note">QR unavailable</span>';
    }
  }

  // ===== Admin Modal controls =====
  function openAdminModal() {
    if ($('admin-backdrop').classList.contains('hidden')) {
      state.lastFocusedEl = document.activeElement;
    }
    showEl($('admin-backdrop'));
    hideEl($('setup-error'));
    hideEl($('login-error'));

    if (state.authenticated) {
      hideEl($('admin-setup-form'));
      hideEl($('admin-login-form'));
      showEl($('admin-content'));
      loadAdminOverview(state.adminYear || state.selectedYear);
      return;
    }

    hideEl($('admin-content'));
    if (state.setupRequired || state.legacyUpgradeRequired) {
      showEl($('admin-setup-form'));
      hideEl($('admin-login-form'));
      if (state.legacyUpgradeRequired) {
        $('setup-mode-desc').textContent = 'Upgrade your legacy PIN to a full Admin Account (username + strong password).';
        $('setup-auth-label').textContent = 'Existing Admin PIN (or startup setup token)';
        $('setup-auth-input').placeholder = 'Enter your current PIN or SETUP_TOKEN';
        $('setup-auth-help').textContent = 'Enter your existing PIN once to migrate, or paste SETUP_TOKEN from server logs.';
        $('setup-submit-btn').textContent = 'Upgrade to admin account';
      } else {
        $('setup-mode-desc').textContent = 'First-run setup: create your admin account using the one-time token printed in the server logs.';
        $('setup-auth-label').textContent = 'Startup setup token';
        $('setup-auth-input').placeholder = 'Paste SETUP_TOKEN from server logs';
        $('setup-auth-help').innerHTML = 'Printed as <code>SETUP_TOKEN=...</code> when the server starts.';
        $('setup-submit-btn').textContent = 'Create admin account';
      }
      $('setup-auth-input').focus();
    } else {
      hideEl($('admin-setup-form'));
      showEl($('admin-login-form'));
      $('login-username').focus();
    }
  }

  function closeAdminModal() {
    hideEl($('admin-backdrop'));
    restoreFocus();
  }

  async function loadAdminOverview(year = state.adminYear || state.selectedYear) {
    try {
      const targetYear = year || new Date().getFullYear();
      const data = await api(`/api/admin/overview?year=${encodeURIComponent(targetYear)}`);
      state.adminOverview = data;
      state.adminYear = data.selected_year;
      state.username = data.account?.username || state.username;
      state.pendingCount = Number(data.pending_count || 0);
      updateAuthUI();

      // Independent Admin Year selector
      const adminYearSel = $('admin-year-select');
      if (adminYearSel && Array.isArray(data.years)) {
        adminYearSel.innerHTML = data.years
          .map((y) => `<option value="${Number(y)}" ${y === data.selected_year ? 'selected' : ''}>${Number(y)}</option>`)
          .join('');
      }

      renderSetupChecklist(data);
      renderPendingPledges(data);
      renderAdminDonations(data);
      renderAliasesList(data.aliases || []);
      renderPerkFulfillments(data);
      populateAdminForms(data);
    } catch (err) {
      if (err.status === 401 || err.message.toLowerCase().includes('authentication')) {
        state.authenticated = false;
        updateAuthUI();
        openAdminModal();
      } else {
        showToast(err.message || 'Failed to load admin overview', true);
      }
    }
  }

  function renderSetupChecklist(data) {
    const el = $('setup-checklist');
    if (!el) return;
    const s = data.settings || {};
    const hasGoal = Boolean(
      (s.wallos_url && s.wallos_api_key_set) || Number(s.target_override) > 0 || data.wallos?.yearly_target > 0
    );
    const hasPayment = Boolean(
      s.venmo_handle || s.paypal_handle || s.cashapp_handle || s.zelle_handle || s.apple_cash_handle || s.custom_payment_url
    );
    const hasAlerts = Boolean(
      s.discord_webhook_set || s.discord_bot_token_set || s.discord_admin_webhook_set || s.ntfy_url || s.gotify_url
    );

    if (hasGoal && hasPayment && hasAlerts) {
      hideEl(el);
      return;
    }

    const items = [
      { done: true, label: 'Admin account secured', tab: 'system', subtab: 'system-security' },
      { done: hasGoal, label: 'Connect Wallos or set a yearly goal', tab: 'goals', subtab: 'goals-target' },
      { done: hasPayment, label: 'Add at least one payment method', tab: 'payments', subtab: '' },
      { done: hasAlerts, label: 'Connect Discord, ntfy, or Gotify alerts', tab: 'discord', subtab: 'discord-connection' }
    ];
    el.innerHTML = `
      <div class="setup-checklist-title">Setup checklist</div>
      <div class="setup-checklist-items">
        ${items
          .map(
            (item) =>
              `<button type="button" class="checklist-pill ${item.done ? 'is-done' : ''}" data-jump-tab="${escapeHtml(item.tab)}" data-jump-subtab="${escapeHtml(item.subtab)}">${item.done ? '✓' : '○'} ${escapeHtml(item.label)}</button>`
          )
          .join('')}
      </div>
    `;
    showEl(el);
  }

  function renderPendingPledges(data) {
    const section = $('pending-pledges-section');
    const listEl = $('pending-pledges-list');
    const items = data.pending_donations || [];
    const sym = data.wallos?.currency_symbol || state.dashboard?.currency_symbol || '$';

    if (items.length === 0) {
      hideEl(section);
      listEl.innerHTML = '';
      return;
    }

    showEl(section);
    listEl.innerHTML = items
      .map(
        (p) => `
          <div class="pending-item">
            <div class="truncate-wrap">
              <strong>${escapeHtml(p.donor_name)}</strong>
              <span> — ${formatMoneyHtml(p.amount, sym)}</span>
              ${p.payment_method ? `<span class="pill">${escapeHtml(p.payment_method)}</span>` : ''}
              ${p.source ? `<span class="pill">${escapeHtml(p.source)}</span>` : ''}
              ${p.is_anonymous_public ? '<span class="badge">Anon public</span>' : ''}
              ${p.is_recurring ? '<span class="badge">Monthly</span>' : ''}
              <div class="pending-item-meta">${escapeHtml(p.donated_at)} (Year ${Number(p.year)})${p.discord_user_id ? ` · Discord #${escapeHtml(p.discord_user_id.slice(-6))}` : ''}${p.note ? ` · "${escapeHtml(p.note)}"` : ''}</div>
            </div>
            <div class="row-actions">
              <button class="btn btn-ghost btn-sm edit-pending-btn" data-id="${Number(p.id)}" type="button">Edit</button>
              <button class="btn btn-primary btn-sm approve-pledge-btn" data-id="${Number(p.id)}" type="button">Approve</button>
              <button class="btn btn-secondary btn-sm approve-silent-btn" data-id="${Number(p.id)}" type="button" title="Approve without posting a public Discord donation alert">Silent</button>
              <button class="btn btn-danger-ghost delete-donation-btn" data-id="${Number(p.id)}" type="button">Dismiss</button>
            </div>
          </div>
        `
      )
      .join('');
  }

  function renderAdminDonations(data) {
    const sym = data.wallos?.currency_symbol || state.dashboard?.currency_symbol || '$';
    $('admin-table-year').textContent = data.selected_year;
    $('export-csv-link').href = `/api/admin/donations/export?year=${encodeURIComponent(data.selected_year)}`;
    if (!$('donation-date').value) {
      $('donation-date').value = getLocalTodayIso();
    }

    const tbody = $('admin-donations-tbody');
    if (!data.donations || data.donations.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No donations recorded for this year yet.</td></tr>';
      return;
    }

    tbody.innerHTML = data.donations
      .map(
        (d) => `
          <tr>
            <td data-label="Date">${escapeHtml(d.donated_at)}</td>
            <td data-label="Supporter">
              <strong>${escapeHtml(d.donor_name)}</strong>
              ${d.canonical_name && d.canonical_name !== d.donor_name ? `<span class="badge">→ ${escapeHtml(d.canonical_name)}</span>` : ''}
              ${d.is_anonymous_public ? '<span class="badge">Anon</span>' : ''}
              ${d.is_rollover ? '<span class="badge">Rollover</span>' : ''}
              ${d.is_recurring ? '<span class="badge">Monthly</span>' : ''}
            </td>
            <td data-label="Amount">${formatMoneyHtml(d.amount, sym)}</td>
            <td data-label="Method">${escapeHtml(d.payment_method || '—')}</td>
            <td data-label="Note" class="note-cell">${escapeHtml(d.note || '—')}</td>
            <td data-label="Actions">
              <div class="row-actions">
                <button class="btn btn-ghost btn-sm edit-donation-btn" data-id="${Number(d.id)}" type="button">Edit</button>
                <button class="btn btn-danger-ghost delete-donation-btn" data-id="${Number(d.id)}" type="button">Delete</button>
              </div>
            </td>
          </tr>
        `
      )
      .join('');
  }

  function renderAliasesList(aliases) {
    const el = $('aliases-list');
    if (!el) return;
    if (!aliases || aliases.length === 0) {
      el.innerHTML = '<p class="muted-note">No supporter aliases configured yet.</p>';
      return;
    }
    el.innerHTML = aliases
      .map(
        (a) => `
          <div class="alias-row">
            <div>
              <strong>${escapeHtml(a.alias_name)}</strong> → <span>${escapeHtml(a.canonical_name)}</span>
              ${a.discord_user_id ? `<span class="pill">Discord: ${escapeHtml(a.discord_user_id)}</span>` : ''}
            </div>
            <button class="btn btn-danger-ghost delete-alias-btn" data-id="${Number(a.id)}" type="button">Remove</button>
          </div>
        `
      )
      .join('');
  }

  function renderPerkFulfillments(data) {
    const details = $('perk-fulfillment-details');
    const emptyEl = $('perk-fulfillment-empty');
    const listEl = $('perk-fulfillment-list');
    const countEl = $('perk-fulfillment-count');
    if (!details || !listEl) return;

    const perks = data.settings?.perks || [];
    const leaderboard = data.leaderboard || [];
    const saved = data.perk_fulfillments || [];
    const savedMap = new Map(saved.map((f) => [`${f.donor_name.toLowerCase()}::${f.perk_title.toLowerCase()}`, f]));

    const rows = [];
    for (const donor of leaderboard) {
      if (donor.donor_name === 'Anonymous Friend') continue;
      for (const tier of perks) {
        if (Number(donor.total_amount) >= Number(tier.amount)) {
          const rec = savedMap.get(`${donor.donor_name.toLowerCase()}::${tier.title.toLowerCase()}`);
          rows.push({
            donor_name: donor.donor_name,
            perk_title: tier.title,
            fulfilled: Boolean(rec?.fulfilled)
          });
        }
      }
    }

    if (rows.length === 0) {
      hideEl(details);
      hideEl(countEl);
      showEl(emptyEl);
      listEl.innerHTML = '';
      return;
    }
    hideEl(emptyEl);
    showEl(details);
    showEl(countEl);
    const doneCount = rows.filter((r) => r.fulfilled).length;
    if (countEl) countEl.textContent = `${doneCount}/${rows.length} fulfilled`;

    listEl.innerHTML = rows
      .map(
        (r) => `
          <label class="checkbox-row perk-fulfill-row">
            <input type="checkbox" class="perk-fulfill-checkbox"
              data-donor="${escapeHtml(r.donor_name)}"
              data-perk="${escapeHtml(r.perk_title)}"
              ${r.fulfilled ? 'checked' : ''} />
            <span><strong>${escapeHtml(r.donor_name)}</strong> — ${escapeHtml(r.perk_title)}</span>
          </label>
        `
      )
      .join('');
  }

  function getSegmentGroupValue(groupId, fallback) {
    const active = document.querySelector(`#${groupId} .segment-btn.active`);
    return active?.dataset?.value || fallback;
  }

  function setSegmentGroupValue(groupId, value) {
    document.querySelectorAll(`#${groupId} .segment-btn`).forEach((btn) => {
      const isActive = btn.dataset.value === value;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
    });
  }

  function readDiscordImageConfigFromDom() {
    const out = {
      ...DISCORD_IMAGE_DEFAULTS,
      layout: getSegmentGroupValue('discord-img-layout-group', DISCORD_IMAGE_DEFAULTS.layout),
      theme: getSegmentGroupValue('discord-img-theme-group', DISCORD_IMAGE_DEFAULTS.theme),
      accent: getSegmentGroupValue('discord-img-accent-group', DISCORD_IMAGE_DEFAULTS.accent)
    };
    document.querySelectorAll('#discord-img-options-grid [data-discord-img-opt]').forEach((input) => {
      const key = input.dataset.discordImgOpt;
      if (key && Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = Boolean(input.checked);
      }
    });
    return out;
  }

  function applyDiscordImageConfigToDom(cfg = {}) {
    setSegmentGroupValue('discord-img-layout-group', cfg.layout || DISCORD_IMAGE_DEFAULTS.layout);
    setSegmentGroupValue('discord-img-theme-group', cfg.theme || DISCORD_IMAGE_DEFAULTS.theme);
    setSegmentGroupValue('discord-img-accent-group', cfg.accent || DISCORD_IMAGE_DEFAULTS.accent);
    document.querySelectorAll('#discord-img-options-grid [data-discord-img-opt]').forEach((input) => {
      const key = input.dataset.discordImgOpt;
      if (key && Object.prototype.hasOwnProperty.call(DISCORD_IMAGE_DEFAULTS, key)) {
        input.checked = cfg[key] !== undefined ? Boolean(cfg[key]) : DISCORD_IMAGE_DEFAULTS[key];
      }
    });
  }

  function buildDiscordImagePreviewUrl() {
    const year = state.adminYear || state.selectedYear || new Date().getFullYear();
    const cfg = readDiscordImageConfigFromDom();
    const params = new URLSearchParams({
      year: String(year),
      layout: cfg.layout,
      theme: cfg.theme,
      accent: cfg.accent,
      show_scale: cfg.show_scale ? '1' : '0',
      show_metrics: cfg.show_metrics ? '1' : '0',
      show_milestones: cfg.show_milestones ? '1' : '0',
      show_top_supporters: cfg.show_top_supporters ? '1' : '0',
      show_stretch_goal: cfg.show_stretch_goal ? '1' : '0',
      show_footer: cfg.show_footer ? '1' : '0',
      t: String(Date.now())
    });
    return `/api/admin/thermometer/preview.png?${params.toString()}`;
  }

  function refreshDiscordImagePreview(immediate = false) {
    const updateNow = () => {
      const img = $('discord-og-preview');
      if (!img) return;
      const url = buildDiscordImagePreviewUrl();
      img.src = url;
      const openLink = $('discord-open-png-link');
      if (openLink) openLink.href = url;
    };
    clearTimeout(state.discordPreviewTimer);
    if (immediate) updateNow();
    else state.discordPreviewTimer = setTimeout(updateNow, 140);
  }

  function readPortalThermometerFromDom() {
    const out = {
      ...PORTAL_THERMO_DEFAULTS,
      layout: getSegmentGroupValue('portal-thermo-layout-group', PORTAL_THERMO_DEFAULTS.layout),
      accent: getSegmentGroupValue('portal-thermo-accent-group', PORTAL_THERMO_DEFAULTS.accent)
    };
    document.querySelectorAll('#portal-thermo-options-grid [data-portal-thermo-opt]').forEach((input) => {
      const key = input.dataset.portalThermoOpt;
      if (key && Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = Boolean(input.checked);
      }
    });
    return out;
  }

  function applyPortalThermometerToDom(cfg = {}) {
    setSegmentGroupValue('portal-thermo-layout-group', cfg.layout || PORTAL_THERMO_DEFAULTS.layout);
    setSegmentGroupValue('portal-thermo-accent-group', cfg.accent || PORTAL_THERMO_DEFAULTS.accent);
    document.querySelectorAll('#portal-thermo-options-grid [data-portal-thermo-opt]').forEach((input) => {
      const key = input.dataset.portalThermoOpt;
      if (key && Object.prototype.hasOwnProperty.call(PORTAL_THERMO_DEFAULTS, key)) {
        input.checked = cfg[key] !== undefined ? Boolean(cfg[key]) : PORTAL_THERMO_DEFAULTS[key];
      }
    });
  }

  function readDiscordElementsFromDom() {
    const out = { ...DISCORD_ELEMENT_DEFAULTS };
    document.querySelectorAll('#discord-elements-grid [data-discord-element]').forEach((input) => {
      const key = input.dataset.discordElement;
      if (key && Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = Boolean(input.checked);
      }
    });
    return out;
  }

  function applyDiscordElementsToDom(elements = {}) {
    document.querySelectorAll('#discord-elements-grid [data-discord-element]').forEach((input) => {
      const key = input.dataset.discordElement;
      if (key && Object.prototype.hasOwnProperty.call(DISCORD_ELEMENT_DEFAULTS, key)) {
        input.checked = elements[key] !== undefined ? Boolean(elements[key]) : DISCORD_ELEMENT_DEFAULTS[key];
      }
    });
  }

  function getPreviewPaymentMethods() {
    const methods = [];
    const venmo = $('pay-venmo')?.value.trim().replace(/^@+/, '');
    if (venmo) methods.push({ id: 'venmo', label: 'Venmo', handle: `@${venmo}`, supports_link: true });
    const paypalRaw = ($('pay-paypal')?.value || '')
      .trim()
      .replace(/^https?:\/\/(www\.)?paypal\.me\//i, '')
      .replace(/^@+/, '')
      .replace(/\/.*$/, '');
    if (paypalRaw) methods.push({ id: 'paypal', label: 'PayPal', handle: `paypal.me/${paypalRaw}`, supports_link: true });
    const cashapp = ($('pay-cashapp')?.value || '')
      .trim()
      .replace(/^https?:\/\/(www\.)?cash\.app\//i, '')
      .replace(/^\$+/, '')
      .replace(/\/.*$/, '');
    if (cashapp) methods.push({ id: 'cashapp', label: 'Cash App', handle: `$${cashapp}`, supports_link: true });
    const zelle = $('pay-zelle')?.value.trim();
    if (zelle) methods.push({ id: 'zelle', label: 'Zelle', handle: zelle, supports_link: false });
    const apple = $('pay-apple-cash')?.value.trim();
    if (apple) methods.push({ id: 'apple_cash', label: 'Apple Cash', handle: apple, supports_link: false });
    const customUrl = $('pay-custom-url')?.value.trim();
    if (/^https?:\/\//i.test(customUrl || '')) {
      methods.push({
        id: 'custom',
        label: $('pay-custom-label')?.value.trim() || 'Contribute',
        handle: customUrl,
        supports_link: true
      });
    }
    return methods;
  }

  function hasPayoutHandlesChanged() {
    const s = state.adminOverview?.settings;
    if (!s) return false;
    return (
      ($('pay-venmo')?.value.trim() || '') !== (s.venmo_handle || '') ||
      ($('pay-paypal')?.value.trim() || '') !== (s.paypal_handle || '') ||
      ($('pay-cashapp')?.value.trim() || '') !== (s.cashapp_handle || '') ||
      ($('pay-zelle')?.value.trim() || '') !== (s.zelle_handle || '') ||
      ($('pay-apple-cash')?.value.trim() || '') !== (s.apple_cash_handle || '') ||
      ($('pay-custom-url')?.value.trim() || '') !== (s.custom_payment_url || '')
    );
  }

  function updatePayoutReauthVisibility() {
    const row = $('payout-reauth-row');
    if (!row) return;
    if (hasPayoutHandlesChanged() && state.adminOverview?.account?.via === 'cookie') {
      showEl(row);
    } else {
      hideEl(row);
      if ($('payout-current-password')) $('payout-current-password').value = '';
    }
  }

  function renderDiscordMessagePreview() {
    const card = $('discord-embed-preview');
    if (!card) return;

    const elements = readDiscordElementsFromDom();
    const d = state.dashboard || {};
    const s = state.adminOverview?.settings || {};
    const sym = d.currency_symbol || s.currency_symbol || '$';
    const year = d.selected_year || s.active_year || new Date().getFullYear();
    const appTitle = d.app_title || s.app_title || 'Homeserver Fundraiser';
    const pct = Number(d.percent) || 0;
    const target = Number(d.yearly_target) || 0;
    const raised = Number(d.total_raised) || 0;
    const remaining = Number(d.remaining) || 0;
    const funded = target > 0 && raised >= target;
    const portalUrl = ($('public-base-url')?.value || '').trim().replace(/\/+$/, '');
    const safePortalUrl = /^https?:\/\//i.test(portalUrl) ? portalUrl : '';
    const customNote = ($('discord-contribute-note')?.value || '').trim();
    const paymentsEnabled = $('setting-payments-enabled') ? $('setting-payments-enabled').checked : s.payments_enabled !== false;
    const liveMethods = getPreviewPaymentMethods();
    const botConfigured =
      (Boolean($('discord-bot-token')?.value.trim()) || Boolean(s.discord_bot_token_set)) &&
      /^\d{17,20}$/.test(($('discord-channel-id')?.value || '').trim());
    const effectiveBotButtons = Boolean(botConfigured && elements.bot_buttons);

    card.classList.toggle('is-funded', funded);

    // Title (L7: strictly validate http/https before rendering href)
    const titleEl = $('discord-preview-title');
    const titleText = `${appTitle} (${year})`;
    if (elements.portal_link && safePortalUrl) {
      titleEl.innerHTML = `<a href="${escapeHtml(safePortalUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(titleText)}</a>`;
    } else {
      titleEl.textContent = titleText;
    }

    const descLines = [];
    if (elements.progress_bar) {
      const clamped = Math.min(100, Math.max(0, pct));
      const filled = Math.round((clamped / 100) * 16);
      const bar = `${'█'.repeat(filled)}${'░'.repeat(16 - filled)}`;
      descLines.push(`<div class="discord-preview-line"><code>[${bar}]</code> <strong>${pct.toFixed(1)}%</strong></div>`);
    }
    if (elements.raised_summary) {
      descLines.push(
        `<div class="discord-preview-line"><strong>Raised:</strong> ${formatMoneyHtml(raised, sym)} of <strong>${formatMoneyHtml(target, sym)}</strong></div>`
      );
      descLines.push(
        funded
          ? '<div class="discord-preview-line">🎉 <strong>Yearly goal met! Thank you to everyone who chipped in!</strong></div>'
          : `<div class="discord-preview-line"><strong>Remaining:</strong> ${formatMoneyHtml(remaining, sym)}</div>`
      );
      if (d.covered_through?.label) {
        descLines.push(`<div class="discord-preview-line">📅 <em>${escapeHtml(d.covered_through.label)}</em></div>`);
      }
    }
    if (elements.stretch_goal && d.stretch_goal?.enabled && d.stretch_goal.unlocked) {
      const sg = d.stretch_goal;
      descLines.push(
        `<div class="discord-preview-line">🚀 <strong>Stretch Goal (${escapeHtml(sg.label || 'Upgrade')}):</strong> ${formatMoneyHtml(sg.stretch_raised, sym)} / ${formatMoneyHtml(sg.amount, sym)} (${Number(sg.stretch_percent || 0).toFixed(0)}%)</div>`
      );
    }

    const showContributeField = Boolean(elements.payment_links && paymentsEnabled && liveMethods.length > 0);
    if (!showContributeField) {
      if (elements.fair_share && d.fair_share) {
        descLines.push(
          `<div class="discord-preview-line">💡 <em>Fair share (${Number(d.fair_share.users)} users): ~${formatMoneyHtml(d.fair_share.yearly_per_user, sym)}/yr</em></div>`
        );
      }
      if (customNote) {
        descLines.push(`<div class="discord-preview-line"><em>${escapeHtml(customNote)}</em></div>`);
      }
    }

    if (elements.portal_link && safePortalUrl) {
      descLines.push(
        `<div class="discord-preview-line discord-preview-portal-line">👉 <span class="discord-preview-link">View Live Thermometer &amp; Chip In</span></div>`
      );
    }

    const descEl = $('discord-preview-desc');
    if (descLines.length > 0) {
      descEl.innerHTML = descLines.join('');
      showEl(descEl);
    } else {
      descEl.innerHTML = '';
      hideEl(descEl);
    }

    const fieldHtml = [];
    if (elements.milestones && d.show_milestones !== false && Array.isArray(d.milestones) && d.milestones.length > 0) {
      const mLines = d.milestones.slice(0, 4).map((m) => {
        const reached = target > 0 && pct >= m.percent;
        return `<div>${reached ? '✅' : '⬜'} <strong>${Number(m.percent)}%</strong> — ${escapeHtml(m.label)}</div>`;
      });
      fieldHtml.push(
        `<div class="discord-preview-field"><strong>Milestones</strong><div class="discord-preview-field-val">${mLines.join('')}</div></div>`
      );
    }

    if (elements.leaderboard && Array.isArray(d.leaderboard) && d.leaderboard.length > 0) {
      const lLines = d.leaderboard
        .slice(0, 5)
        .map((entry, idx) => `<div><strong>${idx + 1}.</strong> ${escapeHtml(entry.donor_name)} — ${formatMoneyHtml(entry.total_amount, sym)}</div>`);
      fieldHtml.push(
        `<div class="discord-preview-field"><strong>Top Supporters</strong><div class="discord-preview-field-val">${lLines.join('')}</div></div>`
      );
    }

    const perksEnabledLive = $('perks-enabled') ? $('perks-enabled').checked : Boolean(d.perks?.enabled);
    const perksTitleLive = ($('perks-title')?.value || d.perks?.title || 'Supporter Perks').trim();
    const perksIntroLive = ($('perks-intro') ? $('perks-intro').value : d.perks?.intro || '').trim();
    const perksItemsLive = $('perks-editor-rows')
      ? readPerksFromDom().filter((p) => p.amount > 0 && p.title)
      : Array.isArray(d.perks?.items)
        ? d.perks.items
        : [];
    if (elements.perks && perksEnabledLive && (perksItemsLive.length > 0 || perksIntroLive)) {
      const pLines = [];
      if (perksIntroLive) {
        pLines.push(`<div><em>${escapeHtml(perksIntroLive)}</em></div>`);
      }
      perksItemsLive.forEach((tier) => {
        const amtNum = Number(tier.amount) || 0;
        const amtLabel = Number.isInteger(amtNum) ? `${sym}${amtNum.toLocaleString('en-US')}` : formatMoney(amtNum, sym);
        const descPart = tier.description ? ` — ${escapeHtml(tier.description)}` : '';
        pLines.push(`<div>🎁 <strong>${escapeHtml(amtLabel)}+ — ${escapeHtml(tier.title)}</strong>${descPart}</div>`);
      });
      fieldHtml.push(
        `<div class="discord-preview-field discord-preview-field-full"><strong>🎁 ${escapeHtml(perksTitleLive)}</strong><div class="discord-preview-field-val">${pLines.join('')}</div></div>`
      );
    }

    if (showContributeField) {
      const mLines = liveMethods.map(
        (m) => `<div><strong>${escapeHtml(m.label)}</strong> — <code>${escapeHtml(m.handle)}</code></div>`
      );
      if (elements.fair_share && d.fair_share) {
        mLines.push(
          `<div>💡 <em>Fair share (${Number(d.fair_share.users)} users): ~${formatMoneyHtml(d.fair_share.yearly_per_user, sym)}/yr</em></div>`
        );
      }
      if (customNote) {
        mLines.push(`<div><em>${escapeHtml(customNote)}</em></div>`);
      } else if (effectiveBotButtons) {
        mLines.push(
          '<div><em>Click <strong>Chip in</strong> below for QR codes &amp; quick links, or <strong>I sent it</strong> to log your gift.</em></div>'
        );
      }
      fieldHtml.push(
        `<div class="discord-preview-field discord-preview-field-full"><strong>💚 Ways to Chip In</strong><div class="discord-preview-field-val">${mLines.join('')}</div></div>`
      );
    }

    const fieldsEl = $('discord-preview-fields');
    if (fieldHtml.length > 0) {
      fieldsEl.innerHTML = fieldHtml.join('');
      showEl(fieldsEl);
    } else {
      fieldsEl.innerHTML = '';
      hideEl(fieldsEl);
    }

    const imgEl = $('discord-og-preview');
    if (elements.thermometer_image) showEl(imgEl);
    else hideEl(imgEl);

    const footerEl = $('discord-preview-footer');
    if (elements.footer) {
      const donors = Number(d.donor_count) || 0;
      const gifts = Number(d.donation_count) || 0;
      footerEl.textContent = `${donors} supporter${donors === 1 ? '' : 's'} · ${gifts} gift${gifts === 1 ? '' : 's'} logged · Today`;
      showEl(footerEl);
    } else {
      footerEl.textContent = '';
      hideEl(footerEl);
    }

    const btnsEl = $('discord-preview-buttons');
    const previewBtns = [];
    if (effectiveBotButtons) {
      if (paymentsEnabled && liveMethods.length > 0) {
        previewBtns.push('<span class="discord-preview-btn is-primary">💚 Chip in</span>');
        previewBtns.push('<span class="discord-preview-btn is-success">🧾 I sent it</span>');
      }
      if (elements.portal_link && safePortalUrl) {
        previewBtns.push('<span class="discord-preview-btn is-link">Live tracker ↗</span>');
      }
    }
    if (previewBtns.length > 0) {
      btnsEl.innerHTML = previewBtns.join('');
      showEl(btnsEl);
    } else {
      btnsEl.innerHTML = '';
      hideEl(btnsEl);
    }
  }

  function populateAdminForms(data) {
    const s = data.settings;
    const sym = data.wallos?.currency_symbol || s.currency_symbol || '$';

    // Wallos & Goals
    $('wallos-url').value = s.wallos_url || '';
    $('wallos-api-key').value = '';
    if (s.wallos_api_key_set) showEl($('wallos-key-badge'));
    else hideEl($('wallos-key-badge'));
    $('wallos-category-filter').value = s.wallos_category_filter || '';
    $('target-override').value = s.target_override || '';

    // Year snapshot freeze UI
    $('snapshot-year-label').textContent = data.selected_year;
    if (data.year_snapshot?.source === 'frozen') {
      $('snapshot-status-desc').textContent = `Frozen at ${formatMoney(data.year_snapshot.yearly_target, data.year_snapshot.currency_symbol || sym)} on ${data.year_snapshot.frozen_at}.`;
      $('freeze-year-btn').textContent = 'Re-freeze target';
      showEl($('unfreeze-year-btn'));
    } else {
      $('snapshot-status-desc').textContent = "Freeze this year's target so future Wallos subscription edits never change historical goals.";
      $('freeze-year-btn').textContent = 'Freeze year target';
      hideEl($('unfreeze-year-btn'));
    }

    $('stretch-goal-enabled').checked = Boolean(s.stretch_goal_enabled);
    $('stretch-goal-label').value = s.stretch_goal_label || '';
    $('stretch-goal-amount').value = s.stretch_goal_amount || '';
    $('fair-share-users').value = s.fair_share_users || '';

    // Supporter perks
    $('perks-enabled').checked = Boolean(s.perks_enabled);
    $('perks-title').value = s.perks_title || 'Supporter Perks';
    $('perks-intro').value = s.perks_intro ?? '';
    state.perks = Array.isArray(s.perks) ? s.perks.map((p) => ({ ...p })) : [];
    renderPerksEditor();

    // Rollover preview
    const rp = data.rollover_preview;
    if (rp && rp.eligible) {
      showEl($('rollover-card'));
      const existingNote =
        rp.existing_rollover_amount > 0
          ? ` (Currently ${formatMoney(rp.existing_rollover_amount, sym)} rolled into ${rp.to_year})`
          : '';
      $('rollover-desc').textContent = `${formatMoney(rp.surplus, sym)} surplus from ${rp.from_year} can be carried into ${rp.to_year}${existingNote}.`;
      $('rollover-btn').textContent = `Roll Over ${formatMoney(rp.surplus, sym)} to ${rp.to_year}`;
    } else {
      hideEl($('rollover-card'));
    }

    const catOptions = $('wallos-category-options');
    catOptions.innerHTML = (data.wallos?.categories || [])
      .map((c) => `<option value="${escapeHtml(c.name)}"></option>`)
      .join('');

    const w = data.wallos || {};
    const statusLines = [];
    const estBadge = w.is_estimated ? ' <span class="badge">Estimated</span>' : '';
    const frozenBadge = w.is_frozen ? ' <span class="badge">Frozen</span>' : '';
    statusLines.push(`<strong>Source:</strong> ${escapeHtml(w.source || 'unconfigured')}${estBadge}${frozenBadge}`);
    statusLines.push(`<strong>Yearly Target:</strong> ${formatMoneyHtml(w.yearly_target, w.currency_symbol || '$')} (${escapeHtml(w.currency_code || 'USD')})`);
    if (w.synced_at) statusLines.push(`<strong>Last Successful Sync:</strong> ${escapeHtml(new Date(w.synced_at).toLocaleString())}`);
    if (w.last_attempt_at && w.last_attempt_at !== w.synced_at) {
      statusLines.push(`<strong>Last Attempt:</strong> ${escapeHtml(new Date(w.last_attempt_at).toLocaleString())}`);
    }
    if (w.error_message) statusLines.push(`<span class="error-text"><strong>Error:</strong> ${escapeHtml(w.error_message)}</span>`);
    $('wallos-status-card').innerHTML = statusLines.join('<br>');

    // Payments, Discord & Alerts
    $('setting-payments-enabled').checked = s.payments_enabled !== false;
    $('pay-venmo').value = s.venmo_handle || '';
    $('pay-paypal').value = s.paypal_handle || '';
    $('pay-cashapp').value = s.cashapp_handle || '';
    $('pay-zelle').value = s.zelle_handle || '';
    $('pay-apple-cash').value = s.apple_cash_handle || '';
    $('pay-custom-label').value = s.custom_payment_label || '';
    $('pay-custom-url').value = s.custom_payment_url || '';
    $('pay-presets').value = (s.preset_amounts || [10, 25, 50, 100]).join(', ');
    $('kofi-token').value = '';
    if (s.kofi_token_set) showEl($('kofi-token-badge'));
    else hideEl($('kofi-token-badge'));

    const originBase = s.public_base_url || window.location.origin;
    $('kofi-webhook-url').textContent = `${originBase}/api/webhooks/kofi`;
    if ($('widget-badge-url')) $('widget-badge-url').textContent = `${originBase}/api/badge.svg`;
    if ($('widget-json-url')) $('widget-json-url').textContent = `${originBase}/api/widget`;
    if ($('widget-embed-url')) $('widget-embed-url').textContent = `${originBase}/embed`;

    $('public-base-url').value = s.public_base_url || '';
    applyDiscordElementsToDom(
      s.discord_elements || { payment_links: s.discord_include_payment_links !== false }
    );
    applyDiscordImageConfigToDom(s.discord_image_config || {});
    $('discord-contribute-note').value = s.discord_contribute_note || '';
    $('discord-webhook-url').value = '';
    $('discord-admin-webhook-url').value = '';
    $('discord-announcements-webhook-url').value = '';
    $('discord-bot-token').value = '';
    $('discord-channel-id').value = s.discord_channel_id || '';
    $('discord-guild-id').value = s.discord_guild_id || '';
    $('discord-supporter-role-id').value = s.discord_supporter_role_id || '';
    $('discord-supporter-min-amount').value = s.discord_supporter_min_amount || '';
    if (s.discord_webhook_set) {
      showEl($('discord-webhook-badge'));
      $('discord-webhook-preview').textContent = `Saved: ${s.discord_webhook_preview}`;
    } else {
      hideEl($('discord-webhook-badge'));
      $('discord-webhook-preview').textContent = 'Create in Discord: Channel Settings → Integrations → Webhooks.';
    }
    if (s.discord_admin_webhook_set) {
      showEl($('discord-admin-webhook-badge'));
      $('discord-admin-webhook-preview').textContent = `Saved: ${s.discord_admin_webhook_preview}`;
    } else {
      hideEl($('discord-admin-webhook-badge'));
      $('discord-admin-webhook-preview').textContent = 'Notifies you privately for pending gifts, login alerts, and sensitive changes.';
    }
    if (s.discord_announcements_webhook_set) {
      showEl($('discord-announcements-webhook-badge'));
      $('discord-announcements-webhook-preview').textContent = `Saved: ${s.discord_announcements_webhook_preview}`;
    } else {
      hideEl($('discord-announcements-webhook-badge'));
      $('discord-announcements-webhook-preview').textContent = 'Keeps your pinned thermometer channel clean by posting celebrations elsewhere.';
    }
    if (s.discord_bot_token_set) {
      showEl($('discord-bot-token-badge'));
      $('discord-bot-token-preview').textContent = `Saved: ${s.discord_bot_token_preview}`;
    } else {
      hideEl($('discord-bot-token-badge'));
      $('discord-bot-token-preview').textContent = 'Optional — enables native Chip in, I sent it, /fundraiser & thank-you DMs.';
    }

    // ntfy & Gotify
    $('ntfy-url').value = s.ntfy_url || '';
    $('ntfy-token').value = '';
    if (s.ntfy_token_set) showEl($('ntfy-token-badge'));
    else hideEl($('ntfy-token-badge'));
    $('gotify-url').value = s.gotify_url || '';
    $('gotify-token').value = '';
    if (s.gotify_token_set) showEl($('gotify-token-badge'));
    else hideEl($('gotify-token-badge'));

    updatePayoutReauthVisibility();

    const botStatusEl = $('discord-bot-status');
    const botStatus = s.discord_bot_status || {};
    botStatusEl.classList.remove('bot-status-online', 'bot-status-error');
    if (botStatus.last_error) {
      botStatusEl.textContent = botStatus.last_error;
      botStatusEl.classList.add('bot-status-error');
    } else if (botStatus.connected) {
      botStatusEl.textContent = botStatus.bot_tag ? `Online as ${botStatus.bot_tag}` : 'Online';
      botStatusEl.classList.add('bot-status-online');
    } else if (botStatus.configured) {
      botStatusEl.textContent = 'Configured';
    } else {
      botStatusEl.textContent = 'Not configured';
    }

    const activeMode = s.discord_active_mode || 'none';
    const activeMsgId = activeMode === 'bot' ? s.discord_bot_message_id : s.discord_pinned_message_id;
    const modeLabel = activeMode === 'bot' ? 'Bot' : activeMode === 'webhook' ? 'Webhook' : '';
    $('discord-pinned-status').textContent = activeMsgId
      ? `${modeLabel} message #${activeMsgId.slice(-6)}`
      : modeLabel
        ? `${modeLabel} ready (not posted yet)`
        : 'Not posted yet';
    $('discord-auto-update').checked = s.discord_auto_update_pinned !== false;
    $('discord-pin-message').checked = Boolean(s.discord_pin_message);
    $('discord-dm-on-approve').checked = Boolean(s.discord_dm_on_approve);
    $('discord-supporter-role-enabled').checked = Boolean(s.discord_supporter_role_enabled);
    $('discord-notify-donations').checked = Boolean(s.discord_notify_donations);
    $('discord-notify-milestones').checked = s.discord_notify_milestones !== false;
    refreshDiscordImagePreview(true);
    renderDiscordMessagePreview();

    // Appearance & Security
    $('setting-title').value = s.app_title || '';
    $('setting-subtitle').value = s.app_subtitle || '';
    setSegmentGroupValue('active-year-mode-group', s.active_year_mode === 'manual' ? 'manual' : 'auto');
    $('setting-year').value = s.active_year || new Date().getFullYear();
    $('setting-year').disabled = s.active_year_mode !== 'manual';
    $('setting-timezone').value = s.timezone || '';
    $('setting-currency-symbol').value = s.currency_symbol || '$';
    $('setting-show-breakdown').checked = Boolean(s.show_breakdown);
    $('setting-show-milestones').checked = s.show_milestones !== false;
    applyPortalThermometerToDom(s.portal_thermometer || {});

    state.milestonesMode = s.milestones_mode === 'custom' ? 'custom' : 'auto';
    state.autoMilestones = Array.isArray(s.auto_milestones) ? s.auto_milestones.map((m) => ({ ...m })) : [];
    state.customMilestones = Array.isArray(s.milestones) ? s.milestones.map((m) => ({ ...m })) : [];
    renderMilestonesEditor();
  }

  function readCustomMilestonesFromDom() {
    const rows = document.querySelectorAll('#milestones-editor-rows .milestone-editor-row');
    const items = [];
    rows.forEach((row) => {
      const percent = Number(row.querySelector('.milestone-percent-input')?.value);
      const label = String(row.querySelector('.milestone-label-input')?.value || '').trim();
      items.push({ percent: Number.isFinite(percent) ? percent : 0, label });
    });
    return items;
  }

  function renderMilestonesEditor() {
    const sym = state.adminOverview?.wallos?.currency_symbol || state.dashboard?.currency_symbol || '$';
    const yearlyTarget = Number(state.adminOverview?.wallos?.yearly_target ?? state.dashboard?.yearly_target ?? 0);

    document.querySelectorAll('#milestones-mode-group .segment-btn').forEach((btn) => {
      const active = btn.dataset.mode === state.milestonesMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });

    if (state.milestonesMode === 'custom') {
      hideEl($('milestones-auto-panel'));
      showEl($('milestones-custom-panel'));
    } else {
      showEl($('milestones-auto-panel'));
      hideEl($('milestones-custom-panel'));
    }

    const previewEl = $('milestones-auto-preview');
    if (state.autoMilestones.length === 0) {
      previewEl.innerHTML = '<li class="muted-note">No auto milestones available yet.</li>';
    } else {
      previewEl.innerHTML = state.autoMilestones
        .map((m) => {
          const amt = yearlyTarget > 0 ? (yearlyTarget * m.percent) / 100 : 0;
          return `
            <li>
              <span>${escapeHtml(m.label)}</span>
              <span class="milestone-preview-pct">${Number(m.percent)}%${amt ? ` · ${formatMoneyHtml(amt, sym)}` : ''}</span>
            </li>
          `;
        })
        .join('');
    }

    const rowsEl = $('milestones-editor-rows');
    rowsEl.innerHTML = state.customMilestones
      .map(
        (m, idx) => `
          <div class="milestone-editor-row" data-index="${idx}">
            <input class="milestone-percent-input" type="number" min="1" max="200" step="1" value="${escapeHtml(m.percent)}" aria-label="Milestone percentage" placeholder="%" />
            <input class="milestone-label-input" type="text" maxlength="60" value="${escapeHtml(m.label)}" aria-label="Milestone label" placeholder="Milestone label" />
            <button class="btn btn-danger-ghost remove-milestone-btn" data-index="${idx}" type="button" aria-label="Remove milestone">✕</button>
          </div>
        `
      )
      .join('');
  }

  function readPerksFromDom() {
    const rows = document.querySelectorAll('#perks-editor-rows .perk-editor-row');
    const items = [];
    rows.forEach((row) => {
      const amountRaw = row.querySelector('.perk-amount-input')?.value;
      const amount = Number(amountRaw);
      const title = String(row.querySelector('.perk-title-input')?.value || '').trim();
      const description = String(row.querySelector('.perk-desc-input')?.value || '').trim();
      items.push({
        amount: amountRaw !== '' && Number.isFinite(amount) ? amount : '',
        title,
        description
      });
    });
    return items;
  }

  function renderPerksEditor() {
    const rowsEl = $('perks-editor-rows');
    if (!rowsEl) return;
    if (state.perks.length === 0) {
      rowsEl.innerHTML = '<p class="help-text">No unlock tiers added yet. Click <b>Add unlock tier</b> or <b>Load example tiers</b>.</p>';
      return;
    }
    rowsEl.innerHTML = state.perks
      .map(
        (p, idx) => `
          <div class="perk-editor-row" data-index="${idx}">
            <input class="perk-amount-input" type="number" min="1" max="100000" step="0.01" value="${escapeHtml(p.amount)}" aria-label="Unlock amount" placeholder="$25" />
            <input class="perk-title-input" type="text" maxlength="60" value="${escapeHtml(p.title)}" aria-label="Perk title" placeholder="Extra Emby streams" />
            <input class="perk-desc-input" type="text" maxlength="180" value="${escapeHtml(p.description || '')}" aria-label="Perk description" placeholder="Optional details (e.g. 4 concurrent streams)" />
            <button class="btn btn-danger-ghost remove-perk-btn" data-index="${idx}" type="button" aria-label="Remove tier">✕</button>
          </div>
        `
      )
      .join('');
  }

  function resetDonationForm() {
    $('editing-donation-id').value = '';
    $('donor-name').value = '';
    $('donation-amount').value = '';
    $('donation-date').value = getLocalTodayIso();
    $('donation-year-override').value = '';
    $('donation-method').value = '';
    $('donation-note').value = '';
    $('donation-anon').checked = false;
    $('donation-recurring').checked = false;
    $('donation-submit-btn').textContent = 'Add donation';
    hideEl($('donation-cancel-btn'));
  }

  function populateDonationFormForEdit(item) {
    $('editing-donation-id').value = String(item.id);
    $('donor-name').value = item.donor_name;
    $('donation-amount').value = item.amount;
    $('donation-date').value = item.donated_at;
    $('donation-year-override').value = item.year;
    $('donation-method').value = item.payment_method || '';
    $('donation-note').value = item.note || '';
    $('donation-anon').checked = Boolean(item.is_anonymous_public);
    $('donation-recurring').checked = Boolean(item.is_recurring);
    $('donation-submit-btn').textContent = item.status === 'pending' ? 'Save pending edits' : 'Save changes';
    showEl($('donation-cancel-btn'));
    $('donor-name').focus();
  }

  async function loadAuditLog() {
    const el = $('audit-log-list');
    if (!el) return;
    try {
      const res = await api('/api/admin/audit?limit=40');
      const logs = res.logs || [];
      if (logs.length === 0) {
        el.innerHTML = '<p class="muted-note">No audit events recorded yet.</p>';
        return;
      }
      el.innerHTML = logs
        .map(
          (log) => `
            <div class="audit-row">
              <div>
                <strong>${escapeHtml(log.action)}</strong>
                <span class="pill">${escapeHtml(log.actor)}</span>
                ${log.ip ? `<span class="muted-note">${escapeHtml(log.ip)}</span>` : ''}
              </div>
              <span class="muted-note">${escapeHtml(log.created_at)}</span>
            </div>
          `
        )
        .join('');
    } catch {
      el.innerHTML = '<p class="error-text">Unable to load audit log.</p>';
    }
  }

  function bindEvents() {
    document.addEventListener('keydown', trapFocusInModal);

    $('retry-load-btn')?.addEventListener('click', () => {
      init();
    });

    $('year-select').addEventListener('change', (e) => {
      loadDashboard(Number(e.target.value)).catch((err) => showToast(err.message, true));
    });

    $('admin-year-select')?.addEventListener('change', (e) => {
      state.adminYear = Number(e.target.value);
      loadAdminOverview(state.adminYear);
    });

    $('theme-toggle-btn')?.addEventListener('click', () => {
      const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem('hs-theme', next);
      } catch {
        // Ignore storage errors
      }
    });

    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        try {
          if (!localStorage.getItem('hs-theme')) {
            document.documentElement.dataset.theme = e.matches ? 'dark' : 'light';
          }
        } catch {
          // Ignore
        }
      });
    }

    // Donate Modal triggers
    $('open-donate-btn').addEventListener('click', () => openDonateModal());
    $('hero-donate-btn').addEventListener('click', () => openDonateModal());
    $('close-donate-btn').addEventListener('click', closeDonateModal);
    $('donate-backdrop').addEventListener('click', (e) => {
      if (e.target === $('donate-backdrop')) closeDonateModal();
    });

    $('breakdown-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('.sponsor-btn');
      if (!btn) return;
      const amount = Number(btn.dataset.sponsorAmount);
      const name = btn.dataset.sponsorName || '';
      openDonateModal({ amount, note: name ? `Covering ${name}` : '' });
    });

    $('perks-grid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.perk-unlock-btn');
      if (!btn) return;
      const amount = Number(btn.dataset.perkAmount);
      const title = btn.dataset.perkTitle || '';
      openDonateModal({ amount, note: title ? `Unlock: ${title}` : '' });
    });

    $('donate-preset-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('.preset-chip');
      if (!chip) return;
      const amt = Number(chip.dataset.preset);
      $('donate-amount').value = amt.toFixed(2);
      document.querySelectorAll('#donate-preset-chips .preset-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      updateDonatePerksHint();
      refreshDonateQr();
    });

    $('donate-use-fair-share-btn').addEventListener('click', () => {
      const fs = state.dashboard?.fair_share;
      if (!fs) return;
      $('donate-amount').value = fs.yearly_per_user.toFixed(2);
      document.querySelectorAll('#donate-preset-chips .preset-chip').forEach((c) => c.classList.remove('active'));
      updateDonatePerksHint();
      refreshDonateQr();
    });

    $('donate-amount').addEventListener('input', () => {
      document.querySelectorAll('#donate-preset-chips .preset-chip').forEach((c) => c.classList.remove('active'));
      updateDonatePerksHint();
      scheduleDonateQrRefresh();
    });

    $('pledge-note').addEventListener('input', scheduleDonateQrRefresh);

    $('donate-method-tabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.method-tab');
      if (!tab) return;
      state.donateMethod = tab.dataset.method;
      document.querySelectorAll('#donate-method-tabs .method-tab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      refreshDonateQr();
    });

    $('donate-copy-handle-btn').addEventListener('click', async () => {
      const btn = $('donate-copy-handle-btn');
      const val = btn.dataset.copy || $('donate-handle-label').textContent;
      try {
        await navigator.clipboard.writeText(val);
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => {
          btn.textContent = orig;
        }, 1400);
      } catch {
        showToast('Clipboard unavailable — please copy manually', true);
      }
    });

    $('pledge-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('pledge-form-msg');
      hideEl(msgEl);
      const amt = Number($('donate-amount').value);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 1000000) {
        showFormMsg(msgEl, 'Please enter a valid positive donation amount above.', true);
        $('donate-amount').focus();
        return;
      }

      const selectedMethodObj = (state.dashboard?.payment_methods || []).find((m) => m.id === state.donateMethod);
      await withBusy($('pledge-submit-btn'), async () => {
        try {
          const res = await api('/api/pledges', {
            method: 'POST',
            body: JSON.stringify({
              donor_name: $('pledge-name').value.trim(),
              amount: amt,
              payment_method: selectedMethodObj ? selectedMethodObj.label : state.donateMethod || '',
              note: $('pledge-note').value.trim(),
              is_anonymous_public: $('pledge-anon').checked,
              is_recurring: $('pledge-recurring').checked,
              website: $('pledge-website')?.value || ''
            })
          });
          showFormMsg(msgEl, res.message || 'Submitted! Waiting for admin confirmation.');
          $('pledge-name').value = '';
          $('pledge-note').value = '';
          $('pledge-anon').checked = false;
          $('pledge-recurring').checked = false;
          if (state.authenticated) {
            await loadAuthStatus();
          }
        } catch (err) {
          showFormMsg(msgEl, err.message, true);
        }
      });
    });

    // Admin Modal triggers
    $('open-admin-btn').addEventListener('click', openAdminModal);
    $('banner-open-admin').addEventListener('click', openAdminModal);
    $('close-admin-btn').addEventListener('click', closeAdminModal);
    $('admin-backdrop').addEventListener('click', (e) => {
      if (e.target === $('admin-backdrop')) closeAdminModal();
    });

    function activateSubtab(subtabId) {
      const btn = document.querySelector(`.subtab-btn[data-subtab="${subtabId}"]`);
      const pane = $(`subtab-${subtabId}`);
      if (!btn || !pane) return;
      const group = btn.closest('.subtabs')?.dataset?.subtabGroup;
      if (group) {
        document.querySelectorAll(`.subtabs[data-subtab-group="${group}"] .subtab-btn`).forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        document.querySelectorAll(`.subtab-pane[data-subtab-group="${group}"]`).forEach((p) => {
          p.classList.toggle('active', p === pane);
        });
      }
      if (subtabId === 'discord-studio') {
        renderDiscordMessagePreview();
      } else if (subtabId === 'system-security') {
        loadAuditLog();
      }
    }

    function activateAdminTab(tabId, subtabId = '') {
      const btn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
      const pane = $(`tab-${tabId}`);
      if (!btn || !pane) return;
      document.querySelectorAll('.tab-btn').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p === pane));

      if (subtabId) {
        activateSubtab(subtabId);
      } else if (tabId === 'discord') {
        renderDiscordMessagePreview();
      } else if (tabId === 'system') {
        const secPane = $('subtab-system-security');
        if (secPane?.classList.contains('active')) {
          loadAuditLog();
        }
      }
    }

    // Tabs (with ARIA updates)
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activateAdminTab(btn.dataset.tab);
      });
    });

    // Sub-tabs (with ARIA updates)
    document.querySelectorAll('.subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activateSubtab(btn.dataset.subtab);
      });
    });

    // Cross-tab jump links (setup checklist & inline contextual links)
    $('admin-content')?.addEventListener('click', (e) => {
      const jump = e.target.closest('[data-jump-tab]');
      if (!jump) return;
      activateAdminTab(jump.dataset.jumpTab, jump.dataset.jumpSubtab || '');
    });

    // First-run Setup / Legacy PIN Upgrade
    $('admin-setup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('setup-error');
      hideEl(errEl);
      const pw = $('setup-password').value;
      const confirmPw = $('setup-password-confirm').value;
      if (pw !== confirmPw) {
        showFormMsg(errEl, 'Passwords do not match', true);
        return;
      }
      const authVal = $('setup-auth-input').value.trim();
      const payload = {
        username: $('setup-username').value.trim(),
        password: pw,
        setup_token: authVal,
        legacy_pin: state.legacyUpgradeRequired ? authVal : undefined
      };

      await withBusy($('setup-submit-btn'), async () => {
        try {
          const res = await api('/api/auth/setup', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          $('setup-auth-input').value = '';
          $('setup-password').value = '';
          $('setup-password-confirm').value = '';
          state.authenticated = true;
          state.username = res.username;
          state.setupRequired = false;
          state.legacyUpgradeRequired = false;
          state.pendingCount = Number(res.pending_count || 0);
          updateAuthUI();
          showToast('Admin account created and signed in!');
          openAdminModal();
        } catch (err) {
          showFormMsg(errEl, err.message, true);
        }
      });
    });

    // Login
    $('admin-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideEl($('login-error'));
      await withBusy($('login-submit-btn'), async () => {
        try {
          const res = await api('/api/auth/login', {
            method: 'POST',
            body: JSON.stringify({
              username: $('login-username').value.trim(),
              password: $('login-password').value
            })
          });
          $('login-password').value = '';
          state.authenticated = true;
          state.username = res.username;
          state.setupRequired = false;
          state.legacyUpgradeRequired = false;
          state.pendingCount = Number(res.pending_count || 0);
          updateAuthUI();
          openAdminModal();
        } catch (err) {
          showFormMsg($('login-error'), err.message, true);
        }
      });
    });

    // Logout & Logout-all
    $('admin-logout-btn').addEventListener('click', async () => {
      try {
        await api('/api/auth/logout', { method: 'POST' });
        state.authenticated = false;
        state.username = null;
        state.pendingCount = 0;
        updateAuthUI();
        closeAdminModal();
        showToast('Signed out');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('admin-logout-all-btn')?.addEventListener('click', async () => {
      if (!window.confirm('Sign out every browser and device currently logged into Admin?')) return;
      try {
        await api('/api/auth/logout-all', { method: 'POST' });
        state.authenticated = false;
        state.username = null;
        state.pendingCount = 0;
        updateAuthUI();
        closeAdminModal();
        showToast('All admin sessions revoked');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Pending pledge edit / approve / approve silently / dismiss
    $('pending-pledges-list').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('.edit-pending-btn');
      const approveBtn = e.target.closest('.approve-pledge-btn');
      const silentBtn = e.target.closest('.approve-silent-btn');
      const delBtn = e.target.closest('.delete-donation-btn');

      if (editBtn) {
        const id = Number(editBtn.dataset.id);
        const item = state.adminOverview?.pending_donations?.find((d) => d.id === id);
        if (item) populateDonationFormForEdit(item);
      } else if (approveBtn || silentBtn) {
        const btn = approveBtn || silentBtn;
        const id = Number(btn.dataset.id);
        const silent = Boolean(silentBtn);
        await withBusy(btn, async () => {
          try {
            await api(`/api/admin/donations/${id}/approve`, {
              method: 'POST',
              body: JSON.stringify({ silent })
            });
            showToast(silent ? 'Pledge approved silently!' : 'Pledge approved!');
            await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
          } catch (err) {
            showToast(err.message, true);
            await loadAdminOverview(state.adminYear);
          }
        });
      } else if (delBtn) {
        if (!window.confirm('Dismiss and permanently delete this pending pledge?')) return;
        const id = Number(delBtn.dataset.id);
        await withBusy(delBtn, async () => {
          try {
            await api(`/api/admin/donations/${id}`, { method: 'DELETE' });
            showToast('Pending pledge dismissed');
            await loadAdminOverview(state.adminYear);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }
    });

    // Add / Edit donation
    $('donation-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('donation-form-msg');
      hideEl(msgEl);
      const editId = $('editing-donation-id').value;
      const dateVal = $('donation-date').value;
      const yearOverrideRaw = $('donation-year-override').value.trim();
      const targetYear = yearOverrideRaw ? Number(yearOverrideRaw) : Number(dateVal.slice(0, 4));
      const payload = {
        donor_name: $('donor-name').value.trim(),
        amount: Number($('donation-amount').value),
        donated_at: dateVal,
        year: targetYear,
        payment_method: $('donation-method').value.trim(),
        note: $('donation-note').value.trim(),
        is_anonymous_public: $('donation-anon').checked,
        is_recurring: $('donation-recurring').checked
      };

      await withBusy($('donation-submit-btn'), async () => {
        try {
          if (editId) {
            await api(`/api/admin/donations/${editId}`, {
              method: 'PUT',
              body: JSON.stringify(payload)
            });
            showFormMsg(msgEl, 'Donation updated!');
          } else {
            await api('/api/admin/donations', {
              method: 'POST',
              body: JSON.stringify(payload)
            });
            showFormMsg(msgEl, 'Donation added!');
          }
          resetDonationForm();
          state.adminYear = payload.year;
          await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
        } catch (err) {
          showFormMsg(msgEl, err.message, true);
        }
      });
    });

    $('donation-cancel-btn').addEventListener('click', resetDonationForm);

    // Table Edit/Delete delegation
    $('admin-donations-tbody').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('.edit-donation-btn');
      const delBtn = e.target.closest('.delete-donation-btn');

      if (editBtn) {
        const id = Number(editBtn.dataset.id);
        const item = state.adminOverview?.donations?.find((d) => d.id === id);
        if (item) populateDonationFormForEdit(item);
      } else if (delBtn) {
        if (!window.confirm('Permanently delete this donation record?')) return;
        const id = Number(delBtn.dataset.id);
        await withBusy(delBtn, async () => {
          try {
            await api(`/api/admin/donations/${id}`, { method: 'DELETE' });
            showToast('Donation deleted');
            await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }
    });

    // Freeze / Unfreeze year target snapshot
    $('freeze-year-btn')?.addEventListener('click', async () => {
      const yr = state.adminYear || state.selectedYear;
      try {
        await api(`/api/admin/years/${yr}/freeze`, { method: 'POST', body: JSON.stringify({}) });
        showToast(`Frozen ${yr} goal target!`);
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(yr)]);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('unfreeze-year-btn')?.addEventListener('click', async () => {
      const yr = state.adminYear || state.selectedYear;
      if (!window.confirm(`Unfreeze ${yr} so it syncs dynamically from Wallos again?`)) return;
      try {
        await api(`/api/admin/years/${yr}/freeze`, { method: 'DELETE' });
        showToast(`Unfroze ${yr} target`);
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(yr)]);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Perk fulfillment checkboxes
    $('perk-fulfillment-list')?.addEventListener('change', async (e) => {
      const cb = e.target.closest('.perk-fulfill-checkbox');
      if (!cb) return;
      try {
        await api('/api/admin/perks/fulfillment', {
          method: 'PUT',
          body: JSON.stringify({
            year: state.adminYear || state.selectedYear,
            donor_name: cb.dataset.donor,
            perk_title: cb.dataset.perk,
            fulfilled: cb.checked
          })
        });
        const allBoxes = Array.from(document.querySelectorAll('#perk-fulfillment-list .perk-fulfill-checkbox'));
        const doneCount = allBoxes.filter((el) => el.checked).length;
        const countEl = $('perk-fulfillment-count');
        if (countEl) countEl.textContent = `${doneCount}/${allBoxes.length} fulfilled`;
        showToast(cb.checked ? 'Marked perk fulfilled' : 'Marked perk unfulfilled');
      } catch (err) {
        cb.checked = !cb.checked;
        showToast(err.message, true);
      }
    });

    // Supporter perks editor interactions
    $('add-perk-btn')?.addEventListener('click', () => {
      state.perks = readPerksFromDom();
      const lastAmt = state.perks.length ? Number(state.perks[state.perks.length - 1].amount) || 0 : 0;
      const nextAmt = lastAmt > 0 ? lastAmt + 25 : 25;
      state.perks.push({ amount: nextAmt, title: '', description: '' });
      renderPerksEditor();
      renderDiscordMessagePreview();
      const inputs = document.querySelectorAll('#perks-editor-rows .perk-title-input');
      if (inputs.length) inputs[inputs.length - 1].focus();
    });

    $('load-example-perks-btn')?.addEventListener('click', () => {
      state.perks = [
        { amount: 25, title: 'Extra Emby Streams', description: 'Up to 4 concurrent streams + priority transcoding' },
        { amount: 50, title: 'IPTV + Request Priority', description: 'Live IPTV channels & priority media requests' }
      ];
      renderPerksEditor();
      renderDiscordMessagePreview();
    });

    $('perks-editor-rows')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.remove-perk-btn');
      if (!btn) return;
      state.perks = readPerksFromDom();
      const idx = Number(btn.dataset.index);
      state.perks.splice(idx, 1);
      renderPerksEditor();
      renderDiscordMessagePreview();
    });

    ['perks-enabled', 'perks-title', 'perks-intro', 'perks-editor-rows'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', renderDiscordMessagePreview);
      el.addEventListener('change', renderDiscordMessagePreview);
    });

    // Goals & Perks save & sync
    $('goals-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('goals-form-msg');
      hideEl(msgEl);
      let settingsSaved = false;
      try {
        const yearMode = getSegmentGroupValue('active-year-mode-group', 'auto');
        const payload = {
          active_year_mode: yearMode,
          active_year: Number($('setting-year').value),
          wallos_url: $('wallos-url').value.trim(),
          wallos_api_key: $('wallos-api-key').value.trim() || undefined,
          wallos_category_filter: $('wallos-category-filter').value.trim(),
          target_override: $('target-override').value.trim(),
          show_milestones: $('setting-show-milestones').checked,
          milestones_mode: state.milestonesMode,
          stretch_goal_enabled: $('stretch-goal-enabled').checked,
          stretch_goal_label: $('stretch-goal-label').value.trim(),
          stretch_goal_amount: $('stretch-goal-amount').value.trim(),
          fair_share_users: $('fair-share-users').value.trim(),
          perks_enabled: $('perks-enabled').checked,
          perks_title: $('perks-title').value.trim(),
          perks_intro: $('perks-intro').value.trim(),
          perks: readPerksFromDom()
        };
        if (state.milestonesMode === 'custom') {
          payload.milestones = readCustomMilestonesFromDom();
        }
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify(payload)
        });
        settingsSaved = true;

        if ($('wallos-url').value.trim()) {
          await api('/api/admin/wallos/sync', {
            method: 'POST',
            body: JSON.stringify({ year: state.adminYear || state.selectedYear })
          });
        }
        showFormMsg(msgEl, 'Goals & perks settings saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
        if (settingsSaved) {
          await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
        } else {
          await loadAdminOverview(state.adminYear);
        }
      }
    });

    $('rollover-btn').addEventListener('click', async () => {
      const msgEl = $('rollover-msg');
      hideEl(msgEl);
      try {
        const res = await api('/api/admin/rollover', {
          method: 'POST',
          body: JSON.stringify({ from_year: state.adminYear || state.selectedYear })
        });
        showFormMsg(msgEl, `Rolled over surplus to ${res.to_year}!`);
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('test-wallos-btn').addEventListener('click', async () => {
      const msgEl = $('goals-form-msg');
      hideEl(msgEl);
      await withBusy($('test-wallos-btn'), async () => {
        try {
          const res = await api('/api/admin/wallos/sync', {
            method: 'POST',
            body: JSON.stringify({
              test_only: true,
              year: state.adminYear || state.selectedYear,
              wallos_url: $('wallos-url').value.trim(),
              wallos_api_key: $('wallos-api-key').value.trim() || undefined,
              wallos_category_filter: $('wallos-category-filter').value.trim()
            })
          });
          const p = res.preview;
          showFormMsg(
            msgEl,
            `Connected! Found ${p.subscriptions.length} active subscription(s) totaling ${formatMoney(p.yearly_target, p.currency_symbol)}/yr.`
          );
        } catch (err) {
          showFormMsg(msgEl, `Connection failed: ${err.message}`, true);
        }
      });
    });

    $('clear-wallos-key-btn').addEventListener('click', async () => {
      if (!window.confirm('Clear the saved Wallos API key?')) return;
      const msgEl = $('goals-form-msg');
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({ clear_wallos_api_key: true })
        });
        showFormMsg(msgEl, 'Wallos API key cleared.');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // Discord elements toggles & live preview
    $('discord-elements-all-btn')?.addEventListener('click', () => {
      applyDiscordElementsToDom(DISCORD_ELEMENT_DEFAULTS);
      renderDiscordMessagePreview();
    });

    $('discord-elements-compact-btn')?.addEventListener('click', () => {
      applyDiscordElementsToDom({
        progress_bar: false,
        raised_summary: false,
        stretch_goal: false,
        portal_link: true,
        milestones: false,
        leaderboard: false,
        payment_links: false,
        fair_share: false,
        thermometer_image: true,
        perks: false,
        footer: true,
        bot_buttons: true
      });
      renderDiscordMessagePreview();
    });

    $('discord-elements-grid')?.addEventListener('change', renderDiscordMessagePreview);
    [
      'discord-contribute-note',
      'public-base-url',
      'setting-payments-enabled',
      'pay-venmo',
      'pay-paypal',
      'pay-cashapp',
      'pay-zelle',
      'pay-apple-cash',
      'pay-custom-label',
      'pay-custom-url',
      'discord-bot-token',
      'discord-channel-id'
    ].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => {
        renderDiscordMessagePreview();
        updatePayoutReauthVisibility();
      });
      el.addEventListener('change', () => {
        renderDiscordMessagePreview();
        updatePayoutReauthVisibility();
      });
    });

    ['discord-img-layout-group', 'discord-img-theme-group', 'discord-img-accent-group'].forEach((groupId) => {
      $(groupId)?.addEventListener('click', (e) => {
        const btn = e.target.closest('.segment-btn');
        if (!btn) return;
        setSegmentGroupValue(groupId, btn.dataset.value);
        refreshDiscordImagePreview(true);
      });
    });
    $('discord-img-options-grid')?.addEventListener('change', () => refreshDiscordImagePreview(false));

    ['portal-thermo-layout-group', 'portal-thermo-accent-group'].forEach((groupId) => {
      $(groupId)?.addEventListener('click', (e) => {
        const btn = e.target.closest('.segment-btn');
        if (!btn) return;
        setSegmentGroupValue(groupId, btn.dataset.value);
      });
    });

    $('active-year-mode-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.segment-btn');
      if (!btn) return;
      setSegmentGroupValue('active-year-mode-group', btn.dataset.value);
      $('setting-year').disabled = btn.dataset.value !== 'manual';
    });

    // Payments form (payout handles, presets & Ko-fi webhook)
    $('payments-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('payments-form-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({
            payments_enabled: $('setting-payments-enabled').checked,
            venmo_handle: $('pay-venmo').value.trim(),
            paypal_handle: $('pay-paypal').value.trim(),
            cashapp_handle: $('pay-cashapp').value.trim(),
            zelle_handle: $('pay-zelle').value.trim(),
            apple_cash_handle: $('pay-apple-cash').value.trim(),
            custom_payment_label: $('pay-custom-label').value.trim(),
            custom_payment_url: $('pay-custom-url').value.trim(),
            preset_amounts: $('pay-presets').value.trim(),
            current_password: $('payout-current-password')?.value || undefined,
            kofi_verification_token: $('kofi-token').value.trim() || undefined
          })
        });
        if ($('payout-current-password')) $('payout-current-password').value = '';
        showFormMsg(msgEl, 'Payment settings saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        if (err.data?.requires_password) {
          showEl($('payout-reauth-row'));
          $('payout-current-password')?.focus();
        }
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('clear-kofi-token-btn').addEventListener('click', async () => {
      if (!window.confirm('Clear the saved Ko-fi verification token?')) return;
      const msgEl = $('payments-form-msg');
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({ clear_kofi_token: true })
        });
        showFormMsg(msgEl, 'Ko-fi token cleared.');
        await loadAdminOverview(state.adminYear);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // Discord & Push Alerts form
    $('discord-alerts-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('discord-alerts-form-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({
            discord_elements: readDiscordElementsFromDom(),
            discord_image_config: readDiscordImageConfigFromDom(),
            discord_contribute_note: $('discord-contribute-note').value.trim(),
            discord_webhook_url: $('discord-webhook-url').value.trim() || undefined,
            discord_admin_webhook_url: $('discord-admin-webhook-url').value.trim() || undefined,
            discord_announcements_webhook_url: $('discord-announcements-webhook-url').value.trim() || undefined,
            discord_bot_token: $('discord-bot-token').value.trim() || undefined,
            discord_channel_id: $('discord-channel-id').value.trim(),
            discord_guild_id: $('discord-guild-id').value.trim(),
            discord_supporter_role_id: $('discord-supporter-role-id').value.trim(),
            discord_supporter_min_amount: $('discord-supporter-min-amount').value.trim(),
            discord_auto_update_pinned: $('discord-auto-update').checked,
            discord_pin_message: $('discord-pin-message').checked,
            discord_dm_on_approve: $('discord-dm-on-approve').checked,
            discord_supporter_role_enabled: $('discord-supporter-role-enabled').checked,
            discord_notify_donations: $('discord-notify-donations').checked,
            discord_notify_milestones: $('discord-notify-milestones').checked,
            ntfy_url: $('ntfy-url').value.trim(),
            ntfy_token: $('ntfy-token').value.trim() || undefined,
            gotify_url: $('gotify-url').value.trim(),
            gotify_token: $('gotify-token').value.trim() || undefined
          })
        });
        showFormMsg(msgEl, 'Discord & alert settings saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('discord-sync-btn').addEventListener('click', async () => {
      const msgEl = $('discord-action-msg');
      hideEl(msgEl);
      await withBusy($('discord-sync-btn'), async () => {
        try {
          const res = await api('/api/admin/discord/sync', {
            method: 'POST',
            body: JSON.stringify({ year: state.adminOverview?.settings?.active_year || state.selectedYear, force_new: false })
          });
          const modeTag = res.mode === 'bot' ? ' via Bot' : ' via Webhook';
          showFormMsg(msgEl, `Discord thermometer ${res.action}${modeTag} (message #${String(res.message_id || '').slice(-6)})!`);
          await loadAdminOverview(state.adminYear);
        } catch (err) {
          showFormMsg(msgEl, err.message, true);
        }
      });
    });

    $('discord-new-msg-btn').addEventListener('click', async () => {
      const msgEl = $('discord-action-msg');
      hideEl(msgEl);
      await withBusy($('discord-new-msg-btn'), async () => {
        try {
          const res = await api('/api/admin/discord/sync', {
            method: 'POST',
            body: JSON.stringify({ year: state.adminOverview?.settings?.active_year || state.selectedYear, force_new: true })
          });
          const modeTag = res.mode === 'bot' ? ' via Bot' : ' via Webhook';
          showFormMsg(msgEl, `Posted fresh thermometer message${modeTag} (#${String(res.message_id || '').slice(-6)})!`);
          await loadAdminOverview(state.adminYear);
        } catch (err) {
          showFormMsg(msgEl, err.message, true);
        }
      });
    });

    $('discord-test-bot-btn').addEventListener('click', async () => {
      const msgEl = $('discord-action-msg');
      hideEl(msgEl);
      try {
        const res = await api('/api/admin/discord/test', {
          method: 'POST',
          body: JSON.stringify({
            target: 'bot',
            bot_token: $('discord-bot-token').value.trim() || undefined,
            channel_id: $('discord-channel-id').value.trim() || undefined
          })
        });
        showFormMsg(msgEl, `Bot connected as ${res.bot_user} and posted test embed!`);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('clear-discord-bot-btn').addEventListener('click', async () => {
      if (!window.confirm('Clear Discord Bot token and disconnect the bot?')) return;
      const msgEl = $('discord-action-msg');
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({ clear_discord_bot: true })
        });
        showFormMsg(msgEl, 'Discord Bot settings cleared.');
        await loadAdminOverview(state.adminYear);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('discord-test-btn').addEventListener('click', async () => {
      const msgEl = $('discord-action-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/discord/test', {
          method: 'POST',
          body: JSON.stringify({
            target: 'public',
            webhook_url: $('discord-webhook-url').value.trim() || undefined
          })
        });
        showFormMsg(msgEl, 'Test embed sent to public Discord channel!');
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('discord-test-admin-btn').addEventListener('click', async () => {
      const msgEl = $('discord-action-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/discord/test', {
          method: 'POST',
          body: JSON.stringify({
            target: 'admin',
            webhook_url: $('discord-admin-webhook-url').value.trim() || undefined
          })
        });
        showFormMsg(msgEl, 'Test embed sent to Admin Discord channel!');
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('clear-public-webhook-btn')?.addEventListener('click', async () => {
      if (!window.confirm('Clear the public Discord webhook URL?')) return;
      const msgEl = $('discord-action-msg');
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({ clear_discord_webhook: true })
        });
        showFormMsg(msgEl, 'Public Discord webhook cleared.');
        await loadAdminOverview(state.adminYear);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    $('clear-admin-webhook-btn')?.addEventListener('click', async () => {
      if (!window.confirm('Clear the Admin alerts Discord webhook URL?')) return;
      const msgEl = $('discord-action-msg');
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({ clear_discord_admin_webhook: true })
        });
        showFormMsg(msgEl, 'Admin Discord webhook cleared.');
        await loadAdminOverview(state.adminYear);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // Milestones editor
    document.querySelectorAll('#milestones-mode-group .segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.milestonesMode === 'custom') {
          state.customMilestones = readCustomMilestonesFromDom();
        }
        state.milestonesMode = btn.dataset.mode === 'custom' ? 'custom' : 'auto';
        renderMilestonesEditor();
      });
    });

    $('copy-auto-milestones-btn').addEventListener('click', () => {
      state.customMilestones = state.autoMilestones.map((m) => ({ ...m }));
      state.milestonesMode = 'custom';
      renderMilestonesEditor();
    });

    $('reset-milestones-from-auto-btn').addEventListener('click', () => {
      state.customMilestones = state.autoMilestones.map((m) => ({ ...m }));
      renderMilestonesEditor();
    });

    $('add-milestone-btn').addEventListener('click', () => {
      state.customMilestones = readCustomMilestonesFromDom();
      const lastPct = state.customMilestones.length
        ? Number(state.customMilestones[state.customMilestones.length - 1].percent) || 0
        : 0;
      const nextPct = Math.min(100, lastPct + 25) || 25;
      state.customMilestones.push({ percent: nextPct, label: '' });
      renderMilestonesEditor();
      const inputs = document.querySelectorAll('#milestones-editor-rows .milestone-label-input');
      if (inputs.length) inputs[inputs.length - 1].focus();
    });

    $('milestones-editor-rows').addEventListener('click', (e) => {
      const btn = e.target.closest('.remove-milestone-btn');
      if (!btn) return;
      state.customMilestones = readCustomMilestonesFromDom();
      const idx = Number(btn.dataset.index);
      state.customMilestones.splice(idx, 1);
      renderMilestonesEditor();
    });

    // Appearance settings
    $('appearance-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('appearance-form-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({
            app_title: $('setting-title').value.trim(),
            app_subtitle: $('setting-subtitle').value.trim(),
            currency_symbol: $('setting-currency-symbol').value.trim(),
            show_breakdown: $('setting-show-breakdown').checked,
            portal_thermometer: readPortalThermometerFromDom()
          })
        });
        showFormMsg(msgEl, 'Appearance settings saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // System deployment & locale settings
    $('system-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('system-form-msg');
      hideEl(msgEl);
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({
            public_base_url: $('public-base-url').value.trim(),
            timezone: $('setting-timezone').value.trim()
          })
        });
        showFormMsg(msgEl, 'System settings saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // Donor Aliases
    $('alias-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/aliases', {
          method: 'POST',
          body: JSON.stringify({
            alias_name: $('alias-raw-name').value.trim(),
            canonical_name: $('alias-canonical-name').value.trim(),
            discord_user_id: $('alias-discord-id').value.trim()
          })
        });
        $('alias-raw-name').value = '';
        $('alias-canonical-name').value = '';
        $('alias-discord-id').value = '';
        showToast('Supporter alias saved!');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('aliases-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('.delete-alias-btn');
      if (!btn) return;
      try {
        await api(`/api/admin/aliases/${Number(btn.dataset.id)}`, { method: 'DELETE' });
        showToast('Alias removed');
        await Promise.all([loadDashboard(state.selectedYear), loadAdminOverview(state.adminYear)]);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Backup button
    $('create-backup-btn')?.addEventListener('click', async () => {
      const msgEl = $('backup-msg');
      hideEl(msgEl);
      await withBusy($('create-backup-btn'), async () => {
        try {
          const res = await api('/api/admin/backup', { method: 'POST', body: JSON.stringify({}) });
          showFormMsg(msgEl, `Saved SQLite backup: ${res.filename}`);
        } catch (err) {
          showFormMsg(msgEl, err.message, true);
        }
      });
    });

    // Change Password form
    $('password-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const msgEl = $('password-form-msg');
      hideEl(msgEl);
      const nextPw = $('pw-new').value;
      if (nextPw !== $('pw-confirm').value) {
        showFormMsg(msgEl, 'New passwords do not match', true);
        return;
      }
      try {
        await api('/api/admin/account/password', {
          method: 'POST',
          body: JSON.stringify({
            current_password: $('pw-current').value,
            new_password: nextPw
          })
        });
        $('pw-current').value = '';
        $('pw-new').value = '';
        $('pw-confirm').value = '';
        showFormMsg(msgEl, 'Password updated and other sessions revoked!');
      } catch (err) {
        showFormMsg(msgEl, err.message, true);
      }
    });

    // Lazy-load audit log when expanded
    $('audit-log-details')?.addEventListener('toggle', (e) => {
      if (e.target.open) loadAuditLog();
    });
  }

  async function init() {
    if (!init._bound) {
      bindEvents();
      init._bound = true;
    }
    try {
      await loadAuthStatus();
      await loadDashboard();
    } catch (err) {
      $('app-subtitle').textContent = 'Connection error';
      $('load-error-text').textContent = err?.message || 'Unable to reach the fundraiser server right now.';
      showEl($('load-error-banner'));
    }
  }

  init();
})();
