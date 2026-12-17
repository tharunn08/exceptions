/* Admin shell: login gate, sidebar, hash router, realtime refresh. Views register in window.AdminViews. */
(function () {
  'use strict';
  const { esc } = ST;
  const A = { views: {}, meta: null, user: null, current: null };
  window.Admin = A;

  const NAV = [
    ['Operations', [['dashboard', 'grid', 'Command center'], ['shipments', 'truck', 'Shipments'], ['orders', 'receipt', 'Orders & WISMO'], ['live-map', 'map', 'Live map'], ['exceptions', 'alert', 'Exception queue', 'exc']]],
    ['Dispatch', [['dispatch', 'zap', 'Dispatch intelligence', 'disp'], ['dispatch-rules', 'sliders', 'Assignment rules'], ['agents', 'bike', 'Delivery agents']]],
    ['Inventory & supply', [['inventory-intel', 'box', 'Inventory intelligence'], ['stockouts', 'alert', 'Stock-out predictions', 'risk'], ['replenishment', 'refresh', 'Smart replenishment'], ['forecasting', 'trend', 'Demand forecasting'],
      ['forecast-accuracy', 'chart', 'Forecast accuracy'], ['suppliers', 'factory', 'Supplier intelligence'], ['purchase-orders', 'clipboard', 'Purchase orders'], ['reconciliation', 'scan', 'Stock reconciliation'], ['abc-xyz', 'layers', 'ABC / XYZ'], ['overstock', 'tag', 'Overstock & dead stock']]],
    ['Planning', [['alerts', 'bell', 'Alerts', 'ops'], ['simulator', 'flask', 'Crisis simulator'], ['copilot', 'help', 'Inventory copilot'], ['reports', 'file', 'Reports']]],
    ['Service', [['returns', 'undo', 'Returns & refunds'], ['support', 'message', 'Complaints']]],
    ['Setup', [['analytics', 'chart', 'Performance'], ['inventory', 'box', 'Stock ledger'], ['integrations', 'plug', 'Integrations'], ['audit', 'shield', 'Audit history']]],
  ];

  function loginScreen(msg) {
    document.getElementById('root').innerHTML = `<div class="login-wrap"><div class="card card-pad login-card">
      <div class="logo" style="margin-bottom:18px"><span class="logo-mark">${ST.icon('box', 18)}</span>ShipTrack<small>Operations</small></div>
      <h2>Sign in to the command center</h2><p class="muted small">Admin and support staff only.</p>
      ${msg ? `<div class="alert alert-warn" style="margin-bottom:12px">${esc(msg)}</div>` : ''}
      <form id="lf" novalidate>${ST.field('email', 'Work email', '<input id="f-email" name="email" type="email" autocomplete="username" required>')}${ST.field('password', 'Password', '<input id="f-password" name="password" type="password" autocomplete="current-password" required>')}
      <div class="alert alert-bad hidden" id="lerr"></div><button class="btn btn-lg btn-block">Sign in</button></form>
      <div class="small muted" style="margin-top:14px">Demo: <span class="mono">admin@shiptrack.demo</span> (admin) · <span class="mono">support@shiptrack.demo</span> (support). <a href="/">Back to store</a></div></div></div>`;
    const f = document.getElementById('lf');
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = document.getElementById('lerr'); err.classList.add('hidden');
      try {
        await ST.busy(f.querySelector('button'), () => ST.post('/api/auth/login', { ...Object.fromEntries(new FormData(f)), portal: 'ADMIN' }));
        await ST.me(true); boot();
      } catch (ex) { err.textContent = ST.errorText(ex); err.classList.remove('hidden'); }
    });
  }

  function shell() {
    document.getElementById('root').innerHTML = `<div class="shell">
      <aside class="sidebar" id="sidebar"><a class="logo" href="#/dashboard"><span class="logo-mark">${ST.icon('box', 18)}</span>ShipTrack<small>Ops</small></a>
        ${NAV.map(([g, items]) => `<div class="side-group">${g}</div>${items.map(([k, ic, label, cnt]) => `<a class="side-link" href="#/${k}" data-nav="${k}">${ST.icon(ic, 16)}${label}${cnt ? `<span class="count hidden" id="cnt-${cnt}"></span>` : ''}</a>`).join('')}`).join('')}
        <div class="side-group">Other apps</div><a class="side-link" href="/" target="_blank" rel="noopener">${ST.icon('store', 16)}Storefront</a><a class="side-link" href="/agent/" target="_blank" rel="noopener">${ST.icon('phone', 16)}Agent app</a>
      </aside>
      <div class="main">
        <div class="appbar"><button class="btn btn-ghost btn-sm menu-btn" id="menu" aria-label="Menu">${ST.icon('menu', 18)}</button><div class="title" id="title">Command center</div>
          <div class="right"><span id="live" class="small muted"></span><span id="bell"></span><span class="small muted">${esc(A.user.name)} · ${ST.badge(A.user.role === 'ADMIN' ? 'APPROVED' : 'INFO', A.user.role === 'ADMIN' ? 'Admin' : 'Support')}</span><button class="btn btn-secondary btn-sm" id="logout">Sign out</button></div></div>
        <div class="content" id="view"></div>
      </div></div>`;
    document.getElementById('logout').addEventListener('click', () => ST.logout('/admin/'));
    document.getElementById('menu').addEventListener('click', () => document.getElementById('sidebar').classList.toggle('open'));
    document.getElementById('sidebar').addEventListener('click', (e) => { if (e.target.closest('a')) document.getElementById('sidebar').classList.remove('open'); });
    ST.mountBell(document.getElementById('bell'));
    ST.liveIndicator(document.getElementById('live'));
  }

  A.isAdmin = () => A.user && A.user.role === 'ADMIN';
  A.setTitle = (t) => { document.getElementById('title').textContent = t; document.title = `${t} · ShipTrack Ops`; };
  A.go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
  A.refresh = () => route(true);

  async function route(silent) {
    const parts = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard').split('/').map(decodeURIComponent);
    const [name, ...args] = parts;
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === name));
    const view = document.getElementById('view');
    const fn = A.views[name];
    if (!fn) { view.innerHTML = ST.emptyState('compass', 'Not found', 'This section does not exist.'); return; }
    A.current = { name, args };
    if (!silent) view.innerHTML = '<div class="spinner"></div>';
    try { await fn(view, ...args); } catch (e) {
      if (e.status === 401) return loginScreen('Your session has expired. Please sign in again.');
      view.innerHTML = `<div class="alert alert-bad"><div><strong>Could not load this view</strong>${esc(ST.errorText(e))}</div></div>`;
    }
  }

  const setCount = (id, n) => { const el = document.getElementById(`cnt-${id}`); if (el) { el.textContent = n; el.classList.toggle('hidden', !n); } };
  async function counts() {
    try {
      const [d, o] = await Promise.all([ST.get('/api/admin/dashboard'), ST.get('/api/admin/intel/overview')]);
      setCount('exc', d.kpis.open_alerts + d.kpis.pending_requests + d.kpis.ndr_open);
      setCount('risk', (o.risk.CRITICAL || 0) + (o.risk.HIGH || 0));
      setCount('ops', o.alerts.filter((a) => ['CRITICAL', 'HIGH'].includes(a.severity)).reduce((x, a) => x + a.n, 0));
    } catch (_) { /* ignore */ }
  }

  async function realtime() {
    try {
      const sock = await ST.socket();
      let t = null;
      const live = new Set(['dashboard', 'shipments', 'live-map', 'exceptions', 'orders']);
      sock.on('shipment:update', (p) => {
        clearTimeout(t);
        t = setTimeout(() => {
          counts();
          if (!A.current || document.querySelector('.modal-backdrop')) return;
          if (live.has(A.current.name) || (A.current.name === 'shipments' && A.current.args[0] === p.shipmentNumber)) A.refresh();
        }, 600);
      });
      sock.on('agent:location', (p) => { if (A.onLocation) A.onLocation(p); });
      let t2 = null;
      const refreshOn = (names) => { clearTimeout(t2); t2 = setTimeout(() => { counts(); if (A.current && names.includes(A.current.name) && !document.querySelector('.modal-backdrop')) A.refresh(); }, 800); };
      sock.on('dispatch:assigned', (p) => { if (A.onDispatch) A.onDispatch(p); refreshOn(['dispatch', 'dashboard']); });
      sock.on('inventory:risk', () => refreshOn(['inventory-intel', 'stockouts', 'replenishment', 'dashboard', 'alerts']));
    } catch (_) { /* realtime optional */ }
  }

  async function boot() {
    A.user = await ST.me(true);
    if (!A.user || !['ADMIN', 'SUPPORT'].includes(A.user.role)) return loginScreen(A.user ? 'This account does not have operations access.' : '');
    A.meta = await ST.get('/api/admin/meta');
    shell();
    window.addEventListener('hashchange', () => { A.onLocation = null; route(); });
    route(); counts(); realtime();
    setInterval(counts, 60000);
  }

  // Helpers shared by views
  A.pager = (r, onPage) => {
    const pages = Math.max(1, Math.ceil((r.total || 0) / r.pageSize));
    const html = `<div class="pager"><span class="small muted">${r.total} result${r.total === 1 ? '' : 's'}</span><button class="btn btn-sm btn-secondary" data-pg="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>Previous</button><span class="small muted">Page ${r.page} / ${pages}</span><button class="btn btn-sm btn-secondary" data-pg="${r.page + 1}" ${r.page >= pages ? 'disabled' : ''}>Next</button></div>`;
    return { html, wire: (root) => root.querySelectorAll('[data-pg]').forEach((b) => b.addEventListener('click', () => onPage(Number(b.dataset.pg)))) };
  };
  A.statusOptions = (sel, extra = []) => [...extra, ...A.meta.statuses.map((s) => [s.status, s.label])].map(([v, l]) => `<option value="${esc(v)}" ${sel === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  A.agentOptions = (sel) => A.meta.agents.map((a) => `<option value="${esc(a.agent_code)}" ${sel === a.agent_code ? 'selected' : ''}>${esc(a.full_name)} (${esc(a.agent_code)}) · ${esc(ST.human(a.availability))}</option>`).join('');
  A.barChart = (rows, { label = (r) => r.label, value = (r) => r.value, height = 180 } = {}) => {
    if (!rows.length) return '<div class="empty small">No data in this range</div>';
    const max = Math.max(1, ...rows.map(value));
    const w = 100 / rows.length;
    return `<svg class="chart" viewBox="0 0 100 ${height / 4}" preserveAspectRatio="none" role="img" aria-label="Bar chart" style="height:${height}px">
      ${rows.map((r, i) => { const h = (value(r) / max) * (height / 4 - 6); return `<rect x="${i * w + w * 0.18}" y="${height / 4 - h}" width="${w * 0.64}" height="${h}" rx="0.4" fill="#0b6e4f"><title>${esc(label(r))}: ${value(r)}</title></rect>`; }).join('')}
    </svg><div class="row between small muted">${rows.map((r) => `<span style="flex:1;text-align:center">${esc(label(r))}</span>`).join('')}</div>`;
  };

  // Chart.js is loaded on first use (served from node_modules, same origin)
  let chartLib = null;
  A.chartLib = () => chartLib || (chartLib = new Promise((resolve, reject) => {
    if (window.Chart) return resolve(window.Chart);
    const s = document.createElement('script'); s.src = '/vendor/chart.js/chart.umd.min.js';
    s.onload = () => { const C = window.Chart; C.defaults.font.family = getComputedStyle(document.body).fontFamily; C.defaults.font.size = 12; C.defaults.color = '#5f6872'; C.defaults.plugins.legend.labels.boxWidth = 12; resolve(C); };
    s.onerror = reject; document.head.appendChild(s);
  }));
  A.charts = [];
  A.chart = async (canvas, config) => {
    const C = await A.chartLib();
    if (!document.body.contains(canvas)) return null;
    const c = new C(canvas, { ...config, options: { responsive: true, maintainAspectRatio: false, animation: false, ...(config.options || {}) } });
    A.charts.push(c);
    return c;
  };
  window.addEventListener('hashchange', () => { A.charts.forEach((c) => { try { c.destroy(); } catch (_) { /* gone */ } }); A.charts = []; A.onDispatch = null; });
  A.lastDays = (rows, n, key = 'date', val = 'count') => {
    const map = new Map(rows.map((r) => [String(r[key]).slice(0, 10), Number(r[val])]));
    const out = [];
    for (let i = n - 1; i >= 0; i--) { const d = new Date(Date.now() + 330 * 60000 - i * 86400000).toISOString().slice(0, 10); out.push({ date: d, count: map.get(d) || 0 }); }
    return out;
  };
  A.lvl = (level) => `<span class="lvl lvl-${esc(level || 'NOT_SCORED')}">${esc(ST.human(level || 'not scored'))}</span>`;
  A.num = (n, d = 0) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: 0 }));
  A.demoTag = (on) => (on ? ' <span class="tag-demo">DEMO</span>' : '');

  boot();
})();
