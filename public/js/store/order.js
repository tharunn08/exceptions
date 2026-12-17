(function () {
  'use strict';
  const { esc, rupee, field } = ST;
  const main = document.getElementById('main');
  const orderNumber = ST.qs('o');
  let order = null; let addrMap = null;

  async function load() {
    const r = await ST.get(`/api/orders/${encodeURIComponent(orderNumber)}`);
    order = r.order;
    render();
  }

  function addressCard(o) {
    const a = o.address;
    const srcLabel = { GPS: 'Device GPS', MAP_PIN: 'Pin on map', MANUAL: 'Typed address (no map pin)' }[a.locationSource];
    return `<section class="card card-pad">
      <h3>Delivery address</h3>
      <div><b>${esc(o.customer.name)}</b> · ${esc(o.customer.phone)}</div>
      <div>${esc(a.line)}${a.landmark ? `, ${esc(a.landmark)}` : ''}</div>
      <div>${esc(a.city)}, ${esc(a.state)} ${esc(a.pincode)}</div>
      ${o.deliveryInstructions ? `<div class="small muted" style="margin-top:6px">“${esc(o.deliveryInstructions)}”</div>` : ''}
      <div class="small" style="margin-top:8px"><span class="badge ${a.lat != null ? 'b-green' : 'b-grey'} plain">${srcLabel}${a.accuracyM ? ` · ±${a.accuracyM} m` : ''}</span> ${a.confirmedAt ? `<span class="muted">Pin confirmed ${ST.dt(a.confirmedAt)}</span>` : ''}</div>
      ${a.lat != null ? '<div id="addr-map" class="map" style="height:220px;margin-top:12px"></div>' : ''}
    </section>`;
  }

  function requestsCard(o) {
    if (!o.requests.length) return '';
    return `<section class="card"><div class="card-head"><h3>Your requests</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Request</th><th>Type</th><th>Status</th><th>Details</th><th>Updated</th></tr></thead><tbody>
      ${o.requests.map((r) => `<tr><td class="mono">${esc(r.request_number)}</td><td>${esc(ST.human(r.request_type))}${r.shipment_number ? `<div class="small muted">${esc(r.shipment_number)}</div>` : ''}</td>
        <td>${ST.badge(r.status)}${r.courier_confirmation === 'PENDING' ? '<div class="small muted">Waiting for courier confirmation</div>' : ''}</td>
        <td class="small">${esc(r.resolution_note || (r.requires_admin_review && r.status === 'REQUESTED' ? 'Under review by our team' : ''))}</td><td class="small">${ST.dt(r.completed_at || r.resolved_at || r.created_at)}</td></tr>`).join('')}
    </tbody></table></div></section>`;
  }

  function returnsCard(o) {
    if (!o.returns.length) return '';
    return o.returns.map((r) => `<section class="card card-pad">
      <div class="row between"><h3 style="margin:0">Return <span class="mono">${esc(r.returnNumber)}</span></h3>${ST.badge(r.status, r.label)}</div>
      <div class="small muted" style="margin:4px 0 10px">Shipment ${esc(r.shipmentNumber)} · ${esc(ST.human(r.reasonCode))}${r.reasonNote ? ` — ${esc(r.reasonNote)}` : ''}</div>
      <div class="grid grid-3" style="gap:12px">
        <div class="eta-box" style="background:var(--line-2)"><div class="small">Return status</div><b>${esc(r.label)}</b></div>
        <div class="eta-box" style="background:var(--line-2)"><div class="small">Reverse pickup</div><b>${r.reverseShipment ? `${esc(ST.human(r.reverseShipment.status))}` : 'Not scheduled yet'}</b>${r.reverseShipment ? `<div class="small muted mono">${esc(r.reverseShipment.number)}${r.reverseShipment.scheduledFor ? ` · ${esc(r.reverseShipment.scheduledFor)}` : ''}</div>` : ''}</div>
        <div class="eta-box" style="background:var(--line-2)"><div class="small">Refund</div><b>${r.refund ? `${esc(ST.human(r.refund.status))} · ${rupee(r.refund.amountPaise)}` : 'Not started'}</b>
          ${r.refund && r.refund.status === 'MARKED_PROCESSED' && !r.refund.providerConfirmed ? '<div class="small muted">Recorded by our team (ref ' + esc(r.refund.reference) + '). Bank timelines may apply — this demo is not connected to a payment provider.</div>' : ''}</div>
      </div>
      <div class="small" style="margin-top:10px"><b>Items:</b> ${r.items.map((i) => `${esc(i.product_name)} × ${i.quantity}`).join(', ')}</div>
      <ul class="timeline" style="margin-top:12px">${r.events.slice().reverse().map((e) => `<li class="${e.to_status.includes('REJECT') ? 'bad' : (e.to_status === 'REFUND_PROCESSED' ? 'ok' : '')}"><span class="dot"></span><div class="t-title">${esc(e.label)}</div>${e.note ? `<div class="t-desc">${esc(e.note)}</div>` : ''}<div class="t-meta">${ST.dt(e.occurred_at)}</div></li>`).join('')}</ul>
    </section>`).join('');
  }

  function render() {
    const o = order;
    const placed = ST.qs('placed') === '1';
    document.title = `Order ${o.orderNumber} · ShipTrack`;
    main.innerHTML = `
      ${placed ? `<div class="alert alert-ok" style="margin-bottom:18px"><div><strong>Thank you — your order is confirmed.</strong>Order <span class="mono">${esc(o.orderNumber)}</span> · ${o.shipments.length} shipment${o.shipments.length > 1 ? 's' : ''} created. ${o.payment.method === 'PREPAID_DEMO' ? 'Demo payment recorded — no real money was charged.' : 'Pay the agent in cash at delivery.'}</div></div>` : ''}
      <div class="row between" style="margin-bottom:14px">
        <div><div class="small muted"><a href="/orders.html">My orders</a> ›</div><h1 style="margin:0">Order <span class="mono">${esc(o.orderNumber)}</span></h1><div class="muted small">Placed ${ST.dt(o.createdAt)}</div></div>
        <div class="row"><span id="live" class="small muted"></span>${ST.badge(o.status)}<button class="btn btn-secondary btn-sm" id="share">${ST.icon('link', 14)}Share tracking link</button></div>
      </div>
      ${o.split ? `<div class="alert alert-info" style="margin-bottom:16px"><div><strong>This order arrives in ${o.shipments.length} separate packages.</strong>Each package has its own tracking ID, status and delivery confirmation below.</div></div>` : ''}
      <div class="split">
        <div id="ships">${o.shipments.map((s, i) => TrackView.shipmentCard(s, { owner: true, index: i, total: o.shipments.length })).join('')}</div>
        <div class="stack">
          ${addressCard(o)}
          <section class="card card-pad"><h3>Payment</h3>
            <div class="summary-line"><span>Items</span><span>${rupee(o.payment.subtotalPaise)}</span></div>
            <div class="summary-line"><span>Delivery</span><span>${o.payment.shippingPaise ? rupee(o.payment.shippingPaise) : 'Free'}</span></div>
            <div class="summary-line total"><span>Total</span><span>${rupee(o.payment.totalPaise)}</span></div>
            <div style="margin-top:8px">${o.payment.method === 'COD' ? 'Cash on delivery' : 'Prepaid <span class="tag-demo">DEMO</span>'} · ${ST.badge(o.payment.status)}</div>
            <div class="small muted" style="margin-top:6px">${esc(o.payment.note)}</div></section>
          ${requestsCard(o)}
          ${o.complaints.length ? `<section class="card card-pad"><h3>Support tickets</h3>${o.complaints.map((c) => `<div style="margin-bottom:10px"><div class="row between"><span class="mono">${esc(c.complaint_number)}</span>${ST.badge(c.status)}</div><div class="small">${esc(c.description)}</div>${c.resolution ? `<div class="small muted">Resolution: ${esc(c.resolution)}</div>` : ''}</div>`).join('')}</section>` : ''}
        </div>
      </div>
      <div class="stack" style="margin-top:22px">${returnsCard(o)}</div>`;
    TrackView.mountMaps(o);
    if (o.address.lat != null) {
      if (addrMap) addrMap.remove();
      addrMap = STMap.create(document.getElementById('addr-map'), { center: [o.address.lat, o.address.lng], zoom: 16 });
      L.marker([o.address.lat, o.address.lng], { icon: STMap.homeIcon() }).addTo(addrMap);
    }
    ST.liveIndicator(document.getElementById('live'));
    document.getElementById('share').addEventListener('click', shareLink);
    main.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => ACTIONS[b.dataset.act](o.shipments.find((s) => s.shipmentNumber === b.dataset.s))));
  }

  async function shareLink() {
    let token = null;
    try { token = sessionStorage.getItem(`st_track_${orderNumber}`); } catch (_) { /* ignore */ }
    if (!token) token = (await ST.post(`/api/orders/${encodeURIComponent(orderNumber)}/tracking-link`)).token;
    const url = `${location.origin}/track.html#t=${token}`;
    ST.modal({ title: 'Share tracking link', body: `<p class="small">Anyone with this link sees the status and city. Full address and live location require the last 4 digits of the recipient's mobile. The link expires automatically.</p>
      <input readonly value="${esc(url)}" id="share-url" class="mono" style="font-size:13px"><div class="row" style="margin-top:10px"><button type="button" class="btn btn-sm" id="copy">Copy link</button><a class="btn btn-sm btn-secondary" href="${esc(url)}" target="_blank" rel="noopener">Open</a></div>` });
    document.getElementById('copy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(url); ST.toast('Link copied', 'ok'); } catch (_) { document.getElementById('share-url').select(); } });
  }

  const req = async (type, s, payload) => {
    const r = await ST.post(`/api/orders/${encodeURIComponent(orderNumber)}/requests`, { type, shipmentNumber: s ? s.shipmentNumber : undefined, payload });
    ST.toast(r.message, r.status === 'REJECTED' ? 'bad' : (r.status === 'COMPLETED' ? 'ok' : 'info'), 6000);
    await load();
  };
  const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const plus7 = () => new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  const ACTIONS = {
    address(s) {
      const a = order.address;
      const review = s.actions.changeAddress === 'REVIEW';
      const m = ST.modal({ title: `Change delivery address · ${s.shipmentNumber}`, submitLabel: review ? 'Submit for review' : 'Update address',
        body: `${review ? '<div class="alert alert-warn" style="margin-bottom:12px"><div><strong>Needs review</strong>This shipment has passed the dispatch point. Our team (and the courier, if any) must approve before the address changes. Your current address stays in effect until then.</div></div>' : ''}
          <button type="button" class="btn btn-sm btn-secondary" id="m-gps" style="margin-bottom:12px">${ST.icon('pin', 14)}Use my current location</button><div class="small muted" id="m-gps-msg"></div>
          <input type="hidden" name="lat"><input type="hidden" name="lng"><input type="hidden" name="locationSource" value="MANUAL">
          ${field('line', 'Address', `<input name="line" value="${esc(a.line)}" required>`)}${field('landmark', 'Landmark', `<input name="landmark" value="${esc(a.landmark || '')}">`)}
          <div class="form-grid">${field('city', 'City', `<input name="city" value="${esc(a.city)}">`)}${field('state', 'State', `<input name="state" value="${esc(a.state)}">`)}${field('pincode', 'PIN code', `<input name="pincode" value="${esc(a.pincode)}" maxlength="6" inputmode="numeric">`)}</div>`,
        onSubmit: async (fd) => {
          const p = Object.fromEntries(fd);
          const payload = { line: p.line, landmark: p.landmark, city: p.city, state: p.state, pincode: p.pincode };
          if (p.lat) Object.assign(payload, { lat: Number(p.lat), lng: Number(p.lng), locationSource: p.locationSource });
          await req('ADDRESS_CHANGE', s, payload);
        } });
      m.el.querySelector('#m-gps').addEventListener('click', (e) => {
        const msg = m.el.querySelector('#m-gps-msg');
        if (!navigator.geolocation || !window.isSecureContext) { msg.textContent = 'Location access is not available here.'; return; }
        e.currentTarget.classList.add('loading');
        navigator.geolocation.getCurrentPosition(async (pos) => {
          e.target.classList.remove('loading');
          const f = m.el.querySelector('form');
          f.lat.value = pos.coords.latitude; f.lng.value = pos.coords.longitude; f.locationSource.value = 'GPS';
          msg.textContent = `Location captured (±${Math.round(pos.coords.accuracy)} m). Looking up address…`;
          try {
            const r = await ST.get(`/api/geo/reverse?lat=${pos.coords.latitude}&lng=${pos.coords.longitude}`);
            if (r.available) { if (r.address.line) f.line.value = r.address.line; if (r.address.city) f.city.value = r.address.city; if (r.address.state) f.state.value = r.address.state; if (r.address.pincode) f.pincode.value = r.address.pincode; msg.textContent = 'Address filled from your location — please check it.'; } else msg.textContent = r.reason;
          } catch (_) { msg.textContent = 'Address lookup failed; please type it.'; }
        }, () => { e.target.classList.remove('loading'); msg.textContent = 'Location permission denied or unavailable.'; }, { enableHighAccuracy: true, timeout: 15000 });
      });
    },
    reschedule(s) {
      ST.modal({ title: `Reschedule delivery · ${s.shipmentNumber}`, submitLabel: 'Request new date',
        body: `<p class="small muted">Choose a date within the next 7 days. Our team confirms the change.</p>${field('date', 'Preferred date', `<input type="date" name="date" min="${tomorrow()}" max="${plus7()}" value="${tomorrow()}" required>`)}
          ${field('slot', 'Preferred time', '<select name="slot"><option value="MORNING">Morning (9 am – 12 pm)</option><option value="AFTERNOON" selected>Afternoon (12 – 4 pm)</option><option value="EVENING">Evening (4 – 8 pm)</option></select>')}${field('note', 'Note (optional)', '<input name="note" maxlength="300">')}`,
        onSubmit: async (fd) => req('RESCHEDULE', s, Object.fromEntries(fd)) });
    },
    instructions(s) {
      ST.modal({ title: 'Delivery instructions', submitLabel: 'Save instructions', body: field('instructions', 'Instructions for the agent', `<textarea name="instructions" maxlength="300" required>${esc(order.deliveryInstructions || '')}</textarea>`),
        onSubmit: async (fd) => req('INSTRUCTIONS', s, Object.fromEntries(fd)) });
    },
    cancel(s) {
      const review = s.actions.cancel === 'REVIEW';
      ST.modal({ title: `Cancel shipment ${s.shipmentNumber}`, submitLabel: review ? 'Request cancellation' : 'Cancel shipment', submitClass: 'btn-danger',
        body: `<p>${review ? 'An agent has already been assigned, so our team will review this request.' : 'This shipment has not been dispatched yet and will be cancelled immediately. Reserved stock is released.'}</p>${field('reason', 'Reason', '<input name="reason" required maxlength="300">')}`,
        onSubmit: async (fd) => req('CANCELLATION', s, Object.fromEntries(fd)) });
    },
    ndr(s) {
      ST.modal({ title: 'What should we do next?', submitLabel: 'Send response',
        body: `<div class="stack">${[['REATTEMPT', 'Try again', 'Deliver again — I will be available'], ['RESCHEDULE', 'Deliver on another day', 'Pick a date below'], ['ADDRESS_CORRECTION', 'My address needs correcting', 'Explain in the note; our team will review'], ['CANCEL_RTO', 'Return it to the seller', 'Cancel delivery and send back']].map(([v, t, d], i) => `<label class="radio-card"><input type="radio" name="response" value="${v}" ${i === 0 ? 'checked' : ''}><span><b>${t}</b><br><span class="small muted">${d}</span></span></label>`).join('')}</div>
          <div style="margin-top:12px">${field('date', 'Date (for reschedule)', `<input type="date" name="date" min="${tomorrow()}" max="${plus7()}">`)}${field('note', 'Note', '<input name="note" maxlength="300" placeholder="e.g. Available after 6 pm">')}</div>`,
        onSubmit: async (fd) => {
          const p = Object.fromEntries(fd); if (!p.date) delete p.date;
          await ST.post(`/api/orders/${encodeURIComponent(orderNumber)}/ndr-response`, { shipmentNumber: s.shipmentNumber, ...p });
          ST.toast('Thanks — our team will act on your response.', 'ok'); await load();
        } });
    },
    return(s) {
      const lines = s.packages.flatMap((p) => p.items);
      ST.modal({ title: `Return items · ${s.shipmentNumber}`, submitLabel: 'Request return',
        body: `<p class="small muted">Select items and quantities. Returns are accepted within the return window after delivery.</p>
          ${lines.map((i) => `<div class="row between" style="margin-bottom:8px"><label class="check" style="margin:0"><input type="checkbox" name="item" value="${i.orderItemId}"> ${esc(i.name)}</label><input type="number" name="qty-${i.orderItemId}" min="1" max="${i.quantity}" value="1" style="width:80px" aria-label="Quantity"></div>`).join('')}
          ${field('reasonCode', 'Reason', '<select name="reasonCode" required><option value="">Choose a reason</option><option value="DAMAGED">Damaged or defective</option><option value="WRONG_ITEM">Wrong item received</option><option value="NOT_AS_DESCRIBED">Not as described</option><option value="NO_LONGER_NEEDED">No longer needed</option><option value="OTHER">Other</option></select>')}
          ${field('note', 'Details', '<textarea name="note" maxlength="500"></textarea>')}`,
        onSubmit: async (fd) => {
          const ids = fd.getAll('item');
          const items = ids.map((id) => ({ orderItemId: Number(id), quantity: Number(fd.get(`qty-${id}`)) }));
          const r = await ST.post(`/api/orders/${encodeURIComponent(orderNumber)}/returns`, { shipmentNumber: s.shipmentNumber, items, reasonCode: fd.get('reasonCode'), note: fd.get('note') });
          ST.toast(`Return ${r.returnNumber} requested`, 'ok'); await load();
        } });
    },
    help(s) {
      ST.modal({ title: 'Contact support', submitLabel: 'Send to support',
        body: `${field('category', 'Topic', '<select name="category"><option value="WISMO">Where is my order?</option><option value="DELAY">Delivery delayed</option><option value="DAMAGED">Damaged item</option><option value="WRONG_ITEM">Wrong item</option><option value="AGENT_BEHAVIOUR">Delivery agent</option><option value="REFUND">Refund</option><option value="OTHER">Something else</option></select>')}${field('description', 'How can we help?', '<textarea name="description" required minlength="5" maxlength="1000"></textarea>')}`,
        onSubmit: async (fd) => {
          const r = await ST.post(`/api/orders/${encodeURIComponent(orderNumber)}/complaints`, { ...Object.fromEntries(fd), shipmentNumber: s.shipmentNumber });
          ST.toast(`Ticket ${r.complaintNumber} created`, 'ok'); await load();
        } });
    },
  };

  async function realtime() {
    try {
      const sock = await ST.socket();
      const sub = () => sock.emit('subscribe:order', orderNumber, () => {});
      sub(); sock.on('connect', sub);
      let t = null;
      sock.on('shipment:update', () => { clearTimeout(t); t = setTimeout(() => load().catch(() => {}), 400); });
      sock.on('agent:location', (p) => TrackView.moveAgent(p));
    } catch (_) { /* polling fallback below */ }
    setInterval(() => { if (!document.hidden && !document.querySelector('.modal-backdrop')) load().catch(() => {}); }, 60000);
  }

  (async () => {
    const u = await ST.storeChrome('orders');
    if (!u || u.role !== 'CUSTOMER') { location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`; return; }
    try { await load(); realtime(); } catch (e) { main.innerHTML = e.status === 404 ? ST.emptyState('box', 'Order not found', 'Check the order number or view all your orders.', '<a class="btn" href="/orders.html">My orders</a>') : `<div class="alert alert-bad">${esc(ST.errorText(e))}</div>`; }
  })();
})();
