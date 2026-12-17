/* Admin views (everything except shipment detail). All numbers come from the API. */
(function () {
  'use strict';
  const { esc, rupee, field } = ST;
  const A = window.Admin;
  const V = A.views;
  const qsFrom = (obj) => new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== '' && v != null)).toString();

  // ---------------- Dashboard ----------------
  V.dashboard = async (el) => {
    A.setTitle('Operations command center');
    const [d, exc, ov, dp] = await Promise.all([ST.get('/api/admin/dashboard'), ST.get('/api/admin/exceptions'), ST.get('/api/admin/intel/overview'), ST.get('/api/admin/intel/dispatch')]);
    const k = d.kpis;
    const tile = (label, value, hint, href, cls = '') => `<a class="card kpi ${cls}" href="${href}" style="color:inherit;text-decoration:none"><div class="label">${label}</div><div class="value">${value}</div><div class="hint">${hint}</div></a>`;
    el.innerHTML = `
      <div class="kpi-grid">
        ${tile('Total orders', k.total_orders, `${k.orders_today} today`, '#/orders')}
        ${tile('Active shipments', k.active_shipments, 'Not yet delivered / closed', '#/shipments?status=ACTIVE')}
        ${tile('Unassigned', k.unassigned, 'Ready for dispatch, no agent', '#/shipments?status=UNASSIGNED', k.unassigned ? 'warnish' : '')}
        ${tile('In progress', k.in_progress, 'Assigned → out for delivery', '#/shipments?status=ACTIVE')}
        ${tile('Delayed', k.delayed_count, 'Flagged or Delayed status', '#/shipments?delayed=1', k.delayed_count ? 'alertish' : '')}
        ${tile('Failed attempts', k.failed_attempts, `${k.ndr_open} NDR open`, '#/exceptions', k.failed_attempts ? 'alertish' : '')}
        ${tile('RTO', k.rto, 'Returning / returned to origin', '#/shipments?status=EXCEPTIONS')}
        ${tile('Returns in progress', k.returns_in_progress, 'Customer returns', '#/returns')}
        ${tile('Delivered', k.delivered, 'All time', '#/shipments?status=DELIVERED')}
        ${tile('Agents available', `${k.agents_available}<span class="muted" style="font-size:16px"> / ${k.agents_total}</span>`, `${k.agents_busy} busy`, '#/agents')}
      </div>
      <div class="split-3" style="margin-top:14px">
        <section class="card card-pad"><div class="row between"><b>Stock-out risk</b><a class="small" href="#/stockouts">Details</a></div>
          <div class="stat-line"><span>${A.lvl('CRITICAL')}</span><b>${ov.risk.CRITICAL || 0}</b></div><div class="stat-line"><span>${A.lvl('HIGH')}</span><b>${ov.risk.HIGH || 0}</b></div>
          <div class="stat-line"><span>Open reorder suggestions</span><b>${ov.recommendations.open}</b></div>${ov.top[0] ? `<p class="small muted" style="margin:8px 0 0">${esc(ov.top[0].name)}: ${esc(ov.top[0].reason || '')}</p>` : ''}</section>
        <section class="card card-pad"><div class="row between"><b>Auto-dispatch</b><a class="small" href="#/dispatch">Details</a></div>
          <div class="stat-line"><span>Status</span><b>${dp.settings.autoAssignEnabled ? (dp.settings.paused ? 'Paused' : 'Running') : 'Off'}</b></div>
          <div class="stat-line"><span>Queued / waiting for capacity</span><b>${dp.kpis.pending} / ${dp.kpis.waitingCapacity}</b></div>
          <div class="stat-line"><span>Free agent slots</span><b>${dp.kpis.availableCapacity}</b></div></section>
        <section class="card card-pad"><div class="row between"><b>Purchasing &amp; stock</b><a class="small" href="#/purchase-orders">Details</a></div>
          <div class="stat-line"><span>Open purchase orders</span><b>${ov.purchaseOrders.reduce((a, p) => a + p.n, 0)}</b></div>
          <div class="stat-line"><span>Counts awaiting approval</span><b>${ov.pendingCounts}</b></div>
          <div class="stat-line"><span>Stock value (cost)</span><b>${rupee(ov.stock.valueAtCostPaise)}</b></div></section>
      </div>
      <div class="grid grid-2" style="margin-top:14px">
        <section class="card"><div class="card-head"><h3>Orders — last 14 days</h3><span class="small muted">from orders table</span></div><div class="card-body">${A.barChart(A.lastDays(d.dailyOrders, 14), { label: (r) => r.date.slice(8), value: (r) => r.count })}</div></section>
        <section class="card"><div class="card-head"><h3>Shipments by status</h3></div><div class="card-body">${d.statusBreakdown.length ? d.statusBreakdown.sort((a, b) => b.count - a.count).map((s) => { const tot = d.statusBreakdown.reduce((x, y) => x + y.count, 0); return `<div style="margin-bottom:10px"><div class="row between small"><span>${ST.badge(s.status, s.label)}</span><b>${s.count}</b></div><div class="bar" style="margin-top:4px"><i style="width:${(s.count / tot) * 100}%"></i></div></div>`; }).join('') : '<div class="empty small">No shipments yet</div>'}</div></section>
      </div>
      <div class="grid grid-2" style="margin-top:18px">
        <section class="card"><div class="card-head"><h3>Exception queue</h3><a href="#/exceptions" class="small">Open queue →</a></div>
          <div class="table-wrap"><table class="table"><tbody>${exc.alerts.slice(0, 8).map((a) => `<tr class="clickable" data-go="#/shipments/${esc(a.shipment_number)}"><td>${ST.badge(a.severity)}</td><td><b>${esc(ST.human(a.alert_type))}</b><div class="small muted">${esc(a.message)}</div></td><td class="mono small">${esc(a.shipment_number)}</td><td class="small muted">${ST.rel(a.created_at)}</td></tr>`).join('') || `<tr><td>${ST.emptyState('check', 'No open alerts', 'Everything is moving.')}</td></tr>`}</tbody></table></div></section>
        <section class="card"><div class="card-head"><h3>Products to watch</h3><a href="#/stockouts" class="small">Stock-out predictions →</a></div><div class="card-body">${ov.top.length ? ov.top.map((l) => `<div class="stat-line"><span><a href="#/inventory-intel/${l.id}">${esc(l.name)}</a> ${A.lvl(l.level)}<div class="small muted">${esc(l.action || l.reason || '')}</div></span><b>${l.available} left</b></div>`).join('') : '<div class="muted small">No product is projected to run short.</div>'}
          <div class="divider"></div><div class="row"><span class="small muted">Pending customer requests</span><b>${k.pending_requests}</b><span class="small muted" style="margin-left:16px">Open delivery alerts</span><b>${k.open_alerts}</b></div></div></section>
      </div>`;
    el.querySelectorAll('[data-go]').forEach((r) => r.addEventListener('click', () => A.go(r.dataset.go)));
  };

  // ---------------- Orders (WISMO) ----------------
  V.orders = async (el, orderNumber) => {
    if (orderNumber) return orderDetail(el, orderNumber);
    A.setTitle('Orders & WISMO search');
    const f = { q: '', status: '', payment: '', from: '', to: '', page: 1, ...Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')) };
    const draw = async () => {
      const r = await ST.get(`/api/admin/orders?${qsFrom({ ...f, pageSize: 20 })}`);
      const pg = A.pager(r, (p) => { f.page = p; draw(); });
      el.querySelector('#res').innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>Order</th><th>Customer</th><th>Destination</th><th>Status</th><th>Payment</th><th class="num">Total</th><th>Placed</th></tr></thead><tbody>
        ${r.orders.map((o) => `<tr class="clickable" data-go="#/orders/${esc(o.order_number)}"><td class="mono"><b>${esc(o.order_number)}</b>${o.source === 'API' ? '<div><span class="badge b-violet plain">API</span></div>' : ''}</td><td>${esc(o.customer_name)}<div class="small muted">${esc(o.customer_phone)}</div></td><td class="small">${esc(o.city)} ${esc(o.pincode)}</td><td>${ST.badge(o.status)}${o.shipment_count > 1 ? `<div class="small muted">${o.shipment_count} shipments</div>` : ''}</td><td>${ST.badge(o.payment_status)}</td><td class="num">${rupee(o.total_paise)}</td><td class="small">${ST.dt(o.created_at)}</td></tr>`).join('') || `<tr><td colspan="7">${ST.emptyState('search', 'No orders match', 'Try another search.')}</td></tr>`}
      </tbody></table></div>${pg.html}`;
      pg.wire(el); el.querySelectorAll('[data-go]').forEach((r2) => r2.addEventListener('click', () => A.go(r2.dataset.go)));
    };
    el.innerHTML = `<div class="card"><div class="card-head"><form class="filters" id="ff" style="width:100%">
        <div class="field" style="flex:1;min-width:240px"><label>Search</label><input name="q" value="${esc(f.q)}" placeholder="Order ID, tracking ID, courier AWB, phone, email, name"></div>
        <div class="field"><label>Order status</label><select name="status"><option value="">All</option>${['PLACED', 'CONFIRMED', 'IN_FULFILMENT', 'PARTIALLY_DELIVERED', 'DELIVERED', 'EXCEPTION', 'CANCELLED', 'RETURNED'].map((s) => `<option ${f.status === s ? 'selected' : ''} value="${s}">${ST.human(s)}</option>`).join('')}</select></div>
        <div class="field"><label>Payment</label><select name="payment"><option value="">All</option><option value="COD">COD</option><option value="PREPAID_DEMO">Demo prepaid</option></select></div>
        <div class="field"><label>From</label><input type="date" name="from" value="${esc(f.from)}"></div><div class="field"><label>To</label><input type="date" name="to" value="${esc(f.to)}"></div>
        <button class="btn">Search</button></form></div><div id="res"><div class="spinner"></div></div></div>`;
    el.querySelector('#ff').addEventListener('submit', (e) => { e.preventDefault(); Object.assign(f, Object.fromEntries(new FormData(e.target)), { page: 1 }); draw(); });
    await draw();
  };

  async function orderDetail(el, n) {
    A.setTitle(`Order ${n}`);
    const { order: o } = await ST.get(`/api/admin/orders/${encodeURIComponent(n)}`);
    el.innerHTML = `<div class="row between" style="margin-bottom:14px"><div><a href="#/orders" class="small">← Orders</a><h2 style="margin:4px 0 0" class="mono">${esc(o.orderNumber)}</h2><div class="small muted">Placed ${ST.dt(o.createdAt)} · ${esc(o.source === 'API' ? 'External API' : 'Storefront')}</div></div><div class="row">${ST.badge(o.status)}${ST.badge(o.payment.status)}</div></div>
      <div class="split"><div class="stack">${o.shipments.map((s) => `<section class="card"><div class="card-head"><div><a class="mono" href="#/shipments/${esc(s.shipmentNumber)}"><b>${esc(s.shipmentNumber)}</b></a> <span class="small muted">${s.packages.map((p) => p.packageNumber).join(', ')}</span></div><div class="row">${s.isDelayed ? '<span class="badge b-amber">Delayed</span>' : ''}${ST.badge(s.status, s.label)}</div></div>
        <div class="card-body small"><div class="grid grid-3"><div><b>ETA</b><br>${s.eta ? `${ST.dt(s.eta.at)}<br><span class="muted">${esc(s.eta.basis)}</span>` : '—'}</div><div><b>Last update</b><br>${ST.rel(s.lastUpdateAt)}</div><div><b>Agent / courier</b><br>${s.agent ? esc(s.agent.name) : (s.courier ? esc(s.courier.name) : 'Unassigned')}</div></div>
        <div style="margin-top:10px">${s.packages.flatMap((p) => p.items).map((i) => `${esc(i.name)} × ${i.quantity}`).join(' · ')}</div>${s.delayReason && s.isDelayed ? `<div class="alert alert-warn" style="margin-top:10px">${esc(s.delayReason)}</div>` : ''}
        <div style="margin-top:10px"><a class="btn btn-sm btn-secondary" href="#/shipments/${esc(s.shipmentNumber)}">Open shipment</a></div></div></section>`).join('')}
        ${o.returns.length ? `<section class="card card-pad"><h3>Returns</h3>${o.returns.map((r) => `<div class="row between"><span class="mono">${esc(r.returnNumber)}</span>${ST.badge(r.status, r.label)}</div>`).join('')}</section>` : ''}
        ${o.requests.length ? `<section class="card"><div class="card-head"><h3>Customer requests</h3></div><div class="table-wrap"><table class="table"><tbody>${o.requests.map((r) => `<tr><td class="mono small">${esc(r.request_number)}</td><td>${esc(ST.human(r.request_type))}</td><td>${ST.badge(r.status)}</td><td class="small">${esc(r.resolution_note || '')}</td><td class="small muted">${ST.dt(r.created_at)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
      </div><div class="stack">
        <section class="card card-pad"><h3>Customer</h3><div><b>${esc(o.customer.name)}</b></div><div>${esc(o.customer.phone)} · ${esc(o.customer.email)}</div><div class="divider"></div>
          <div>${esc(o.address.line)}${o.address.landmark ? `, ${esc(o.address.landmark)}` : ''}<br>${esc(o.address.city)}, ${esc(o.address.state)} ${esc(o.address.pincode)}</div>
          <div class="small muted" style="margin-top:6px">Location: ${esc(ST.human(o.address.locationSource))}${o.address.lat != null ? ` · ${o.address.lat}, ${o.address.lng}` : ''}</div>
          ${o.deliveryInstructions ? `<div class="small" style="margin-top:6px">“${esc(o.deliveryInstructions)}”</div>` : ''}</section>
        <section class="card card-pad"><h3>Items & payment</h3>${o.items.map((i) => `<div class="row between small"><span>${esc(i.name)} × ${i.quantity}</span><span>${rupee(i.lineTotalPaise)}</span></div>`).join('')}<div class="divider"></div><div class="row between"><b>Total</b><b>${rupee(o.payment.totalPaise)}</b></div><div class="small muted">${esc(o.payment.note)}</div></section>
        <section class="card card-pad"><h3>Support</h3>${o.complaints.map((c) => `<div class="small" style="margin-bottom:8px"><span class="mono">${esc(c.complaint_number)}</span> ${ST.badge(c.status)}<br>${esc(c.description)}</div>`).join('') || '<div class="small muted">No complaints recorded.</div>'}
          <button class="btn btn-sm btn-secondary" id="log-c">Log a complaint / call</button></section>
      </div></div>`;
    el.querySelector('#log-c').addEventListener('click', () => complaintModal(o.orderNumber));
  }

  function complaintModal(orderNumber) {
    ST.modal({ title: 'Log customer contact', submitLabel: 'Save complaint', body: `${field('orderNumber', 'Order', `<input name="orderNumber" value="${esc(orderNumber || '')}" required>`)}
      <div class="form-grid">${field('category', 'Category', '<select name="category"><option value="WISMO">Where is my order</option><option value="DELAY">Delay</option><option value="DAMAGED">Damaged</option><option value="WRONG_ITEM">Wrong item</option><option value="AGENT_BEHAVIOUR">Agent behaviour</option><option value="REFUND">Refund</option><option value="OTHER">Other</option></select>')}
      ${field('channel', 'Channel', '<select name="channel"><option value="PHONE">Phone</option><option value="EMAIL">Email</option><option value="CHAT">Chat</option></select>')}</div>${field('description', 'Notes', '<textarea name="description" required></textarea>')}`,
    onSubmit: async (fd) => { const r = await ST.post('/api/admin/complaints', Object.fromEntries(fd)); ST.toast(`Complaint ${r.complaintNumber} logged`, 'ok'); A.refresh(); } });
  }

  // ---------------- Shipments list ----------------
  V.shipments = async (el, number) => {
    if (number) return A.shipmentDetail(el, number.split('?')[0]);
    A.setTitle('Shipments');
    const f = { q: '', status: '', courier: '', agent: '', delayed: '', from: '', to: '', page: 1, ...Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')) };
    const draw = async () => {
      const r = await ST.get(`/api/admin/shipments?${qsFrom({ ...f, pageSize: 25 })}`);
      const pg = A.pager(r, (p) => { f.page = p; draw(); });
      el.querySelector('#res').innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>Shipment</th><th>Status</th><th>Destination</th><th>Agent / courier</th><th>ETA</th><th>Last update</th><th>COD</th></tr></thead><tbody>
        ${r.shipments.map((s) => `<tr class="clickable" data-go="#/shipments/${esc(s.shipment_number)}"><td><b class="mono">${esc(s.shipment_number)}</b><div class="small muted mono">${esc(s.order_number)} · ${esc(s.customer_name)}</div></td>
          <td>${ST.badge(s.status, s.label)}${s.is_delayed && !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(s.status) ? '<div><span class="badge b-amber plain">Delayed</span></div>' : ''}${s.attempt_count && s.status !== 'DELIVERED' ? `<div class="small muted">${s.attempt_count} attempt(s)</div>` : ''}</td>
          <td class="small">${esc(s.dest_city)} ${esc(s.dest_pincode)}</td>
          <td class="small">${s.fulfilment_mode === 'COURIER' ? `${esc(s.courier)}<div class="mono muted">${esc(s.external_tracking_number)}</div>` : (s.agent ? `${esc(s.agent)} <span class="muted">${esc(s.agent_code)}</span>` : (s.assignment_status === 'OFFERED' ? '<span class="badge b-violet plain">Offer pending</span>' : '<span class="muted">Unassigned</span>'))}</td>
          <td class="small">${s.eta_at ? ST.dt(s.eta_at) : '—'}<div class="muted">${esc(ST.human(s.eta_basis || ''))}</div></td><td class="small">${ST.rel(s.last_event_at)}</td>
          <td class="small">${s.cod_amount_paise ? `${rupee(s.cod_amount_paise)}<br>${ST.badge(s.cod_status)}` : '<span class="muted">—</span>'}</td></tr>`).join('') || `<tr><td colspan="7">${ST.emptyState('inbox', 'No shipments match', 'Adjust the filters.')}</td></tr>`}
      </tbody></table></div>${pg.html}`;
      pg.wire(el); el.querySelectorAll('[data-go]').forEach((r2) => r2.addEventListener('click', () => A.go(r2.dataset.go)));
    };
    el.innerHTML = `<div class="card"><div class="card-head"><form class="filters" id="ff" style="width:100%">
        <div class="field" style="flex:1;min-width:220px"><label>Search</label><input name="q" value="${esc(f.q)}" placeholder="Tracking ID, order ID, AWB, phone, PIN"></div>
        <div class="field"><label>Status</label><select name="status"><option value="">All</option>${A.statusOptions(f.status, [['ACTIVE', '— Active (not closed)'], ['UNASSIGNED', '— Unassigned'], ['EXCEPTIONS', '— Exceptions']])}</select></div>
        <div class="field"><label>Courier</label><select name="courier"><option value="">All</option>${A.meta.couriers.map((c) => `<option value="${esc(c.code)}" ${f.courier === c.code ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Agent</label><select name="agent"><option value="">All</option>${A.agentOptions(f.agent)}</select></div>
        <div class="field"><label>From</label><input type="date" name="from" value="${esc(f.from)}"></div><div class="field"><label>To</label><input type="date" name="to" value="${esc(f.to)}"></div>
        <label class="check" style="margin-bottom:10px"><input type="checkbox" name="delayed" value="1" ${f.delayed === '1' ? 'checked' : ''}> Delayed only</label>
        <button class="btn">Apply</button><a class="btn btn-secondary" href="/api/admin/reports/shipments.csv${f.from || f.to ? `?${qsFrom({ from: f.from, to: f.to })}` : ''}">⬇ CSV report</a></form></div><div id="res"><div class="spinner"></div></div></div>`;
    el.querySelector('#ff').addEventListener('submit', (e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); Object.assign(f, { delayed: '' }, d, { page: 1 }); draw(); });
    await draw();
  };

  // ---------------- Live map ----------------
  V['live-map'] = async (el) => {
    A.setTitle('Live tracking map');
    const d = await ST.get('/api/admin/live-map');
    const stale = (a) => !a.last_location_at || (Date.now() - new Date(a.last_location_at)) > 10 * 60000;
    el.innerHTML = `<div class="split"><div class="card card-pad"><div id="lm" class="map tall"></div><div class="small muted" style="margin-top:8px">Agent pins: green = device GPS · purple = <span class="tag-demo">SIMULATED</span> · grey = stale (&gt;10 min) · blue = active destinations</div></div>
      <div class="card"><div class="card-head"><h3>Agents</h3></div><div class="table-wrap"><table class="table"><tbody>${d.agents.map((a) => `<tr><td><b>${esc(a.full_name)}</b><div class="small muted">${esc(a.agent_code)}</div></td><td>${ST.badge(a.availability)}</td><td class="small">${a.last_location_source === 'SIMULATED' ? '<span class="tag-demo">SIM</span> ' : ''}${ST.rel(a.last_location_at)}${stale(a) ? ' <span class="badge b-grey plain">stale</span>' : ''}</td></tr>`).join('') || `<tr><td>${ST.emptyState('bike', 'No agent locations yet', 'Agents appear when they share GPS.')}</td></tr>`}</tbody></table></div>
      <div class="card-head"><h3>Active shipments (${d.shipments.length})</h3></div><div class="table-wrap" style="max-height:300px;overflow:auto"><table class="table"><tbody>${d.shipments.map((s) => `<tr class="clickable" data-go="#/shipments/${esc(s.shipment_number)}"><td class="mono small">${esc(s.shipment_number)}</td><td>${ST.badge(s.status, s.label)}</td><td class="small">${esc(s.agent_code || '—')}</td></tr>`).join('')}</tbody></table></div></div></div>`;
    el.querySelectorAll('[data-go]').forEach((r) => r.addEventListener('click', () => A.go(r.dataset.go)));
    const map = STMap.create(el.querySelector('#lm'), { zoom: 11 });
    const markers = new Map(); const pts = [];
    d.agents.forEach((a) => {
      const m = L.marker([a.last_lat, a.last_lng], { icon: STMap.agentIcon({ source: a.last_location_source, stale: stale(a) }) }).addTo(map).bindPopup(`<b>${esc(a.full_name)}</b><br>${esc(a.agent_code)} · ${a.last_location_source === 'SIMULATED' ? 'simulated GPS' : 'device GPS'}<br>${ST.rel(a.last_location_at)}`);
      markers.set(a.agent_code, m); pts.push([a.last_lat, a.last_lng]);
    });
    d.shipments.filter((s) => s.dest_lat != null).forEach((s) => { L.marker([s.dest_lat, s.dest_lng], { icon: STMap.homeIcon() }).addTo(map).bindPopup(`<b>${esc(s.shipment_number)}</b><br>${esc(s.label)}<br>${esc(s.dest_city)} ${esc(s.dest_pincode)}`); pts.push([s.dest_lat, s.dest_lng]); });
    STMap.fit(map, pts);
    A.onLocation = () => { if (A.current && A.current.name === 'live-map') A.refresh(); };
  };

  // ---------------- Exceptions ----------------
  V.exceptions = async (el) => {
    A.setTitle('Exception queue');
    const d = await ST.get('/api/admin/exceptions');
    const reqDetails = (r) => {
      const p = r.payload || {};
      if (r.request_type === 'ADDRESS_CHANGE') return `${esc(p.line)}, ${esc(p.city)} ${esc(p.pincode)}${p.lat != null ? ' (map pin)' : ''}`;
      if (r.request_type === 'RESCHEDULE') return `${esc(p.date)} · ${esc(ST.human(p.slot))}${p.note ? ` — ${esc(p.note)}` : ''}`;
      if (r.request_type === 'CANCELLATION') return esc(p.reason);
      return esc(p.note || p.instructions || '');
    };
    el.innerHTML = `
      <section class="card"><div class="card-head"><h3>Failed deliveries / NDR (${d.ndr.length})</h3><span class="small muted">Decide: re-attempt, reassign, return to origin</span></div><div class="table-wrap"><table class="table"><thead><tr><th>Shipment</th><th>Attempt</th><th>Reason</th><th>Customer response</th><th></th></tr></thead><tbody>
        ${d.ndr.map((n) => `<tr><td><a class="mono" href="#/shipments/${esc(n.shipment_number)}">${esc(n.shipment_number)}</a><div class="small muted">${esc(n.customer_name)}</div></td><td>#${n.attempt_no}<div class="small muted">${ST.rel(n.attempted_at)}</div></td><td class="small">${esc(ST.human(n.reason_code))}${n.reason_note ? `<br><span class="muted">${esc(n.reason_note)}</span>` : ''}</td>
          <td class="small">${n.customer_response ? `<b>${esc(ST.human(n.customer_response))}</b>${n.customer_response_note ? `<br>${esc(n.customer_response_note)}` : ''}` : '<span class="muted">Awaiting customer</span>'}</td>
          <td class="row" style="gap:6px">${n.status === 'DELIVERY_ATTEMPTED' ? `<button class="btn btn-sm" data-ndr="REATTEMPT" data-s="${esc(n.shipment_number)}">Re-attempt</button>` : ''}<button class="btn btn-sm btn-secondary" data-ndr="REASSIGN" data-s="${esc(n.shipment_number)}">Reassign</button><button class="btn btn-sm btn-danger" data-ndr="RTO" data-s="${esc(n.shipment_number)}">RTO</button></td></tr>`).join('') || `<tr><td colspan="5" class="muted small">No failed deliveries awaiting action.</td></tr>`}</tbody></table></div></section>
      <section class="card" style="margin-top:18px"><div class="card-head"><h3>Customer requests (${d.requests.length})</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Request</th><th>Type</th><th>Details</th><th>Shipment</th><th></th></tr></thead><tbody>
        ${d.requests.map((r) => `<tr><td class="mono small">${esc(r.request_number)}<div class="muted">${ST.rel(r.created_at)}</div></td><td>${esc(ST.human(r.request_type))}<div>${ST.badge(r.status)}</div></td><td class="small">${reqDetails(r)}</td><td class="small">${r.shipment_number ? `<a class="mono" href="#/shipments/${esc(r.shipment_number)}">${esc(r.shipment_number)}</a> ${ST.badge(r.shipment_status)}` : `<a class="mono" href="#/orders/${esc(r.order_number)}">${esc(r.order_number)}</a>`}</td>
          <td class="row" style="gap:6px">${r.status === 'REQUESTED' ? `<button class="btn btn-sm btn-ok" data-req="APPROVE" data-n="${esc(r.request_number)}">Approve</button><button class="btn btn-sm btn-secondary" data-req="REJECT" data-n="${esc(r.request_number)}">Reject</button>` : `<button class="btn btn-sm" data-courier="${esc(r.request_number)}" ${A.isAdmin() ? '' : 'disabled'}>Record courier confirmation</button>`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted small">No pending requests.</td></tr>'}</tbody></table></div></section>
      <section class="card" style="margin-top:18px"><div class="card-head"><h3>Delay & inactivity alerts (${d.alerts.length})</h3><span class="small muted">Raised automatically by the monitor — no progress is invented</span></div><div class="table-wrap"><table class="table"><thead><tr><th>Severity</th><th>Alert</th><th>Shipment</th><th>Raised</th><th></th></tr></thead><tbody>
        ${d.alerts.map((a) => `<tr><td>${ST.badge(a.severity)}</td><td><b>${esc(ST.human(a.alert_type))}</b><div class="small muted">${esc(a.message)}</div></td><td><a class="mono" href="#/shipments/${esc(a.shipment_number)}">${esc(a.shipment_number)}</a> ${ST.badge(a.shipment_status)}</td><td class="small">${ST.rel(a.created_at)} ${ST.badge(a.status)}</td>
          <td class="row" style="gap:6px">${a.status === 'OPEN' ? `<button class="btn btn-sm btn-secondary" data-alert="ack" data-id="${a.id}">Acknowledge</button>` : ''}<button class="btn btn-sm btn-ghost" data-alert="resolve" data-id="${a.id}">Resolve</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted small">No open alerts.</td></tr>'}</tbody></table></div></section>
      ${d.held.length ? `<section class="card" style="margin-top:18px"><div class="card-head"><h3>Held / RTO in progress</h3></div><div class="table-wrap"><table class="table"><tbody>${d.held.map((h) => `<tr><td><a class="mono" href="#/shipments/${esc(h.shipment_number)}">${esc(h.shipment_number)}</a></td><td>${ST.badge(h.status)}</td><td class="small">${esc(h.delay_reason || '')}</td><td class="small">${ST.rel(h.last_event_at)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}`;
    el.querySelectorAll('[data-ndr]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: `${ST.human(b.dataset.ndr)} · ${b.dataset.s}`, submitLabel: 'Confirm',
      body: `${b.dataset.ndr === 'REATTEMPT' ? field('scheduledDate', 'Re-attempt date (optional)', '<input type="date" name="scheduledDate">') : ''}${field('note', 'Note', '<input name="note" maxlength="300">')}`,
      onSubmit: async (fd) => { const p = Object.fromEntries(fd); if (!p.scheduledDate) delete p.scheduledDate; await ST.post(`/api/admin/shipments/${encodeURIComponent(b.dataset.s)}/ndr-action`, { action: b.dataset.ndr, ...p }); ST.toast('NDR action recorded', 'ok'); A.refresh(); } })));
    el.querySelectorAll('[data-req]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: `${b.dataset.req === 'APPROVE' ? 'Approve' : 'Reject'} ${b.dataset.n}`, submitLabel: b.dataset.req === 'APPROVE' ? 'Approve' : 'Reject', submitClass: b.dataset.req === 'APPROVE' ? 'btn-ok' : 'btn-danger',
      body: field('note', b.dataset.req === 'APPROVE' ? 'Note to customer (optional)' : 'Reason shown to the customer', `<input name="note" maxlength="300" ${b.dataset.req === 'REJECT' ? 'required' : ''}>`),
      onSubmit: async (fd) => { const r = await ST.post(`/api/admin/requests/${encodeURIComponent(b.dataset.n)}/decision`, { decision: b.dataset.req, note: fd.get('note') || undefined }); ST.toast(`Request ${ST.human(r.status)}`, 'ok'); A.refresh(); } })));
    el.querySelectorAll('[data-courier]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: 'Courier confirmation', submitLabel: 'Record & apply address', body: `<p class="small">Only record this after the courier has confirmed the address change in their system.</p>${field('reference', 'Courier confirmation reference', '<input name="reference" required>')}`,
      onSubmit: async (fd) => { await ST.post(`/api/admin/requests/${encodeURIComponent(b.dataset.courier)}/courier-confirm`, { reference: fd.get('reference') }); ST.toast('Address change completed', 'ok'); A.refresh(); } })));
    el.querySelectorAll('[data-alert]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`/api/admin/alerts/${b.dataset.id}/${b.dataset.alert}`)).then(A.refresh).catch((e) => ST.toast(ST.errorText(e), 'bad'))));
  };

  // ---------------- Returns ----------------
  V.returns = async (el) => {
    A.setTitle('Returns & reverse logistics');
    const st = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || '';
    const d = await ST.get(`/api/admin/returns${st ? `?status=${st}` : ''}`);
    el.innerHTML = `<div class="alert alert-info" style="margin-bottom:14px"><div><strong>Refunds are recorded by staff.</strong>No payment provider is connected in this deployment, so “Refund processed” means an admin recorded a payout reference — the system never claims money moved on its own.</div></div>
      <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Return</th><th>Order / shipment</th><th>Reason</th><th>Status</th><th>Refund</th><th></th></tr></thead><tbody>
      ${d.returns.map((r) => `<tr><td class="mono"><b>${esc(r.return_number)}</b><div class="small muted">${ST.rel(r.created_at)}</div></td><td class="small"><a class="mono" href="#/orders/${esc(r.order_number)}">${esc(r.order_number)}</a><br><span class="mono">${esc(r.shipment_number)}</span> · ${esc(r.customer_name)}</td><td class="small">${esc(ST.human(r.reason_code))}</td><td>${ST.badge(r.status, r.label)}</td><td class="small">${r.refund_status ? `${ST.badge(r.refund_status)}<br>${rupee(r.amount_paise)}` : '—'}</td>
        <td>${r.nextAllowed.length && A.isAdmin() ? `<button class="btn btn-sm" data-ret="${esc(r.return_number)}">Next step</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="6">${ST.emptyState('↩️', 'No returns', 'Customer return requests will appear here.')}</td></tr>`}</tbody></table></div></div>`;
    el.querySelectorAll('[data-ret]').forEach((b) => b.addEventListener('click', async () => {
      const { return: r } = await ST.get(`/api/admin/returns/${encodeURIComponent(b.dataset.ret)}`);
      const opts = r.nextAllowed.map((s) => `<option value="${s}">${esc(A.meta.returnLabels[s])}</option>`).join('');
      const m = ST.modal({ title: `Return ${r.returnNumber}`, submitLabel: 'Update return',
        body: `<div class="small" style="margin-bottom:10px"><b>Items:</b> ${r.items.map((i) => `${esc(i.product_name)} × ${i.quantity}`).join(', ')}<br><b>Reason:</b> ${esc(ST.human(r.reasonCode))} ${r.reasonNote ? `— ${esc(r.reasonNote)}` : ''}<br><b>Current:</b> ${esc(r.label)}</div>
          ${field('to', 'Move to', `<select name="to" id="ret-to">${opts}</select>`)}
          <div id="ret-agent" class="hidden">${field('agentCode', 'Reverse pickup agent', `<select name="agentCode">${A.agentOptions()}</select>`)}${field('pickupDate', 'Pickup date', '<input type="date" name="pickupDate">')}</div>
          <div id="ret-refund" class="hidden"><div class="alert alert-warn" style="margin-bottom:10px">Only mark processed after the payout was actually made outside this system.</div>${field('reference', 'Payout reference (UTR / transaction ID)', '<input name="reference">')}<label class="check"><input type="checkbox" name="confirmProcessedOutside"> I confirm the refund was processed outside this system</label></div>
          ${field('note', 'Note', '<input name="note" maxlength="300">')}`,
        onSubmit: async (fd) => {
          const p = Object.fromEntries(fd); p.confirmProcessedOutside = !!p.confirmProcessedOutside;
          Object.keys(p).forEach((k) => { if (p[k] === '') delete p[k]; });
          await ST.post(`/api/admin/returns/${encodeURIComponent(r.returnNumber)}/advance`, p); ST.toast('Return updated', 'ok'); A.refresh();
        } });
      const sel = m.el.querySelector('#ret-to');
      const sync = () => { m.el.querySelector('#ret-agent').classList.toggle('hidden', sel.value !== 'REVERSE_PICKUP_ASSIGNED'); m.el.querySelector('#ret-refund').classList.toggle('hidden', sel.value !== 'REFUND_PROCESSED'); };
      sel.addEventListener('change', sync); sync();
    }));
  };

  // ---------------- Support / complaints ----------------
  V.support = async (el) => {
    A.setTitle('Customer complaints');
    const d = await ST.get('/api/admin/complaints');
    el.innerHTML = `<div class="row between" style="margin-bottom:12px"><div class="muted small">WISMO calls, delays and other issues logged by customers or support.</div><button class="btn" id="new-c">Log a complaint</button></div>
      <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Ticket</th><th>Order</th><th>Category</th><th>Description</th><th>Status</th><th></th></tr></thead><tbody>
      ${d.complaints.map((c) => `<tr><td class="mono small"><b>${esc(c.complaint_number)}</b><div class="muted">${esc(ST.human(c.channel))} · ${ST.rel(c.created_at)}</div></td><td class="small"><a class="mono" href="#/orders/${esc(c.order_number)}">${esc(c.order_number)}</a><br>${esc(c.customer_name)}</td><td>${esc(ST.human(c.category))}</td><td class="small" style="max-width:340px">${esc(c.description)}${c.resolution ? `<div class="muted">↳ ${esc(c.resolution)}</div>` : ''}</td><td>${ST.badge(c.status)}</td>
        <td>${c.status !== 'RESOLVED' ? `<button class="btn btn-sm btn-secondary" data-res="${esc(c.complaint_number)}">Resolve</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="6">${ST.emptyState('message', 'No complaints', 'Nothing logged yet.')}</td></tr>`}</tbody></table></div></div>`;
    el.querySelector('#new-c').addEventListener('click', () => complaintModal(''));
    el.querySelectorAll('[data-res]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: `Resolve ${b.dataset.res}`, submitLabel: 'Resolve', body: field('resolution', 'Resolution (sent to customer)', '<textarea name="resolution" required></textarea>'),
      onSubmit: async (fd) => { await ST.post(`/api/admin/complaints/${encodeURIComponent(b.dataset.res)}/resolve`, { resolution: fd.get('resolution') }); ST.toast('Resolved', 'ok'); A.refresh(); } })));
  };

  // ---------------- Agents ----------------
  V.agents = async (el) => {
    A.setTitle('Delivery agents');
    const [d, perf] = await Promise.all([ST.get('/api/admin/agents'), ST.get('/api/admin/analytics')]);
    const p = new Map(perf.agents.map((a) => [a.agent_code, a]));
    el.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Agent</th><th>Vehicle</th><th>Zone</th><th>Availability</th><th class="num">Active / max</th><th class="num">Delivered (30d)</th><th class="num">Failed attempts</th><th class="num">Rejections</th><th>Last GPS</th></tr></thead><tbody>
      ${d.agents.map((a) => { const q = p.get(a.agent_code) || {}; return `<tr><td><b>${esc(a.full_name)}</b><div class="small muted">${esc(a.agent_code)} · ${esc(a.phone)}</div></td><td class="small">${esc(ST.human(a.vehicle_type))}<br><span class="mono">${esc(a.vehicle_number || '')}</span></td><td class="small">${esc(a.zone || '')}</td><td>${ST.badge(a.availability)}</td>
        <td class="num">${a.active_assignments} / ${a.max_active_shipments}</td><td class="num">${q.delivered ?? 0}</td><td class="num">${q.failed_attempts ?? 0}</td><td class="num">${q.rejections ?? 0}</td><td class="small">${a.last_location_at ? `${ST.rel(a.last_location_at)}${a.last_location_source === 'SIMULATED' ? ' <span class="tag-demo">SIM</span>' : ''}` : '—'}</td></tr>`; }).join('')}</tbody></table></div></div>`;
  };

  // ---------------- Analytics ----------------
  V.analytics = async (el) => {
    A.setTitle('Delivery performance');
    const f = { from: '', to: '', ...Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')) };
    const d = await ST.get(`/api/admin/analytics?${qsFrom(f)}`);
    const s = d.summary;
    const pctv = (v) => (v == null ? '—' : `${v}%`);
    const insuff = (x) => (x ? ' <span class="badge b-grey plain" title="Fewer than the minimum sample">low sample</span>' : '');
    el.innerHTML = `<form class="filters card card-pad" id="af" style="margin-bottom:16px"><div class="field"><label>From</label><input type="date" name="from" value="${esc(f.from || d.range.from.slice(0, 10))}"></div><div class="field"><label>To</label><input type="date" name="to" value="${esc(f.to || d.range.to.slice(0, 10))}"></div><button class="btn">Apply</button>
        <span class="small muted" style="margin-left:auto">${d.dataMode === 'DEMO' ? '<span class="tag-demo">DEMO DATA</span> ' : ''}All figures computed from stored shipment records. Metrics with fewer than ${d.minSample} samples are marked “low sample”.</span></form>
      ${s.insufficient ? `<div class="alert alert-warn" style="margin-bottom:14px"><div><strong>Insufficient data</strong>Only ${s.delivered} delivered shipment(s) in this range — percentages are shown but are not statistically meaningful yet.</div></div>` : ''}
      <div class="kpi-grid">
        <div class="card kpi"><div class="label">Total shipments</div><div class="value">${s.total}</div></div>
        <div class="card kpi"><div class="label">Delivered</div><div class="value">${s.delivered}</div></div>
        <div class="card kpi"><div class="label">On-time delivery</div><div class="value">${pctv(s.onTimePct)}</div><div class="hint">delivered ≤ promised date</div></div>
        <div class="card kpi"><div class="label">Avg delivery time</div><div class="value">${s.avgDeliveryHours == null ? '—' : `${s.avgDeliveryHours} h`}</div><div class="hint">order → delivered</div></div>
        <div class="card kpi"><div class="label">Delayed</div><div class="value">${s.delayed}</div></div>
        <div class="card kpi"><div class="label">Failed-attempt rate</div><div class="value">${pctv(s.failedPct)}</div></div>
        <div class="card kpi"><div class="label">RTO rate</div><div class="value">${pctv(s.rtoPct)}</div></div>
      </div>
      <div class="grid grid-2" style="margin-top:18px">
        <section class="card"><div class="card-head"><h3>Average time in each stage</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Stage</th><th class="num">Samples</th><th class="num">Avg time</th><th style="width:35%"></th></tr></thead><tbody>
          ${(() => { const mx = Math.max(1, ...d.stages.map((x) => x.avgMinutes)); return d.stages.map((x) => `<tr><td>${ST.badge(x.status, x.label)}</td><td class="num">${x.samples}${insuff(x.insufficient)}</td><td class="num">${x.avgMinutes < 120 ? `${x.avgMinutes} min` : `${Math.round(x.avgMinutes / 6) / 10} h`}</td><td><div class="bar"><i style="width:${(x.avgMinutes / mx) * 100}%"></i></div></td></tr>`).join('') || '<tr><td colspan="4" class="muted small">No stage transitions in range.</td></tr>'; })()}</tbody></table></div></section>
        <section class="card"><div class="card-head"><h3>Courier performance</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Courier</th><th class="num">Shipments</th><th class="num">Delivered</th><th class="num">On-time</th><th class="num">Avg hours</th><th class="num">RTO</th></tr></thead><tbody>
          ${d.couriers.map((c) => `<tr><td>${esc(c.courier)}</td><td class="num">${c.total}</td><td class="num">${c.delivered}</td><td class="num">${pctv(c.onTimePct)}${insuff(c.insufficient)}</td><td class="num">${c.avgDeliveryHours ?? '—'}</td><td class="num">${c.rto || 0}</td></tr>`).join('') || '<tr><td colspan="6" class="muted small">No data.</td></tr>'}</tbody></table></div></section>
      </div>
      <div class="grid grid-2" style="margin-top:18px">
        <section class="card"><div class="card-head"><h3>PIN code performance</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>PIN</th><th>City</th><th class="num">Shipments</th><th class="num">Delivered</th><th class="num">On-time</th><th class="num">Problem</th></tr></thead><tbody>
          ${d.pincodes.map((p2) => `<tr><td class="mono">${esc(p2.pincode)}</td><td>${esc(p2.city)}</td><td class="num">${p2.total}</td><td class="num">${p2.delivered}</td><td class="num">${pctv(p2.onTimePct)}${insuff(p2.insufficient)}</td><td class="num">${p2.problem || 0}</td></tr>`).join('') || '<tr><td colspan="6" class="muted small">No data.</td></tr>'}</tbody></table></div></section>
        <section class="card"><div class="card-head"><h3>Agent workload & performance</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Agent</th><th class="num">Active now</th><th class="num">Delivered</th><th class="num">Failed</th><th class="num">Rejected</th></tr></thead><tbody>
          ${d.agents.map((a) => `<tr><td>${esc(a.agent)} <span class="small muted">${esc(a.agent_code)}</span></td><td class="num">${a.active_now}</td><td class="num">${a.delivered}</td><td class="num">${a.failed_attempts}</td><td class="num">${a.rejections}</td></tr>`).join('')}</tbody></table></div></section>
      </div>`;
    el.querySelector('#af').addEventListener('submit', (e) => { e.preventDefault(); location.hash = `#/analytics?${qsFrom(Object.fromEntries(new FormData(e.target)))}`; });
  };

  // ---------------- Inventory ----------------
  V.inventory = async (el) => {
    A.setTitle('Fulfilment inventory');
    const d = await ST.get('/api/admin/inventory');
    el.innerHTML = `<div class="alert alert-info" style="margin-bottom:14px"><div><strong>Minimum fulfilment controls</strong>Stock is reserved at order confirmation, deducted at pickup, released on cancellation and restocked on RTO / passed return inspection. Available = on hand − reserved.</div></div>
      <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>SKU</th><th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th>Status</th><th></th></tr></thead><tbody>
      ${d.items.map((i) => `<tr><td><b>${esc(i.name)}</b></td><td class="mono small">${esc(i.sku)}</td><td class="num">${i.on_hand}</td><td class="num">${i.reserved}</td><td class="num"><b>${i.available}</b></td><td>${i.available <= 0 ? '<span class="badge b-red">Out of stock</span>' : (i.available <= i.low_stock_threshold ? '<span class="badge b-amber">Low stock</span>' : '<span class="badge b-green">OK</span>')}</td>
        <td>${A.isAdmin() ? `<button class="btn btn-sm btn-secondary" data-adj="${i.id}" data-name="${esc(i.name)}">Adjust</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>
      <section class="card" style="margin-top:18px"><div class="card-head"><h3>Stock movement history</h3><span class="small muted">latest 100</span></div><div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Product</th><th>Type</th><th class="num">On hand Δ</th><th class="num">Reserved Δ</th><th>Reference</th><th>Note</th></tr></thead><tbody>
      ${d.movements.map((m) => `<tr><td class="small">${ST.dt(m.created_at)}</td><td>${esc(m.name)}</td><td>${ST.badge(m.movement_type === 'FULFIL' ? 'PROCESSED' : (m.movement_type === 'RESERVE' ? 'PENDING' : 'INFO'), ST.human(m.movement_type))}</td><td class="num">${m.qty_on_hand_delta > 0 ? '+' : ''}${m.qty_on_hand_delta}</td><td class="num">${m.qty_reserved_delta > 0 ? '+' : ''}${m.qty_reserved_delta}</td><td class="mono small">${esc(m.reference_id || '')}</td><td class="small">${esc(m.note || '')}</td></tr>`).join('')}</tbody></table></div></section>`;
    el.querySelectorAll('[data-adj]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: `Adjust stock · ${b.dataset.name}`, submitLabel: 'Record adjustment',
      body: `${field('delta', 'Change in on-hand units (negative to remove)', '<input type="number" name="delta" required step="1">')}${field('note', 'Reason', '<input name="note" required placeholder="e.g. Cycle count correction, damaged units">')}`,
      onSubmit: async (fd) => { await ST.post(`/api/admin/inventory/${b.dataset.adj}/adjust`, { delta: Number(fd.get('delta')), note: fd.get('note') }); ST.toast('Stock adjusted', 'ok'); A.refresh(); } })));
  };

  // ---------------- Integrations ----------------
  V.integrations = async (el) => {
    A.setTitle('Integration hub');
    const st = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || '';
    const d = await ST.get(`/api/admin/integrations${st ? `?status=${st}` : ''}`);
    el.innerHTML = `<div class="alert alert-warn" style="margin-bottom:14px"><div><strong>No real courier is connected.</strong>SwiftShip and Bharat Logistics are <b>simulated</b> partners used to exercise the real webhook pipeline (HMAC signatures, idempotency, duplicate protection, status mapping, replay). A live adapter is added the same way once credentials and a tested connection exist.</div></div>
      <div class="grid grid-2">
        <section class="card"><div class="card-head"><h3>Courier partners</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Partner</th><th>Mode</th><th>Health</th><th class="num">Active</th><th class="num">OK 24h</th><th class="num">Failed</th><th>Last event</th></tr></thead><tbody>
          ${d.couriers.map((c) => `<tr><td><b>${esc(c.name)}</b><div class="mono small muted">${esc(c.code)}</div></td><td class="small">${c.integration_mode === 'MOCK' ? '<span class="tag-demo">SIMULATED</span>' : esc(c.modeLabel)}</td><td>${ST.badge(c.health)}</td><td class="num">${c.active_shipments}</td><td class="num">${c.ok_24h}</td><td class="num">${c.failed_open}</td><td class="small">${ST.rel(c.last_event_at)}</td></tr>`).join('')}</tbody></table></div></section>
        <section class="card"><div class="card-head"><h3>Order-ingestion clients</h3>${A.isAdmin() ? '<button class="btn btn-sm btn-secondary" id="add-ep">Add webhook endpoint</button>' : ''}</div><div class="table-wrap"><table class="table"><thead><tr><th>Client</th><th>Key prefix</th><th class="num">Orders</th><th class="num">Endpoints</th><th>Last used</th></tr></thead><tbody>
          ${d.clients.map((c) => `<tr><td><b>${esc(c.name)}</b><div class="mono small muted">${esc(c.source_code)}</div></td><td class="mono">${esc(c.api_key_prefix)}…</td><td class="num">${c.orders_ingested}</td><td class="num">${c.endpoints}</td><td class="small">${ST.rel(c.last_used_at)}</td></tr>`).join('')}</tbody></table></div>
          <div class="card-body small muted">POST <span class="mono">/api/integrations/v1/orders</span> with <span class="mono">X-API-Key</span>. <span class="mono">external_reference</span> makes retries idempotent. Status changes are pushed to registered endpoints with an HMAC-SHA256 <span class="mono">X-Signature</span> and retried with back-off.</div></section>
      </div>
      <section class="card" style="margin-top:18px"><div class="card-head"><h3>Status mapping (external → internal)</h3></div><div class="card-body grid grid-2">${d.mappings.map((m) => `<div><b class="mono">${esc(m.courier)}</b>${m.live ? '' : ' <span class="tag-demo">SIMULATED</span>'}<table class="table" style="margin-top:8px"><tbody>${m.map.map((x) => `<tr><td class="mono small">${esc(x.external)}</td><td>→</td><td>${ST.badge(x.internal, x.label)}</td></tr>`).join('')}</tbody></table><div class="small muted">Unmapped statuses are rejected and logged as failed (never guessed).</div></div>`).join('')}</div></section>
      <section class="card" style="margin-top:18px"><div class="card-head"><h3>Integration event log</h3><div class="row"><label class="small muted" for="evst">Status</label><select id="evst" style="width:auto">${['', 'PROCESSED', 'FAILED', 'REJECTED', 'REPLAYED', 'RECEIVED'].map((s) => `<option value="${s}" ${st === s ? 'selected' : ''}>${s || 'All'}</option>`).join('')}</select></div></div>
        <div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>Dir</th><th>Source</th><th>Event ID</th><th>Shipment</th><th>Signature</th><th>Status</th><th>Error</th><th>Received</th><th></th></tr></thead><tbody>
        ${d.events.map((e) => `<tr><td class="small">${e.id}</td><td class="small">${esc(e.direction)}</td><td class="mono small">${esc(e.source)}</td><td class="mono small">${esc(e.external_event_id.slice(0, 24))}</td><td class="mono small">${esc(e.shipment_number || '—')}</td><td>${e.signature_valid == null ? '—' : (e.signature_valid ? '<span class="badge b-green plain">valid</span>' : '<span class="badge b-red plain">invalid</span>')}</td><td>${ST.badge(e.status)}</td><td class="small" style="max-width:240px">${esc(e.error || '')}</td><td class="small">${ST.rel(e.received_at)}</td>
          <td class="row" style="gap:6px"><button class="btn btn-sm btn-ghost" data-view="${e.id}">Payload</button>${e.status === 'FAILED' && e.direction === 'INBOUND' && A.isAdmin() ? `<button class="btn btn-sm" data-replay="${e.id}">Replay</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="10" class="muted small">No events yet. Hand a shipment to a simulated courier and send events from its shipment page.</td></tr>'}</tbody></table></div></section>`;
    el.querySelector('#evst').addEventListener('change', (e) => { location.hash = `#/integrations${e.target.value ? `?status=${e.target.value}` : ''}`; });
    el.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', async () => { const { event } = await ST.get(`/api/admin/integrations/events/${b.dataset.view}`); ST.modal({ title: `Event #${event.id}`, wide: true, body: `<pre class="json">${esc(JSON.stringify(event.payload, null, 2))}</pre>` }); }));
    el.querySelectorAll('[data-replay]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`/api/admin/integrations/events/${b.dataset.replay}/replay`)).then((r) => { ST.toast(r.processed === false ? `Replay failed again: ${r.error}` : 'Replayed successfully', r.processed === false ? 'bad' : 'ok', 6000); A.refresh(); }).catch((e) => ST.toast(ST.errorText(e), 'bad'))));
    const ep = el.querySelector('#add-ep');
    if (ep) ep.addEventListener('click', () => ST.modal({ title: 'Register outbound webhook', submitLabel: 'Register', body: `${field('sourceCode', 'Client', `<select name="sourceCode">${d.clients.map((c) => `<option value="${esc(c.source_code)}">${esc(c.name)}</option>`).join('')}</select>`)}${field('url', 'HTTPS URL', '<input name="url" placeholder="https://partner.example.com/webhooks/shiptrack" required>')}`,
      onSubmit: async (fd) => { const r = await ST.post('/api/admin/integrations/webhook-endpoints', Object.fromEntries(fd)); ST.modal({ title: 'Signing secret', body: `<p>${esc(r.note)}</p><pre class="json">${esc(r.signingSecret)}</pre>` }); } }));
  };

  // ---------------- Audit ----------------
  V.audit = async (el) => {
    A.setTitle('Audit history');
    const f = { entity: '', action: '', page: 1, ...Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')) };
    const draw = async () => {
      const r = await ST.get(`/api/admin/audit?${qsFrom({ ...f, pageSize: 50 })}`);
      el.querySelector('#res').innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th></tr></thead><tbody>
        ${r.entries.map((a) => `<tr><td class="small">${ST.dt(a.created_at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td><td class="small">${esc(a.actor || a.actor_role || 'System')}<div class="muted">${esc(a.actor_role || '')}</div></td><td><span class="mono small">${esc(a.action)}</span></td><td class="small">${esc(a.entity_type)} <span class="mono">${esc(a.entity_ref)}</span></td><td class="small mono" style="max-width:380px;word-break:break-word">${a.details ? esc(JSON.stringify(a.details)) : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted small">No entries.</td></tr>'}
      </tbody></table></div><div class="pager"><button class="btn btn-sm btn-secondary" id="p" ${f.page <= 1 ? 'disabled' : ''}>Newer</button><button class="btn btn-sm btn-secondary" id="n" ${r.entries.length < 50 ? 'disabled' : ''}>Older</button></div>`;
      el.querySelector('#p').addEventListener('click', () => { f.page--; draw(); }); el.querySelector('#n').addEventListener('click', () => { f.page++; draw(); });
    };
    el.innerHTML = `<div class="card"><div class="card-head"><form class="filters" id="ff"><div class="field"><label>Entity reference</label><input name="entity" value="${esc(f.entity)}" placeholder="SH-…, ORD-…, RET-…"></div><div class="field"><label>Action contains</label><input name="action" value="${esc(f.action)}" placeholder="STATUS, NDR, LOGIN"></div><button class="btn">Filter</button></form></div><div id="res"><div class="spinner"></div></div></div>`;
    el.querySelector('#ff').addEventListener('submit', (e) => { e.preventDefault(); Object.assign(f, Object.fromEntries(new FormData(e.target)), { page: 1 }); draw(); });
    await draw();
  };
})();
