/* Shared front-end helpers: API client (CSRF), auth, cart, formatting, UI primitives, realtime. */
(function () {
  'use strict';
  const ST = {};
  window.ST = ST;

  // ---------- Escaping & formatting ----------
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  ST.esc = esc;
  ST.rupee = (paise) => (paise == null ? '—' : `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: Number(paise) % 100 ? 2 : 0, maximumFractionDigits: 2 })}`);
  ST.dt = (iso, opts) => (iso ? new Date(iso).toLocaleString('en-IN', opts || { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) : '—');
  ST.date = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }) : '—');
  ST.rel = (iso) => {
    if (!iso) return '—';
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    const f = s < 0 ? -s : s; const fut = s < 0;
    let out;
    if (f < 50) out = 'just now';
    else if (f < 3600) out = `${Math.round(f / 60)} min`;
    else if (f < 86400) out = `${Math.round(f / 360) / 10} h`;
    else out = `${Math.round(f / 8640) / 10} days`;
    return out === 'just now' ? out : (fut ? `in ${out}` : `${out} ago`);
  };
  // ---------- Icons (inline SVG, 24px grid, stroke) ----------
  const ICONS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    truck: '<path d="M3 6h11v10H3z"/><path d="M14 9h4l3 3v4h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17.5" cy="17.5" r="1.8"/>',
    receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
    map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>',
    alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    message: '<path d="M4 5h16v11H8l-4 4z"/>',
    bike: '<circle cx="6" cy="17" r="3"/><circle cx="18" cy="17" r="3"/><path d="M6 17l4-7h5l3 7M10 10 8 6H6M15 10l-2-4h3"/>',
    chart: '<path d="M4 20V4"/><path d="M4 20h16"/><path d="M8 16v-5M12 16V8M16 16v-8"/>',
    box: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>',
    plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
    shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z"/>',
    store: '<path d="M4 9h16l-1-5H5z"/><path d="M5 9v11h14V9"/><path d="M10 20v-6h4v6"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
    cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3h3l2.4 12h11l2-8H6.6"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    check: '<path d="M5 12.5 10 17l9-10"/>',
    pin: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/>',
    warehouse: '<path d="M3 9 12 4l9 5v11H3z"/><path d="M7 20v-7h10v7M7 16h10"/>',
    nav: '<path d="M3 11 21 3l-8 18-2-8z"/>',
    cash: '<rect x="2.5" y="6" width="19" height="12" rx="1.5"/><circle cx="12" cy="12" r="2.5"/><path d="M6 9v.01M18 15v.01"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    trend: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
    factory: '<path d="M3 21V10l6 4V10l6 4V6h6v15z"/><path d="M3 21h18"/>',
    clipboard: '<rect x="5" y="4" width="14" height="17" rx="1.5"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>',
    layers: '<path d="M12 3 2 8l10 5 10-5z"/><path d="m2 13 10 5 10-5"/>',
    zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    flask: '<path d="M9 3h6M10 3v6l-5.5 9.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3"/><path d="M7.5 15h9"/>',
    help: '<path d="M4 5h16v11H8l-4 4z"/><path d="M10 9a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2M12 14h.01"/>',
    file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5L4 8"/><path d="M4 3v5h5M4 13a8 8 0 0 0 14.6 4.5L20 16"/><path d="M20 21v-5h-5"/>',
    inbox: '<path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5l1 3h6l1-3h5"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
    play: '<path d="M7 4v16l13-8z"/>',
    pause: '<path d="M8 4v16M16 4v16"/>',
    tag: '<path d="M3 3h8l10 10-8 8L3 11z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="16" rx="1.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M7 12h10"/>',
  };
  ST.icon = (name, size = 16, cls = '') => (ICONS[name] ? `<svg class="ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>` : '');
  const EMOJI_ICON = { '🛒': 'cart', '📦': 'box', '🔍': 'search', '🛵': 'bike', '🧭': 'compass', '✅': 'check', '💬': 'message', '🚚': 'truck', '↩️': 'undo', '📈': 'chart', '🔌': 'plug', '🛡️': 'shield', '⚠️': 'alert', '🧾': 'receipt', '🗺️': 'map' };
  ST.qs = (k) => new URLSearchParams(location.search).get(k);
  const ACR = { gps: 'GPS', cod: 'COD', rto: 'RTO', ndr: 'NDR', api: 'API', eta: 'ETA', sla: 'SLA', pin: 'PIN', sms: 'SMS', wismo: 'WISMO', ag: 'AG' };
  ST.human = (s) => String(s || '').replace(/_/g, ' ').toLowerCase().replace(/\b[a-z]+\b/g, (w) => ACR[w] || w).replace(/^\w/, (c) => c.toUpperCase());

  const STATUS_TONE = {
    ORDER_PLACED: 'b-grey', ORDER_CONFIRMED: 'b-blue', PROCESSING: 'b-blue', PACKED: 'b-blue', READY_FOR_DISPATCH: 'b-violet',
    DRIVER_ASSIGNED: 'b-violet', PICKED_UP: 'b-teal', IN_TRANSIT: 'b-teal', OUT_FOR_DELIVERY: 'b-teal', DELIVERED: 'b-green',
    DELAYED: 'b-amber', DELIVERY_ATTEMPTED: 'b-amber', FAILED_DELIVERY: 'b-red', CANCELLED: 'b-grey', RETURNING_TO_ORIGIN: 'b-red',
    RETURNED: 'b-grey', HELD_FOR_REVIEW: 'b-amber',
    PLACED: 'b-grey', CONFIRMED: 'b-blue', IN_FULFILMENT: 'b-teal', PARTIALLY_DELIVERED: 'b-violet', PARTIALLY_CANCELLED: 'b-grey', EXCEPTION: 'b-amber',
    REQUESTED: 'b-amber', APPROVED: 'b-blue', REJECTED: 'b-red', COMPLETED: 'b-green',
    COD_PENDING: 'b-amber', COD_COLLECTED: 'b-green', COD_PARTIALLY_COLLECTED: 'b-violet', DEMO_PAID: 'b-blue', VOID: 'b-grey', NOT_COLLECTED: 'b-grey', COLLECTED: 'b-green', PENDING: 'b-amber', NOT_APPLICABLE: 'b-grey',
    OPEN: 'b-red', ACKNOWLEDGED: 'b-amber', RESOLVED: 'b-green', IN_PROGRESS: 'b-blue',
    PROCESSED: 'b-green', FAILED: 'b-red', DUPLICATE: 'b-grey', RECEIVED: 'b-blue', REPLAYED: 'b-violet',
    AVAILABLE: 'b-green', BUSY: 'b-blue', OFF_DUTY: 'b-grey', CRITICAL: 'b-red', WARNING: 'b-amber', INFO: 'b-blue',
    RETURN_REQUESTED: 'b-amber', RETURN_APPROVED: 'b-blue', RETURN_REJECTED: 'b-red', REVERSE_PICKUP_ASSIGNED: 'b-violet', RECEIVED_AT_WAREHOUSE: 'b-teal',
    INSPECTION: 'b-violet', REFUND_APPROVED: 'b-blue', REFUND_REJECTED: 'b-red', REFUND_PROCESSED: 'b-green', MARKED_PROCESSED: 'b-green',
    HEALTHY: 'b-green', DEGRADED: 'b-red', NO_EVENTS_YET: 'b-grey', INTERNAL: 'b-blue',
  };
  ST.badge = (status, label) => `<span class="badge ${STATUS_TONE[status] || 'b-grey'}">${esc(label || ST.human(status))}</span>`;

  // ---------- API ----------
  function cookie(name) {
    const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
  }
  class ApiError extends Error { constructor(status, body) { super((body && body.error && body.error.message) || `Request failed (${status})`); this.status = status; this.body = body; this.details = body && body.error && body.error.details; } }
  ST.ApiError = ApiError;
  ST.api = async function api(method, path, body, opts = {}) {
    const headers = { Accept: 'application/json', ...(opts.headers || {}) };
    const csrf = cookie('csrf_token');
    if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
    let payload;
    if (opts.form) payload = opts.form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    let res;
    try {
      res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
    } catch (e) {
      throw new ApiError(0, { error: { message: 'Network error — check your connection and try again.' } });
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { /* not json */ }
    if (!res.ok && res.status !== 202) throw new ApiError(res.status, json);
    return json;
  };
  ST.get = (p, o) => ST.api('GET', p, undefined, o);
  ST.post = (p, b, o) => ST.api('POST', p, b === undefined ? {} : b, o);

  // ---------- Auth ----------
  let mePromise = null;
  ST.me = function me(force) {
    if (!mePromise || force) mePromise = ST.get('/api/auth/me').then((r) => r.user).catch(() => null);
    return mePromise;
  };
  ST.logout = async function logout(redirect) {
    try { await ST.post('/api/auth/logout'); } catch (_) { /* ignore */ }
    mePromise = null;
    location.href = redirect || '/';
  };

  // ---------- Guest cart (merged into the server cart at sign-in) ----------
  const GUEST = 'st_guest_cart';
  ST.guestCart = {
    read() { try { return JSON.parse(localStorage.getItem(GUEST) || '[]'); } catch (_) { return []; } },
    write(items) { try { localStorage.setItem(GUEST, JSON.stringify(items)); } catch (_) { /* storage unavailable */ } },
    clear() { try { localStorage.removeItem(GUEST); } catch (_) { /* ignore */ } },
  };
  ST.addToCart = async function addToCart(product, qty = 1) {
    const user = await ST.me();
    if (user && user.role === 'CUSTOMER') {
      const cart = await ST.get('/api/cart');
      const existing = cart.items.find((i) => i.productId === product.id);
      const q = Math.min(10, (existing ? existing.quantity : 0) + qty);
      await ST.api('PUT', `/api/cart/items/${product.id}`, { quantity: q });
    } else {
      const items = ST.guestCart.read();
      const it = items.find((i) => i.productId === product.id);
      if (it) it.quantity = Math.min(10, it.quantity + qty); else items.push({ productId: product.id, quantity: qty });
      ST.guestCart.write(items);
    }
    ST.toast(`${product.name} added to cart`, 'ok');
    ST.refreshCartCount();
  };
  ST.mergeGuestCart = async function mergeGuestCart() {
    const items = ST.guestCart.read();
    if (!items.length) return;
    await ST.post('/api/cart/merge', { items });
    ST.guestCart.clear();
  };
  ST.refreshCartCount = async function refreshCartCount() {
    const el = document.getElementById('cart-count');
    if (!el) return;
    const user = await ST.me();
    let n = 0;
    if (user && user.role === 'CUSTOMER') { try { n = (await ST.get('/api/cart')).count; } catch (_) { n = 0; } } else n = ST.guestCart.read().reduce((s, i) => s + i.quantity, 0);
    el.textContent = n; el.classList.toggle('hidden', !n);
  };

  // ---------- UI primitives ----------
  ST.toast = function toast(msg, kind = 'info', ms = 3800) {
    let host = document.getElementById('toasts');
    if (!host) { host = document.createElement('div'); host.id = 'toasts'; host.setAttribute('role', 'status'); host.setAttribute('aria-live', 'polite'); document.body.appendChild(host); }
    const t = document.createElement('div');
    t.className = `toast ${kind}`;
    t.textContent = msg;
    host.appendChild(t);
    setTimeout(() => t.remove(), ms);
  };
  ST.errorText = (e) => (e && e.message) || 'Something went wrong';

  /** Modal with optional form. onSubmit(formData, modalEl) may throw ApiError to show field errors. */
  ST.modal = function modal({ title, body, submitLabel, submitClass = '', onSubmit, cancelLabel = 'Cancel', wide = false }) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}" ${wide ? 'style="width:min(760px,100%)"' : ''}>
      <form novalidate>
        <div class="modal-head"><h3>${esc(title)}</h3><button type="button" class="btn btn-ghost btn-sm" data-close aria-label="Close">${ST.icon('x', 16)}</button></div>
        <div class="modal-body">${body}<div class="alert alert-bad hidden" data-err></div></div>
        <div class="modal-foot"><button type="button" class="btn btn-secondary" data-close>${esc(cancelLabel)}</button>${onSubmit ? `<button class="btn ${submitClass}" type="submit">${esc(submitLabel || 'Save')}</button>` : ''}</div>
      </form></div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
    document.addEventListener('keydown', function onKey(e) { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); } });
    const form = wrap.querySelector('form');
    const first = form.querySelector('input,select,textarea');
    if (first) setTimeout(() => first.focus(), 30);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!onSubmit) return close();
      const btn = form.querySelector('button[type=submit]');
      const errBox = form.querySelector('[data-err]');
      errBox.classList.add('hidden');
      form.querySelectorAll('.field').forEach((f) => { f.classList.remove('invalid'); const er = f.querySelector('.err'); if (er) er.textContent = ''; });
      btn.disabled = true; btn.classList.add('loading');
      try {
        const res = await onSubmit(new FormData(form), wrap);
        if (res !== false) close();
      } catch (err) {
        ST.showFieldErrors(form, err);
        errBox.textContent = ST.errorText(err); errBox.classList.remove('hidden');
      } finally { btn.disabled = false; btn.classList.remove('loading'); }
    });
    return { el: wrap, close };
  };
  ST.confirm = (title, text, label = 'Confirm', cls = '') => new Promise((resolve) => {
    let done = false;
    const m = ST.modal({ title, body: `<p>${esc(text)}</p>`, submitLabel: label, submitClass: cls, onSubmit: async () => { done = true; resolve(true); } });
    const obs = new MutationObserver(() => { if (!document.body.contains(m.el)) { obs.disconnect(); if (!done) resolve(false); } });
    obs.observe(document.body, { childList: true });
  });

  ST.showFieldErrors = function showFieldErrors(form, err) {
    const d = err && err.details;
    if (!d || typeof d !== 'object') return;
    for (const [k, msg] of Object.entries(d)) {
      const input = form.querySelector(`[name="${k}"]`);
      const field = input && input.closest('.field');
      if (field) { field.classList.add('invalid'); const er = field.querySelector('.err'); if (er) er.textContent = msg; }
    }
  };
  ST.field = (name, label, input, hint) => `<div class="field"><label for="f-${name}">${esc(label)}</label>${input}${hint ? `<div class="small muted">${hint}</div>` : ''}<div class="err"></div></div>`;
  ST.busy = async (btn, fn) => {
    btn.disabled = true; btn.classList.add('loading');
    try { return await fn(); } finally { btn.disabled = false; btn.classList.remove('loading'); }
  };
  ST.emptyState = (icon, title, text, action) => `<div class="empty"><div class="ico">${ST.icon(EMOJI_ICON[icon] || icon, 28) || ''}</div><h3>${esc(title)}</h3><p>${esc(text)}</p>${action || ''}</div>`;

  // ---------- Realtime ----------
  let ioLoaded = null;
  ST.socket = function socket() {
    if (!ioLoaded) {
      ioLoaded = new Promise((resolve, reject) => {
        if (window.io) return resolve(window.io());
        const s = document.createElement('script');
        s.src = '/vendor/socket.io/socket.io.min.js';
        s.onload = () => resolve(window.io({ transports: ['websocket', 'polling'] }));
        s.onerror = reject;
        document.head.appendChild(s);
      });
    }
    return ioLoaded;
  };
  ST.liveIndicator = async function liveIndicator(el) {
    if (!el) return;
    const sock = await ST.socket();
    const set = (on) => { el.innerHTML = `<span class="dot-live ${on ? '' : 'off'}"></span> ${on ? 'Live' : 'Reconnecting…'}`; };
    set(sock.connected);
    sock.on('connect', () => set(true));
    sock.on('disconnect', () => set(false));
  };

  // ---------- Notifications bell ----------
  ST.mountBell = async function mountBell(host) {
    if (!host) return;
    host.classList.add('rel');
    host.innerHTML = `<button class="btn btn-ghost btn-sm" type="button" aria-label="Notifications" data-bell>${ST.icon('bell', 18)}<span class="badge-count hidden" data-n></span></button><div class="notif-panel hidden" data-panel></div>`;
    const btn = host.querySelector('[data-bell]'); const panel = host.querySelector('[data-panel]'); const n = host.querySelector('[data-n]');
    const load = async () => {
      try {
        const r = await ST.get('/api/notifications');
        n.textContent = r.unread; n.classList.toggle('hidden', !r.unread);
        panel.innerHTML = r.notifications.length ? r.notifications.map((x) => `<div class="notif-item ${x.is_read ? '' : 'unread'}"><b>${esc(x.title)}</b>${esc(x.body)}<div class="small muted">${ST.rel(x.created_at)}${x.link ? ` · <a href="${esc(x.link)}">Open</a>` : ''}</div></div>`).join('')
          : '<div class="empty small">No notifications yet</div>';
      } catch (_) { /* ignore */ }
    };
    btn.addEventListener('click', async () => {
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden')) { await load(); try { await ST.post('/api/notifications/read'); n.classList.add('hidden'); } catch (_) { /* ignore */ } }
    });
    document.addEventListener('click', (e) => { if (!host.contains(e.target)) panel.classList.add('hidden'); });
    await load();
    try { (await ST.socket()).on('notification', (p) => { load(); ST.toast(p.title, 'info'); }); } catch (_) { /* realtime optional */ }
  };

  // ---------- Storefront chrome ----------
  ST.storeChrome = async function storeChrome(active) {
    const head = document.getElementById('site-header');
    const user = await ST.me();
    if (head) {
      head.innerHTML = `<div class="topbar"><div class="container"><span>Free delivery above ₹999 · Cash on delivery · 7-day returns</span><span><a href="/track.html">Track order</a><a href="/agent/">Delivery partners</a><a href="/admin/">Staff login</a></span></div></div>
      <header class="header"><div class="container">
        <a class="logo" href="/"><span class="logo-mark">${ST.icon('box', 18)}</span>ShipTrack</a>
        <form class="search-wrap" action="/" role="search">${ST.icon('search', 17)}<input name="q" type="search" placeholder="Search headphones, bottles, chargers…" aria-label="Search products" value="${esc(ST.qs('q') || '')}"></form>
        <nav class="nav">
          ${user && user.role === 'CUSTOMER' ? `<a href="/orders.html" class="${active === 'orders' ? 'active' : ''}">${ST.icon('box', 18)}<span class="lbl">Orders</span></a><span id="bell"></span>` : ''}
          <a href="/cart.html" class="${active === 'cart' ? 'active' : ''}" aria-label="Cart">${ST.icon('cart', 18)}<span class="lbl">Cart</span><span class="badge-count hidden" id="cart-count">0</span></a>
          ${user ? '<button class="linklike" type="button" id="logout-btn">Sign out</button>' : `<a href="/login.html?next=${encodeURIComponent(location.pathname + location.search)}" class="${active === 'login' ? 'active' : ''}">${ST.icon('user', 18)}<span class="lbl">Sign in</span></a>`}
        </nav></div></header>`;
      const lo = document.getElementById('logout-btn');
      if (lo) lo.addEventListener('click', () => ST.logout('/'));
      if (user && user.role === 'CUSTOMER') ST.mountBell(document.getElementById('bell'));
    }
    const foot = document.getElementById('site-footer');
    if (foot) {
      foot.innerHTML = `<footer class="footer"><div class="container foot-cols">
        <div><b>ShipTrack</b><p>Everyday electronics and home essentials, shipped from our Bengaluru warehouse.</p></div>
        <div><b>Shop</b><a href="/?category=audio">Audio</a><a href="/?category=wearables">Wearables</a><a href="/?category=home-living">Home &amp; living</a><a href="/?category=bags-travel">Bags &amp; travel</a></div>
        <div><b>Help</b><a href="/track.html">Track an order</a><a href="/orders.html">Your orders</a><span>Returns within 7 days of delivery</span><span>Cash on delivery available</span></div>
        <div><b>About this site</b><span>Demo store: payments are simulated and no money is charged.</span><span>Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors</span></div>
      </div></footer>`;
    }
    ST.refreshCartCount();
    return user;
  };

  ST.requireCustomer = async function requireCustomer() {
    const u = await ST.me();
    if (!u || u.role !== 'CUSTOMER') { location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`; return null; }
    return u;
  };

  ST.idemKey = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : `k${Date.now()}${Math.random().toString(36).slice(2)}`);
})();
