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
        <div class="modal-head"><h3>${esc(title)}</h3><button type="button" class="btn btn-ghost btn-sm" data-close aria-label="Close">✕</button></div>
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
  ST.emptyState = (icon, title, text, action) => `<div class="empty"><div class="ico">${icon}</div><h3>${esc(title)}</h3><p>${esc(text)}</p>${action || ''}</div>`;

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
    host.innerHTML = `<button class="btn btn-ghost btn-sm" type="button" aria-label="Notifications" data-bell>🔔<span class="badge-count hidden" data-n></span></button><div class="notif-panel hidden" data-panel></div>`;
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
      head.innerHTML = `<div class="topbar"><div class="container"><span>🚚 Free delivery on orders above ₹999 · Live tracking on every order</span><span><a href="/track.html" style="color:#c9d4e5">Track an order</a> · <a href="/admin/" style="color:#c9d4e5">Operations</a> · <a href="/agent/" style="color:#c9d4e5">Delivery partners</a></span></div></div>
      <header class="header"><div class="container">
        <a class="logo" href="/"><span class="logo-mark">◆</span>ShipTrack<small>Store</small></a>
        <form class="search-wrap" action="/" role="search"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input name="q" type="search" placeholder="Search products…" aria-label="Search products" value="${esc(ST.qs('q') || '')}"></form>
        <nav class="nav">
          ${user && user.role === 'CUSTOMER' ? `<a href="/orders.html" class="${active === 'orders' ? 'active' : ''}">📦 <span class="lbl">Orders</span></a><span id="bell"></span>` : ''}
          <a href="/cart.html" class="${active === 'cart' ? 'active' : ''}" aria-label="Cart">🛒 <span class="lbl">Cart</span><span class="badge-count hidden" id="cart-count">0</span></a>
          ${user ? `<button class="linklike" type="button" id="logout-btn" style="padding:8px 12px;font-weight:600;color:var(--ink-2)">Sign out</button>` : `<a href="/login.html?next=${encodeURIComponent(location.pathname + location.search)}" class="${active === 'login' ? 'active' : ''}">👤 <span class="lbl">Sign in</span></a>`}
        </nav></div></header>`;
      const lo = document.getElementById('logout-btn');
      if (lo) lo.addEventListener('click', () => ST.logout('/'));
      if (user && user.role === 'CUSTOMER') ST.mountBell(document.getElementById('bell'));
    }
    const foot = document.getElementById('site-footer');
    if (foot) {
      foot.innerHTML = `<footer class="footer"><div class="container row between"><div><b>ShipTrack</b> — order management & real-time shipment tracking demo. Prices in INR. Payments in this demo are simulated; no real money is charged.</div><div>Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors</div></div></footer>`;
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
