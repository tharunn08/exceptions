/* Delivery-partner app: assignments, status updates, consent-based GPS sharing (device or clearly-labelled simulation), NDR, POD. */
(function () {
  'use strict';
  const { esc, rupee, field } = ST;
  const root = document.getElementById('root');
  const S = { me: null, data: null, tab: 'tasks', sharing: false, mode: 'DEVICE', watchId: null, simTimer: null, lastSent: 0, lastFix: null, queue: [], status: 'off', map: null, reasons: null };
  const QKEY = 'st_agent_loc_queue';
  try { S.queue = JSON.parse(localStorage.getItem(QKEY) || '[]'); } catch (_) { S.queue = []; }

  function loginScreen(msg) {
    root.innerHTML = `<div class="login-wrap"><div class="card card-pad login-card"><div class="logo" style="margin-bottom:16px"><span class="logo-mark">${ST.icon('box', 18)}</span>ShipTrack<small>Partner</small></div>
      <h2>Delivery partner sign in</h2>${msg ? `<div class="alert alert-warn" style="margin-bottom:12px">${esc(msg)}</div>` : ''}
      <form id="lf" novalidate>${field('email', 'Email', '<input id="f-email" name="email" type="email" autocomplete="username" required>')}${field('password', 'Password', '<input id="f-password" name="password" type="password" autocomplete="current-password" required>')}
      <div class="alert alert-bad hidden" id="lerr"></div><button class="btn btn-lg btn-block">Sign in</button></form>
      <div class="small muted" style="margin-top:12px">Demo agents: <span class="mono">ravi.agent@shiptrack.demo</span>, <span class="mono">meena.agent@shiptrack.demo</span>, <span class="mono">arjun.agent@shiptrack.demo</span></div></div></div>`;
    const f = document.getElementById('lf');
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await ST.busy(f.querySelector('button'), () => ST.post('/api/auth/login', { ...Object.fromEntries(new FormData(f)), portal: 'AGENT' })); await ST.me(true); boot(); } catch (ex) { const er = document.getElementById('lerr'); er.textContent = ST.errorText(ex); er.classList.remove('hidden'); }
    });
  }

  async function load() {
    const [me, a] = await Promise.all([ST.get('/api/agent/me'), ST.get('/api/agent/assignments')]);
    S.me = me; S.data = a;
    render();
  }

  const nav = (lat, lng, fromLat, fromLng) => (lat == null ? null : `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${fromLat != null ? `${fromLat},${fromLng}` : ''};${lat},${lng}`);

  function gpsPanel() {
    const labels = { off: ['b-grey', 'Location sharing off'], waiting: ['b-amber', 'Waiting for GPS…'], live: ['b-green', 'Sharing live location'], sim: ['b-violet', 'SIMULATED GPS'], offline: ['b-amber', `Offline — ${S.queue.length} queued`], stopped: ['b-grey', 'Stopped — no active deliveries'], denied: ['b-red', 'Permission denied'] };
    const [cls, txt] = labels[S.status] || labels.off;
    return `<section class="card card-pad">
      <div class="row between"><div><b>Live location</b><div class="small muted">Shared only while you have active deliveries, and only when you switch it on.</div></div><span class="badge ${cls}">${esc(txt)}</span></div>
      <div class="row" style="margin-top:10px">
        <div class="pill-tabs" role="group" aria-label="Location source"><button type="button" data-mode="DEVICE" class="${S.mode === 'DEVICE' ? 'on' : ''}">Device GPS</button><button type="button" data-mode="SIMULATED" class="${S.mode === 'SIMULATED' ? 'on' : ''}">Simulation (demo)</button></div>
        <button class="btn ${S.sharing ? 'btn-danger' : 'btn-ok'}" id="share">${S.sharing ? 'Stop sharing' : 'Start sharing'}</button>
      </div>
      ${S.mode === 'SIMULATED' ? '<div class="small" style="margin-top:8px"><span class="tag-demo">SIMULATION</span> Generates moving coordinates towards your next drop. Every point is stored and displayed as <b>simulated</b>, never as real GPS.</div>' : ''}
      <div class="small muted" style="margin-top:8px" id="gps-meta">${S.lastFix ? `Last fix ${ST.rel(S.lastFix.at)} · ${S.lastFix.lat.toFixed(5)}, ${S.lastFix.lng.toFixed(5)}${S.lastFix.accuracy ? ` · ±${Math.round(S.lastFix.accuracy)} m` : ''}` : ''}</div></section>`;
  }

  function actionButtons(s) {
    const b = [];
    if (s.status === 'DRIVER_ASSIGNED') b.push(`<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="${nav(s.pickup_lat, s.pickup_lng)}">${ST.icon('nav', 14)}Navigate to pickup</a>`, `<button class="btn btn-sm" data-do="pickup" data-s="${s.shipment_number}">Confirm pickup</button>`);
    if (s.status === 'PICKED_UP') b.push(`<button class="btn btn-sm" data-do="IN_TRANSIT" data-s="${s.shipment_number}">Start transit</button>`, `<button class="btn btn-sm btn-secondary" data-do="OUT_FOR_DELIVERY" data-s="${s.shipment_number}">Out for delivery</button>`);
    if (s.status === 'IN_TRANSIT') b.push(`<button class="btn btn-sm" data-do="OUT_FOR_DELIVERY" data-s="${s.shipment_number}">Out for delivery</button>`);
    if (s.status === 'DELAYED') b.push(`<button class="btn btn-sm" data-do="IN_TRANSIT" data-s="${s.shipment_number}">Resume: in transit</button>`, `<button class="btn btn-sm btn-secondary" data-do="OUT_FOR_DELIVERY" data-s="${s.shipment_number}">Resume: out for delivery</button>`);
    if (s.status === 'OUT_FOR_DELIVERY') b.push(`<button class="btn btn-sm btn-ok" data-do="deliver" data-s="${s.shipment_number}">${ST.icon('check', 14)}Deliver (proof)</button>`, `<button class="btn btn-sm btn-danger" data-do="fail" data-s="${s.shipment_number}">Failed attempt</button>`);
    if (s.dest_lat != null && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED'].includes(s.status)) b.push(`<a class="btn btn-secondary btn-sm" target="_blank" rel="noopener" href="${nav(s.dest_lat, s.dest_lng, S.lastFix && S.lastFix.lat, S.lastFix && S.lastFix.lng)}">${ST.icon('nav', 14)}Navigate</a>`);
    if (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(s.status)) b.push(`<button class="btn btn-sm btn-ghost" data-do="delay" data-s="${s.shipment_number}">Report delay</button>`);
    return b.join('');
  }

  function render() {
    const me = S.me.agent; const d = S.data;
    root.innerHTML = `
      <div class="appbar" style="position:sticky"><a class="logo" href="#" style="font-size:16px"><span class="logo-mark">${ST.icon('box', 18)}</span>Partner</a>
        <div class="right"><span id="bell"></span><button class="btn btn-ghost btn-sm" id="logout">Sign out</button></div></div>
      <div class="container" style="max-width:760px;padding-top:16px;padding-bottom:40px">
        <section class="card card-pad"><div class="row between"><div><h3 style="margin:0">Hi, ${esc(me.name.split(' ')[0])}</h3><div class="small muted">${esc(me.code)} · ${esc(ST.human(me.vehicle))} ${esc(me.vehicleNumber || '')} · ${esc(me.zone || '')}</div></div>
          <div style="text-align:right"><label class="check" style="justify-content:flex-end;margin:0"><input type="checkbox" id="avail" ${me.availability !== 'OFF_DUTY' ? 'checked' : ''}> On duty</label>${ST.badge(me.availability)}</div></div>
          <div class="row" style="margin-top:10px"><span class="small">Delivered today <b>${S.me.stats.deliveredToday}</b></span><span class="small">All time <b>${S.me.stats.deliveredTotal}</b></span><span class="small">Load <b>${me.load}</b> / ${me.maxActive}</span><span class="small muted">Areas ${esc((me.areas || []).join(', ') || 'any')}${me.autoDispatch ? '' : ' · auto-assign off'}</span></div><div class="bar" style="margin-top:6px"><i style="width:${Math.min(100, Math.round((me.load / Math.max(1, me.maxActive)) * 100))}%"></i></div></section>
        <div style="margin-top:14px">${gpsPanel()}</div>
        <div class="pill-tabs" style="margin:16px 0 10px"><button type="button" data-tab="tasks" class="${S.tab === 'tasks' ? 'on' : ''}">Tasks (${d.offered.length + d.active.length + (d.upcoming || []).length})</button><button type="button" data-tab="map" class="${S.tab === 'map' ? 'on' : ''}">Map</button><button type="button" data-tab="history" class="${S.tab === 'history' ? 'on' : ''}">History</button></div>
        <div id="tab"></div>
      </div>`;
    document.getElementById('logout').addEventListener('click', () => { stopSharing(); ST.logout('/agent/'); });
    ST.mountBell(document.getElementById('bell'));
    document.getElementById('avail').addEventListener('change', async (e) => {
      try { await ST.api('PATCH', '/api/agent/availability', { availability: e.target.checked ? 'AVAILABLE' : 'OFF_DUTY' }); load(); } catch (ex) { e.target.checked = !e.target.checked; ST.toast(ST.errorText(ex), 'bad'); }
    });
    root.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { const was = S.sharing; stopSharing(); S.mode = b.dataset.mode; if (was) startSharing(); else render(); }));
    document.getElementById('share').addEventListener('click', () => (S.sharing ? stopSharing() : startSharing()));
    root.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { S.tab = b.dataset.tab; render(); }));
    const tab = document.getElementById('tab');
    if (S.tab === 'tasks') renderTasks(tab); else if (S.tab === 'map') renderMap(tab); else renderHistory(tab);
  }

  function renderTasks(tab) {
    const d = S.data;
    tab.innerHTML = `
      ${d.offered.length ? `<h3>New assignments</h3>${d.offered.map((o) => `<div class="task" style="border-color:#9fc9b7;background:#f6fbf8"><div class="row between"><b class="mono">${esc(o.shipmentNumber)}</b><span>${o.priority !== 'NORMAL' ? `<span class="lvl lvl-${o.priority === 'URGENT' ? 'CRITICAL' : 'HIGH'}">${esc(o.priority.toLowerCase())}</span> ` : ''}<span class="small muted" data-exp="${esc(o.expiresAt || '')}">${o.expiresAt ? '' : `offered ${ST.rel(o.offeredAt)}`}</span></span></div>
        <div class="small" style="margin:6px 0">Pickup: ${esc(o.pickup)} → <b>${esc(o.destination)}</b>${o.codAmountPaise ? ` · COD ${rupee(o.codAmountPaise)}` : ''}</div>
        <div class="small muted">${o.auto ? 'Matched to you automatically. ' : ''}${o.shipmentStatus !== 'READY_FOR_DISPATCH' ? `Not packed yet (${esc(o.shipmentLabel || '')}): accept now, collect when it is ready. ` : ''}Customer contact details appear after you accept.</div>
        <div class="row" style="margin-top:10px"><button class="btn btn-sm btn-ok" data-acc="${o.assignmentId}">Accept</button><button class="btn btn-sm btn-secondary" data-rej="${o.assignmentId}">Reject</button></div></div>`).join('')}` : ''}
      ${(d.upcoming || []).length ? `<h3 style="margin-top:14px">Accepted · waiting at the warehouse</h3>${d.upcoming.map((u) => `<div class="task"><div class="row between"><b class="mono">${esc(u.shipmentNumber)}</b>${ST.badge(u.status, u.label)}</div><div class="small" style="margin-top:4px">${esc(u.pickup)} → <b>${esc(u.destination)}</b>${u.codAmountPaise ? ` · COD ${rupee(u.codAmountPaise)}` : ''}${u.priority !== 'NORMAL' ? ` · <b>${esc(u.priority.toLowerCase())}</b>` : ''}</div><div class="small muted">It moves to your active list when packing is done.</div></div>`).join('')}` : ''}
      <h3 style="margin-top:14px">Active deliveries</h3>
      ${d.active.length ? d.active.map((s) => `<div class="task"><div class="row between"><b class="mono">${esc(s.shipment_number)}</b>${ST.badge(s.status, s.label)}</div>
        <div style="margin-top:8px"><b>${esc(s.customer_name)}</b> · <a href="tel:${esc(s.customer_phone)}">${ST.icon('phone', 14)} ${esc(s.customer_phone)}</a></div>
        <div class="small">${esc(s.dest_address_line)}, ${esc(s.dest_city)} ${esc(s.dest_pincode)} ${s.dest_lat != null ? `<span class="badge b-green plain">${ST.icon('pin', 12)} ${esc(ST.human(s.dest_location_source))}</span>` : '<span class="badge b-grey plain">no map pin</span>'}</div>
        ${s.delivery_instructions ? `<div class="alert alert-info" style="margin-top:8px;padding:8px 10px"><div><strong>Instructions</strong>${esc(s.delivery_instructions)}</div></div>` : ''}
        <div class="row small" style="margin-top:8px;gap:14px">${s.cod_amount_paise ? `<span>${ST.icon('cash', 14)} Collect <b>${rupee(s.cod_amount_paise)}</b></span>` : '<span>Prepaid — collect nothing</span>'}${s.eta_at ? `<span>ETA ${ST.dt(s.eta_at)}</span>` : ''}${s.scheduled_date ? `<span>Scheduled ${esc(s.scheduled_date)}</span>` : ''}${s.attempt_count ? `<span>Attempts ${s.attempt_count}</span>` : ''}</div>
        ${s.status === 'DELIVERY_ATTEMPTED' ? '<div class="alert alert-warn" style="margin-top:8px"><div>Failed attempt recorded. Waiting for the customer / operations to decide re-attempt, reassignment or RTO.</div></div>' : ''}
        <div class="row" style="margin-top:10px;gap:8px">${actionButtons(s)}</div></div>`).join('') : ST.emptyState('bike', 'No active deliveries', 'New assignments appear here as soon as you are matched.')}
      ${d.reversePickups.length ? `<h3 style="margin-top:14px">Reverse pickups</h3>${d.reversePickups.map((r) => `<div class="task"><div class="row between"><b class="mono">${esc(r.reverse_number)}</b>${ST.badge(r.status)}</div><div class="small">Return ${esc(r.return_number)} · ${esc(r.address_line)}, ${esc(r.city)} ${esc(r.pincode)}${r.pickup_scheduled_for ? ` · ${esc(r.pickup_scheduled_for)}` : ''}</div><div class="small muted">Status is updated by the warehouse team.</div></div>`).join('')}` : ''}`;
    const tickExp = () => tab.querySelectorAll('[data-exp]').forEach((x) => { if (!x.dataset.exp) return; const ms = new Date(x.dataset.exp).getTime() - Date.now(); x.textContent = ms > 0 ? `accept within ${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}` : 'offer expired'; x.style.color = ms < 120000 ? 'var(--bad)' : ''; });
    tickExp(); clearInterval(S.expTimer); S.expTimer = setInterval(() => { if (!document.body.contains(tab)) return clearInterval(S.expTimer); tickExp(); return null; }, 1000);
    tab.querySelectorAll('[data-acc]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`/api/agent/assignments/${b.dataset.acc}/accept`)).then(() => { ST.toast('Assignment accepted', 'ok'); load(); }).catch((e) => ST.toast(ST.errorText(e), 'bad'))));
    tab.querySelectorAll('[data-rej]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: 'Reject assignment', submitLabel: 'Reject', submitClass: 'btn-danger', body: field('reason', 'Reason', '<input name="reason" required placeholder="e.g. Vehicle issue, outside my zone">'), onSubmit: async (fd) => { await ST.post(`/api/agent/assignments/${b.dataset.rej}/reject`, { reason: fd.get('reason') }); load(); } })));
    tab.querySelectorAll('[data-do]').forEach((b) => b.addEventListener('click', () => doAction(b.dataset.do, b.dataset.s, b)));
  }

  function renderMap(tab) {
    tab.innerHTML = '<div class="card card-pad"><div id="amap" class="map tall"></div><div class="small muted" style="margin-top:6px">Green: you · blue: drops · dark: warehouse</div></div>';
    if (S.map) S.map.remove();
    S.map = STMap.create(document.getElementById('amap'), { zoom: 12 });
    const pts = [];
    S.data.active.forEach((s) => {
      if (s.dest_lat != null) { L.marker([s.dest_lat, s.dest_lng], { icon: STMap.homeIcon() }).addTo(S.map).bindPopup(`${esc(s.shipment_number)}<br>${esc(s.customer_name)}`); pts.push([s.dest_lat, s.dest_lng]); }
      if (s.status === 'DRIVER_ASSIGNED') { L.marker([s.pickup_lat, s.pickup_lng], { icon: STMap.warehouseIcon() }).addTo(S.map); pts.push([s.pickup_lat, s.pickup_lng]); }
    });
    if (S.lastFix) { L.marker([S.lastFix.lat, S.lastFix.lng], { icon: STMap.agentIcon({ source: S.mode }) }).addTo(S.map); pts.push([S.lastFix.lat, S.lastFix.lng]); }
    STMap.fit(S.map, pts);
  }

  async function renderHistory(tab) {
    tab.innerHTML = '<div class="spinner"></div>';
    const { history } = await ST.get('/api/agent/history');
    tab.innerHTML = history.length ? `<div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Shipment</th><th>Delivered</th><th>Recipient</th><th>COD</th></tr></thead><tbody>${history.map((h) => `<tr><td class="mono small">${esc(h.shipment_number)}<div class="muted">${esc(h.dest_city)} ${esc(h.dest_pincode)}</div></td><td class="small">${ST.dt(h.delivered_at)}</td><td class="small">${esc(h.recipient_name || '—')}</td><td class="small">${h.cod_amount_paise ? `${rupee(h.cod_amount_paise)} ${ST.badge(h.cod_status)}` : '—'}</td></tr>`).join('')}</tbody></table></div></div>` : ST.emptyState('clipboard', 'No completed deliveries yet', 'Completed deliveries appear here with proof details.');
  }

  function currentFix() {
    return S.lastFix && (Date.now() - new Date(S.lastFix.at)) < 5 * 60000 ? { lat: S.lastFix.lat, lng: S.lastFix.lng, locationSource: S.mode } : {};
  }

  async function doAction(kind, sn, btn) {
    const s = S.data.active.find((x) => x.shipment_number === sn);
    const reasonOpts = Object.entries(S.reasons).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
    const fix = currentFix();
    try {
      if (kind === 'pickup') { await ST.busy(btn, () => ST.post(`/api/agent/shipments/${sn}/pickup`, { lat: fix.lat, lng: fix.lng })); ST.toast('Pickup confirmed', 'ok'); if (!S.sharing) ST.toast('Tip: start sharing your location so the customer can follow the delivery.', 'info', 6000); return load(); }
      if (['IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(kind)) { await ST.busy(btn, () => ST.post(`/api/agent/shipments/${sn}/status`, { status: kind, lat: fix.lat, lng: fix.lng })); ST.toast(`${ST.human(kind)}`, 'ok'); return load(); }
      if (kind === 'delay') {
        return ST.modal({ title: 'Report a delay', submitLabel: 'Report delay', body: `${field('reasonCode', 'Reason', `<select name="reasonCode">${reasonOpts}</select>`)}${field('note', 'Details (shared with customer)', '<input name="note" maxlength="300">')}`,
          onSubmit: async (fd) => { await ST.post(`/api/agent/shipments/${sn}/status`, { status: 'DELAYED', reasonCode: fd.get('reasonCode'), note: fd.get('note') || undefined, ...fix }); ST.toast('Delay reported; customer notified', 'ok'); load(); } });
      }
      if (kind === 'fail') {
        return ST.modal({ title: 'Record failed delivery attempt', submitLabel: 'Record attempt', submitClass: 'btn-danger', body: `${field('reasonCode', 'Reason', `<select name="reasonCode">${reasonOpts}</select>`)}${field('note', 'What happened?', '<input name="note" maxlength="300" placeholder="Required for “Other”">')}`,
          onSubmit: async (fd) => { const r = await ST.post(`/api/agent/shipments/${sn}/attempt-failed`, { reasonCode: fd.get('reasonCode'), note: fd.get('note') || undefined, ...fix }); ST.toast(r.status === 'FAILED_DELIVERY' ? 'Maximum attempts reached — operations will decide next steps' : 'Attempt recorded; customer and operations notified', 'info', 6000); load(); } });
      }
      if (kind === 'deliver') return podModal(s);
    } catch (e) { ST.toast(ST.errorText(e), 'bad'); }
    return null;
  }

  function podModal(s) {
    const m = ST.modal({ title: `Proof of delivery · ${s.shipment_number}`, submitLabel: 'Complete delivery', submitClass: 'btn-ok',
      body: `<div class="form-grid">${field('recipientName', 'Received by', `<input name="recipientName" value="${esc(s.customer_name)}" required>`)}${field('recipientRelation', 'Relation', '<select name="recipientRelation"><option value="SELF">Customer</option><option value="FAMILY">Family</option><option value="NEIGHBOUR">Neighbour</option><option value="SECURITY">Security / reception</option><option value="COLLEAGUE">Colleague</option><option value="OTHER">Other</option></select>')}</div>
        ${field('deliveryCode', '4-digit delivery code from customer', '<input name="deliveryCode" inputmode="numeric" maxlength="4" pattern="\\d{4}" required class="mono" style="font-size:22px;letter-spacing:.3em">', 'The customer sees this code in their order page.')}
        ${s.cod_amount_paise ? field('codCollected', `Cash collected (must be ${rupee(s.cod_amount_paise)})`, '<input name="codCollected" inputmode="decimal" required placeholder="Enter amount in ₹">') : '<div class="alert alert-info" style="margin-bottom:12px">Prepaid order — do not collect cash.</div>'}
        ${field('photo', 'Photo (optional)', '<input type="file" name="photo" accept="image/jpeg,image/png,image/webp" capture="environment">', 'JPEG/PNG/WebP up to 4 MB.')}
        <div class="field"><label>Signature (optional)</label><canvas class="sig-pad" id="sig" aria-label="Signature pad"></canvas><button type="button" class="linklike small" id="sig-clear">Clear signature</button></div>
        <label class="check"><input type="checkbox" name="agentConfirmed" required> I confirm I handed over the package to the person named above.</label>
        <div class="small muted" style="margin-top:8px">GPS at handover: ${S.lastFix ? `${S.lastFix.lat.toFixed(5)}, ${S.lastFix.lng.toFixed(5)} (${S.mode === 'SIMULATED' ? 'simulated' : 'device'})` : 'not available — start location sharing to attach it'}</div>`,
      onSubmit: async (fd, wrap) => {
        if (!fd.get('agentConfirmed')) throw new ST.ApiError(400, { error: { message: 'Please confirm the handover', details: {} } });
        const form = new FormData();
        ['recipientName', 'recipientRelation', 'deliveryCode'].forEach((k) => form.append(k, fd.get(k)));
        form.append('agentConfirmed', 'true');
        if (s.cod_amount_paise) form.append('codCollectedPaise', String(Math.round(Number(String(fd.get('codCollected')).replace(/[₹,\s]/g, '')) * 100)));
        const fix = currentFix(); if (fix.lat != null) { form.append('lat', fix.lat); form.append('lng', fix.lng); form.append('locationSource', fix.locationSource); }
        const photo = fd.get('photo'); if (photo && photo.size) form.append('photo', photo);
        const canvas = wrap.querySelector('#sig'); if (canvas.dataset.signed === '1') form.append('signature', canvas.toDataURL('image/png'));
        await ST.api('POST', `/api/agent/shipments/${s.shipment_number}/deliver`, undefined, { form });
        ST.toast('Delivered — proof recorded', 'ok'); load();
      } });
    // Signature pad
    const c = m.el.querySelector('#sig'); const ctx = c.getContext('2d');
    const size = () => { const r = c.getBoundingClientRect(); c.width = r.width * devicePixelRatio; c.height = r.height * devicePixelRatio; ctx.scale(devicePixelRatio, devicePixelRatio); ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.strokeStyle = '#0b1b33'; };
    setTimeout(size, 30);
    let drawing = false;
    const pos = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener('pointerdown', (e) => { drawing = true; c.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
    c.addEventListener('pointermove', (e) => { if (!drawing) return; ctx.lineTo(...pos(e)); ctx.stroke(); c.dataset.signed = '1'; });
    c.addEventListener('pointerup', () => { drawing = false; });
    m.el.querySelector('#sig-clear').addEventListener('click', () => { ctx.clearRect(0, 0, c.width, c.height); c.dataset.signed = ''; });
  }

  // ---------------- Location sharing ----------------
  function setStatus(st) { if (S.status === st) return; S.status = st; if (S.me) render(); }

  async function send(point) {
    if (!navigator.onLine) { S.queue.push(point); S.queue = S.queue.slice(-50); persistQueue(); setStatus('offline'); return; }
    try {
      const r = await ST.post('/api/agent/location', point);
      if (r && r.throttled) return;
      setStatus(point.source === 'SIMULATED' ? 'sim' : 'live');
    } catch (e) {
      if (e.status === 409) { stopSharing('stopped'); ST.toast('Location sharing stopped: you have no active deliveries.', 'info', 6000); return; }
      if (e.status === 0) { S.queue.push(point); S.queue = S.queue.slice(-50); persistQueue(); setStatus('offline'); return; }
      ST.toast(ST.errorText(e), 'bad');
    }
  }
  function persistQueue() { try { localStorage.setItem(QKEY, JSON.stringify(S.queue)); } catch (_) { /* ignore */ } }
  async function flushQueue() {
    while (S.queue.length && navigator.onLine) {
      const p = S.queue.shift(); persistQueue();
      try { await ST.post('/api/agent/location', p); await new Promise((r) => setTimeout(r, 2700)); } catch (e) { if (e.status === 0) { S.queue.unshift(p); persistQueue(); break; } }
    }
  }
  window.addEventListener('online', () => { flushQueue(); if (S.sharing) setStatus(S.mode === 'SIMULATED' ? 'sim' : 'live'); });
  window.addEventListener('offline', () => { if (S.sharing) setStatus('offline'); });

  function onFix(lat, lng, accuracy, speed, source) {
    S.lastFix = { lat, lng, accuracy, at: new Date().toISOString() };
    const meta = document.getElementById('gps-meta'); if (meta) meta.textContent = `Last fix just now · ${lat.toFixed(5)}, ${lng.toFixed(5)}${accuracy ? ` · ±${Math.round(accuracy)} m` : ''}`;
    if (Date.now() - S.lastSent < 8000) return; // ~1 ping / 8 s keeps battery & bandwidth reasonable
    S.lastSent = Date.now();
    send({ lat, lng, accuracy: accuracy ?? undefined, speed: speed ?? undefined, source, recordedAt: new Date().toISOString() });
  }

  function startSharing() {
    if (!S.data.active.some((s) => ['DRIVER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED', 'DELIVERY_ATTEMPTED'].includes(s.status))) { ST.toast('Accept a delivery first — location is only shared during active deliveries.', 'info', 6000); return; }
    S.sharing = true; S.lastSent = 0;
    if (S.mode === 'DEVICE') {
      if (!('geolocation' in navigator) || !window.isSecureContext) { S.sharing = false; ST.toast('Device GPS needs a browser with location support over HTTPS. Use Simulation for the demo.', 'bad', 7000); return render(); }
      setStatus('waiting');
      S.watchId = navigator.geolocation.watchPosition((p) => onFix(p.coords.latitude, p.coords.longitude, p.coords.accuracy, p.coords.speed, 'DEVICE'),
        (err) => { if (err.code === 1) { stopSharing('denied'); ST.toast('Location permission denied. Enable it in browser settings, or use Simulation.', 'bad', 7000); } },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
    } else {
      // Simulation: walk from current/warehouse position towards the next drop, labelled SIMULATED
      const target = S.data.active.find((s) => s.dest_lat != null && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED'].includes(s.status)) || S.data.active.find((s) => s.status === 'DRIVER_ASSIGNED');
      let cur = S.lastFix ? [S.lastFix.lat, S.lastFix.lng] : [target ? Number(target.pickup_lat) : 13.0285, target ? Number(target.pickup_lng) : 77.5197];
      const dest = target && target.status !== 'DRIVER_ASSIGNED' && target.dest_lat != null ? [Number(target.dest_lat), Number(target.dest_lng)] : (target ? [Number(target.pickup_lat), Number(target.pickup_lng)] : cur);
      const tick = () => {
        const dLat = dest[0] - cur[0]; const dLng = dest[1] - cur[1];
        const dist = Math.hypot(dLat, dLng);
        const step = Math.min(dist, 0.0022); // ~250 m per tick
        cur = dist > 0.00005 ? [cur[0] + (dLat / dist) * step + (Math.random() - 0.5) * 0.0002, cur[1] + (dLng / dist) * step + (Math.random() - 0.5) * 0.0002] : cur;
        onFix(cur[0], cur[1], 15, 6.5, 'SIMULATED');
      };
      setStatus('sim'); tick();
      S.simTimer = setInterval(tick, 9000);
    }
    render();
  }
  function stopSharing(status = 'off') {
    if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
    if (S.simTimer) clearInterval(S.simTimer);
    S.watchId = null; S.simTimer = null; S.sharing = false; S.status = status;
    if (S.me) render();
  }

  async function boot() {
    const u = await ST.me(true);
    if (!u || u.role !== 'AGENT') return loginScreen(u ? 'This account is not a delivery partner account.' : '');
    try { await load(); } catch (e) { if (e.status === 401 || e.status === 403) return loginScreen('Please sign in again.'); throw e; }
    if (S.data.active[0]) { try { S.reasons = (await ST.get(`/api/agent/shipments/${S.data.active[0].shipment_number}`)).reasons; } catch (_) { /* fallback below */ } }
    S.reasons = S.reasons || { RECIPIENT_UNAVAILABLE: 'Recipient unavailable', INCORRECT_ADDRESS: 'Incorrect or incomplete address', CUSTOMER_RESCHEDULE: 'Customer requested rescheduling', WEATHER_OPERATIONAL: 'Weather or operational delay', COURIER_EXCEPTION: 'Courier exception', VEHICLE_BREAKDOWN: 'Vehicle breakdown', CUSTOMER_REFUSED: 'Customer refused delivery', COD_NOT_READY: 'Cash on delivery amount not ready', OTHER: 'Other (documented reason)' };
    flushQueue();
    try {
      const sock = await ST.socket();
      let t = null;
      const refresh = () => { clearTimeout(t); t = setTimeout(() => { if (!document.querySelector('.modal-backdrop')) load().catch(() => {}); }, 500); };
      sock.on('assignment:new', () => { ST.toast('New assignment received', 'info'); refresh(); });
      sock.on('assignment:update', refresh);
      sock.on('notification', refresh);
    } catch (_) { /* realtime optional */ }
    setInterval(() => { if (!document.hidden && !document.querySelector('.modal-backdrop')) load().catch(() => {}); }, 60000);
  }
  boot();
})();
