/* Admin shipment detail: timeline, map, assignment, status control, courier simulation, split, NDR, POD. */
(function () {
  'use strict';
  const { esc, rupee, field } = ST;
  const A = window.Admin;
  let map = null; let agentMarker = null;

  A.shipmentDetail = async function shipmentDetail(el, number) {
    A.setTitle(`Shipment ${number}`);
    const { order: o, shipment: s, reasons } = await ST.get(`/api/admin/shipments/${encodeURIComponent(number)}`);
    const admin = A.isAdmin();
    const reasonOpts = Object.entries(reasons).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
    const activeAssign = s.assignments.find((a) => ['OFFERED', 'ACCEPTED'].includes(a.status));
    const PRE = ['ORDER_CONFIRMED', 'PROCESSING', 'PACKED', 'READY_FOR_DISPATCH'];
    const WITH = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED', 'DELIVERY_ATTEMPTED'];
    const items = s.packages.flatMap((p) => p.items.map((i) => ({ ...i, pkg: p.packageNumber })));
    const canSplit = admin && ['ORDER_PLACED', 'ORDER_CONFIRMED', 'PROCESSING', 'PACKED', 'READY_FOR_DISPATCH'].includes(s.status) && items.reduce((x, i) => x + i.quantity, 0) > 1;
    const swiftCodes = ['Label Created', 'Picked Up', 'Dispatched', 'Out for Delivery', 'Delivered', 'Delivery Exception', 'Shipment Delayed', 'RTO Initiated', 'RTO Delivered'];
    const bharatCodes = ['BKD', 'PKD', 'ITR', 'RAD', 'OFD', 'DLV', 'UDL', 'DLY', 'RTO', 'RTD'];

    el.innerHTML = `
      <div class="row between" style="margin-bottom:14px"><div><a href="#/shipments" class="small">← Shipments</a>
        <h2 style="margin:4px 0 0"><span class="mono">${esc(s.shipmentNumber)}</span></h2>
        <div class="small muted">Order <a class="mono" href="#/orders/${esc(o.orderNumber)}">${esc(o.orderNumber)}</a> · ${esc(o.customer.name)} · ${esc(o.customer.phone)}${o.split ? ` · <b>split order (${o.shipments.length} shipments)</b>` : ''}</div></div>
        <div class="row">${s.isDelayed ? '<span class="badge b-amber">Delayed</span>' : ''}${ST.badge(s.status, s.label)}${s.preExceptionStatus ? `<span class="small muted">was ${esc(ST.human(s.preExceptionStatus))}</span>` : ''}</div></div>
      ${s.freshness ? `<div class="alert alert-warn" style="margin-bottom:12px"><div><strong>Inactive shipment</strong>${esc(s.freshness.message)}</div></div>` : ''}
      ${s.alerts.filter((a) => a.status !== 'RESOLVED').map((a) => `<div class="alert ${a.severity === 'CRITICAL' ? 'alert-bad' : 'alert-warn'}" style="margin-bottom:8px"><div><strong>${esc(ST.human(a.alert_type))}</strong>${esc(a.message)} <span class="small">(${ST.rel(a.created_at)})</span></div></div>`).join('')}
      <div class="split">
        <div class="stack">
          <section class="card"><div class="card-head"><h3>Actions</h3>${admin ? '' : '<span class="small muted">Support: read-only except NDR & notes</span>'}</div><div class="card-body"><div class="row" style="gap:8px">
            ${admin && s.allowedTransitions.length ? '<button class="btn btn-sm" data-a="status">Change status</button>' : ''}
            ${admin && PRE.includes(s.status) && s.fulfilmentMode === 'AGENT' && !activeAssign ? '<button class="btn btn-sm btn-ok" data-a="assign">Assign agent</button>' : ''}
            ${admin && s.status === 'READY_FOR_DISPATCH' && s.fulfilmentMode === 'AGENT' && !activeAssign ? '<button class="btn btn-sm btn-secondary" data-a="handover">Hand to courier</button>' : ''}
            ${admin && activeAssign && [...PRE, 'DRIVER_ASSIGNED'].includes(s.status) ? '<button class="btn btn-sm btn-secondary" data-a="reassign">Reassign</button>' : ''}
            ${admin && activeAssign && WITH.includes(s.status) ? '<button class="btn btn-sm btn-secondary" data-a="agentHandover">Hand to another agent</button>' : ''}
            ${admin && activeAssign && [...PRE, 'DRIVER_ASSIGNED'].includes(s.status) ? '<button class="btn btn-sm btn-secondary" data-a="unassign">Withdraw assignment</button>' : ''}
            ${admin && s.courier && s.courier.simulated && !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(s.status) ? '<button class="btn btn-sm btn-warn" data-a="simulate">Send simulated courier event</button>' : ''}
            ${['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(s.status) ? '<button class="btn btn-sm btn-danger" data-a="ndr">NDR action</button>' : ''}
            ${canSplit ? '<button class="btn btn-sm btn-secondary" data-a="split">Split into another package</button>' : ''}
            ${admin && s.courier && s.status === 'DELIVERED' && s.codStatus === 'PENDING' ? '<button class="btn btn-sm btn-ok" data-a="cod">Confirm COD remittance</button>' : ''}
            <button class="btn btn-sm btn-ghost" data-a="note">Add note</button>
          </div>${activeAssign ? `<div class="small" style="margin-top:10px">Assignment: <b>${esc(activeAssign.agent)}</b> (${esc(activeAssign.agent_code)}) ${ST.badge(activeAssign.status === 'OFFERED' ? 'PENDING' : 'APPROVED', activeAssign.status === 'OFFERED' ? 'Awaiting acceptance' : 'Accepted')}</div>` : ''}</div></section>
          ${s.fulfilmentMode === 'AGENT' && s.direction !== 'REVERSE' ? `<section class="card" id="dispatch-box"><div class="card-head"><h3>Dispatch</h3>${admin && [...PRE].includes(s.status) ? `<div class="row" style="gap:6px"><select id="prio" style="width:auto;padding:4px 8px;font-size:13px">${['NORMAL', 'HIGH', 'URGENT'].map((p) => `<option ${s.priority === p ? 'selected' : ''}>${p}</option>`).join('')}</select><label class="check small" style="margin:0"><input type="checkbox" id="hold" ${s.dispatchHold ? 'checked' : ''}> Hold</label></div>` : `<span class="small muted">${esc((s.priority || 'NORMAL').toLowerCase())} priority</span>`}</div><div class="card-body" id="dispatch-body"><div class="small muted">Loading decisions…</div></div></section>` : ''}
          <section class="card card-pad"><div class="row between"><h3 style="margin:0">Live tracking</h3><span class="small muted" id="loc-meta">${s.agent && s.agent.location ? `${s.agent.location.source === 'SIMULATED' ? '<span class="tag-demo">SIMULATED</span> ' : 'Device GPS · '}${ST.rel(s.agent.location.at)}${s.agent.location.stale ? ' · <b style="color:var(--warn)">stale</b>' : ''}` : 'No agent GPS'}</span></div>
            <div id="smap" class="map" style="margin-top:10px"></div><div class="small muted" style="margin-top:6px">Dark pin: pickup · blue pin: destination (${esc(ST.human(s.destination.source))}) · trail = last ${s.locationTrail.length} GPS points</div></section>
          <section class="card"><div class="card-head"><h3>Full event history</h3><span class="small muted">incl. internal events</span></div><div class="card-body"><ul class="timeline">${s.events.map((e) => `<li class="${e.type !== 'STATUS' ? 'note' : (e.to === 'DELIVERED' ? 'ok' : (['DELAYED', 'DELIVERY_ATTEMPTED', 'HELD_FOR_REVIEW'].includes(e.to) ? 'ex' : (['FAILED_DELIVERY', 'CANCELLED', 'RETURNING_TO_ORIGIN'].includes(e.to) ? 'bad' : '')))}"><span class="dot"></span>
            <div class="t-title">${e.type === 'STATUS' ? `${e.from ? `${esc(ST.human(e.from))} → ` : ''}${esc(e.label)}` : esc(ST.human(e.type))} ${e.customerVisible ? '' : '<span class="badge b-grey plain">internal</span>'}</div><div class="t-desc">${esc(e.description)}</div><div class="t-meta">${ST.dt(e.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${esc(e.source)}${e.lat != null ? ` · GPS ${e.lat}, ${e.lng}` : ''}</div></li>`).join('')}</ul></div></section>
        </div>
        <div class="stack">
          <section class="card card-pad"><h3>Delivery</h3><dl class="kv">
            <dt>Destination</dt><dd>${esc(s.destination.address)}, ${esc(s.destination.city)} ${esc(s.destination.pincode)}</dd>
            <dt>Instructions</dt><dd>${esc(s.deliveryInstructions || '—')}</dd>
            <dt>ETA</dt><dd>${s.eta ? `${ST.dt(s.eta.at)}<div class="small muted">${esc(s.eta.basisLabel)} (calc. ${ST.rel(s.eta.calculatedAt)})</div>` : '—'}</dd>
            <dt>Promised by</dt><dd>${ST.dt(s.promisedBy)}</dd>${s.scheduledDate ? `<dt>Scheduled</dt><dd>${esc(s.scheduledDate)}</dd>` : ''}
            <dt>Last update</dt><dd>${ST.dt(s.lastUpdateAt)} (${ST.rel(s.lastUpdateAt)})</dd>
            <dt>Mode</dt><dd>${s.fulfilmentMode === 'COURIER' ? `${esc(s.courier.name)} ${s.courier.simulated ? '<span class="tag-demo">SIMULATED</span>' : ''}<div class="mono small">${esc(s.courier.trackingNumber)} · ${esc(s.courier.carrierStatus || 'no scans')}</div>` : 'In-house agent'}</dd>
            <dt>Agent</dt><dd>${s.agent ? `${esc(s.agent.name)} (${esc(s.agent.code)}) · ${esc(s.agent.phone)}` : '—'}</dd>
            <dt>COD</dt><dd>${s.codAmountPaise ? `${rupee(s.codAmountPaise)} ${ST.badge(s.codStatus)}` : 'Not applicable'}</dd>
            <dt>Attempts</dt><dd>${s.attempts.length ? s.attempts.map((x) => `#${x.attempt_no} ${ST.badge(x.outcome === 'DELIVERED' ? 'DELIVERED' : 'FAILED', ST.human(x.outcome))} ${esc(ST.human(x.reason_code || ''))}${x.customer_response ? ` · customer: ${esc(ST.human(x.customer_response))}` : ''}${x.admin_action ? ` · ops: ${esc(ST.human(x.admin_action))}` : ''}`).join('<br>') : 'None'}</dd>
          </dl></section>
          ${s.proofOfDelivery ? `<section class="card card-pad"><h3>Proof of delivery</h3><dl class="kv"><dt>Recipient</dt><dd>${esc(s.proofOfDelivery.recipientName)} ${s.proofOfDelivery.relation ? `(${esc(ST.human(s.proofOfDelivery.relation))})` : ''}</dd><dt>When</dt><dd>${ST.dt(s.proofOfDelivery.deliveredAt)}</dd><dt>Code verified</dt><dd>${s.proofOfDelivery.codeVerified ? 'Yes' : 'No'}</dd>
            <dt>GPS</dt><dd>${s.proofOfDelivery.lat != null ? `${s.proofOfDelivery.lat}, ${s.proofOfDelivery.lng} ${s.proofOfDelivery.locationSource === 'SIMULATED' ? '<span class="tag-demo">SIMULATED</span>' : '(device)'}` : 'Unavailable'}</dd>${s.proofOfDelivery.codCollectedPaise != null ? `<dt>Cash collected</dt><dd>${rupee(s.proofOfDelivery.codCollectedPaise)}</dd>` : ''}</dl>
            <div class="row" style="margin-top:10px">${s.proofOfDelivery.hasPhoto ? `<a class="btn btn-sm btn-secondary" target="_blank" rel="noopener" href="/api/pod/${esc(s.shipmentNumber)}/photo">Photo</a>` : ''}${s.proofOfDelivery.hasSignature ? `<a class="btn btn-sm btn-secondary" target="_blank" rel="noopener" href="/api/pod/${esc(s.shipmentNumber)}/signature">Signature</a>` : ''}</div></section>` : ''}
          <section class="card card-pad"><h3>Packages & items</h3>${s.packages.map((p) => `<div class="small muted mono">${esc(p.packageNumber)} · ${p.weightGrams} g</div>${p.items.map((i) => `<div class="row between small" style="padding:4px 0"><span>${esc(i.name)}</span><b>× ${i.quantity}</b></div>`).join('')}`).join('<div class="divider"></div>')}</section>
          <section class="card"><div class="card-head"><h3>Assignment history</h3></div><div class="table-wrap"><table class="table"><tbody>${s.assignments.map((a) => `<tr><td>${esc(a.agent)}<div class="small muted">${esc(a.agent_code)}</div></td><td>${ST.badge(a.status === 'ACCEPTED' || a.status === 'COMPLETED' ? 'APPROVED' : (a.status === 'OFFERED' ? 'PENDING' : 'REJECTED'), ST.human(a.status))}${a.reject_reason ? `<div class="small muted">${esc(a.reject_reason)}</div>` : ''}</td><td class="small">${ST.dt(a.offered_at)}</td></tr>`).join('') || '<tr><td class="small muted">No assignments yet.</td></tr>'}</tbody></table></div></section>
          ${s.courierEvents.length ? `<section class="card"><div class="card-head"><h3>Courier scans</h3></div><div class="table-wrap"><table class="table"><tbody>${s.courierEvents.map((c) => `<tr><td class="mono small">${esc(c.carrier_status)}</td><td>${c.normalized_status ? ST.badge(c.normalized_status) : '<span class="badge b-red plain">unmapped</span>'}</td><td class="small">${esc(c.location_text || '')}</td><td class="small">${ST.dt(c.occurred_at)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
        </div>
      </div>`;

    // Map
    if (map) { map.remove(); map = null; }
    map = STMap.create(el.querySelector('#smap'), { zoom: 12 });
    const pts = [[s.pickup.lat, s.pickup.lng]];
    L.marker([s.pickup.lat, s.pickup.lng], { icon: STMap.warehouseIcon() }).addTo(map).bindPopup(esc(s.pickup.name));
    if (s.destination.lat != null) { L.marker([s.destination.lat, s.destination.lng], { icon: STMap.homeIcon() }).addTo(map).bindPopup('Destination'); pts.push([s.destination.lat, s.destination.lng]); }
    if (s.locationTrail.length) {
      const trail = s.locationTrail.slice().reverse().map((p) => [p.lat, p.lng]);
      L.polyline(trail, { color: '#6d4ed8', weight: 3, opacity: 0.7, dashArray: s.locationTrail[0].source === 'SIMULATED' ? '6 6' : null }).addTo(map);
    }
    agentMarker = null;
    if (s.agent && s.agent.location) { agentMarker = L.marker([s.agent.location.lat, s.agent.location.lng], { icon: STMap.agentIcon(s.agent.location) }).addTo(map); pts.push([s.agent.location.lat, s.agent.location.lng]); }
    STMap.fit(map, pts);
    A.onLocation = (p) => {
      if (!(p.shipments || []).includes(s.shipmentNumber) || !map) return;
      if (!agentMarker) agentMarker = L.marker([p.lat, p.lng], { icon: STMap.agentIcon({ source: p.source }) }).addTo(map);
      else agentMarker.setLatLng([p.lat, p.lng]);
      const m = el.querySelector('#loc-meta'); if (m) m.innerHTML = `${p.source === 'SIMULATED' ? '<span class="tag-demo">SIMULATED</span> ' : 'Device GPS · '}just now`;
    };

    const post = async (path, body, msg) => { await ST.post(`/api/admin/shipments/${encodeURIComponent(s.shipmentNumber)}/${path}`, body); ST.toast(msg, 'ok'); A.refresh(); };
    const ACT = {
      status() {
        const m = ST.modal({ title: 'Change shipment status', submitLabel: 'Update status',
          body: `<p class="small muted">Only transitions valid from <b>${esc(s.label)}</b> are listed. Delivered requires proof of delivery; pickup is confirmed by the agent.</p>
            ${field('status', 'New status', `<select name="status" id="ns">${s.allowedTransitions.map((t) => `<option value="${t}">${esc(ST.human(t))}</option>`).join('')}</select>`)}
            <div id="rs">${field('reasonCode', 'Reason', `<select name="reasonCode"><option value="">—</option>${reasonOpts}</select>`)}</div>${field('note', 'Note (shown on the timeline)', '<input name="note" maxlength="300">')}`,
          onSubmit: async (fd) => { const p = Object.fromEntries(fd); if (!p.reasonCode) delete p.reasonCode; if (!p.note) delete p.note; await post('status', p, 'Status updated'); } });
        void m;
      },
      assign() {
        ST.modal({ title: 'Assign delivery agent', submitLabel: 'Send assignment offer', body: `<p class="small muted">Overrides auto-dispatch for this shipment. The agent must accept before the shipment moves to Driver Assigned.</p>${field('agentCode', 'Agent', `<select name="agentCode">${A.agentOptions()}</select>`)}${field('reason', 'Reason (recorded with the decision)', '<input name="reason" maxlength="300" placeholder="e.g. Customer asked for this agent">')}`,
          onSubmit: async (fd) => post('assign', { agentCode: fd.get('agentCode'), reason: fd.get('reason') || undefined }, 'Assignment offered') });
      },
      reassign() {
        ST.modal({ title: 'Reassign to another agent', submitLabel: 'Reassign', body: `<p class="small muted">${esc(activeAssign.agent)}'s assignment is withdrawn and they are notified.</p>${field('agentCode', 'New agent', `<select name="agentCode">${A.agentOptions()}</select>`)}${field('reason', 'Reason (required)', '<input name="reason" required maxlength="300">')}`,
          onSubmit: async (fd) => post('assign', { agentCode: fd.get('agentCode'), reason: fd.get('reason'), replace: true }, 'Reassigned') });
      },
      agentHandover() {
        ST.modal({ title: 'Hand the parcel to another agent', submitLabel: 'Approve handover', body: `<div class="alert alert-warn" style="margin-bottom:10px">${esc(activeAssign.agent)} already has the parcel. Approve only once the physical handover is arranged.</div>${field('toAgentCode', 'Receiving agent', `<select name="toAgentCode">${A.agentOptions()}</select>`)}${field('reason', 'Where and why', '<input name="reason" required minlength="5" maxlength="300" placeholder="e.g. Bike breakdown, handing over at Indiranagar 100ft Rd">')}`,
          onSubmit: async (fd) => { await ST.post('/api/admin/intel/dispatch/handover', { shipmentNumber: s.shipmentNumber, toAgentCode: fd.get('toAgentCode'), reason: fd.get('reason') }); ST.toast('Handover recorded', 'ok'); A.refresh(); } });
      },
      unassign() { ST.confirm('Withdraw assignment', 'The agent is notified and auto-dispatch looks for someone else.', 'Withdraw', 'btn-danger').then((ok) => ok && post('unassign', {}, 'Assignment withdrawn').catch((e) => ST.toast(ST.errorText(e), 'bad'))); },
      handover() {
        ST.modal({ title: 'Hand over to courier', submitLabel: 'Hand over', body: `<div class="alert alert-warn" style="margin-bottom:10px">Both couriers are <b>simulated</b>. Status updates arrive only as signed webhook events (send them from this page).</div>
          ${field('courierCode', 'Courier', '<select name="courierCode"><option value="MOCK_SWIFT">SwiftShip Express — simulated</option><option value="MOCK_BHARAT">Bharat Logistics — simulated</option></select>')}${field('trackingNumber', 'Courier tracking number (optional)', '<input name="trackingNumber" placeholder="Auto-generated if empty">')}`,
        onSubmit: async (fd) => { const p = Object.fromEntries(fd); if (!p.trackingNumber) delete p.trackingNumber; await post('handover', p, 'Handed to courier'); } });
      },
      simulate() {
        const codes = s.courier.code === 'MOCK_BHARAT' ? bharatCodes : swiftCodes;
        ST.modal({ title: `Simulate ${s.courier.name} event`, submitLabel: 'Sign & send event',
          body: `<p class="small">Builds a payload in this courier's own vocabulary, signs it with HMAC-SHA256 and sends it through the same webhook pipeline a real courier would use. Labelled as simulated everywhere.</p>${field('carrierStatus', 'Courier status', `<select name="carrierStatus">${codes.map((c) => `<option>${esc(c)}</option>`).join('')}<option value="Weighed At Hub">Weighed At Hub (unmapped — will fail)</option></select>`)}`,
          onSubmit: async (fd) => {
            const r = await ST.post('/api/admin/integrations/simulate', { shipmentNumber: s.shipmentNumber, carrierStatus: fd.get('carrierStatus') });
            ST.toast(r.result.processed === false ? `Event logged but not applied: ${r.result.error}` : `Courier event ${r.result.outcome || ''} → ${ST.human(r.result.status || '')}`, r.result.processed === false ? 'bad' : 'ok', 6000); A.refresh();
          } });
      },
      ndr() {
        ST.modal({ title: 'Failed delivery — next step', submitLabel: 'Apply',
          body: `${field('action', 'Action', `<select name="action">${s.status === 'DELIVERY_ATTEMPTED' ? '<option value="REATTEMPT">Re-attempt with same agent</option>' : ''}<option value="REASSIGN">Return to hub & reassign</option><option value="RTO">Return to origin (RTO)</option>${s.status !== 'FAILED_DELIVERY' ? '<option value="MARK_FAILED">Mark delivery failed</option>' : ''}</select>`)}
            ${field('scheduledDate', 'Re-attempt date (optional)', '<input type="date" name="scheduledDate">')}${field('note', 'Note', '<input name="note" maxlength="300">')}`,
          onSubmit: async (fd) => { const p = Object.fromEntries(fd); if (!p.scheduledDate) delete p.scheduledDate; await post('ndr-action', p, 'NDR action applied'); } });
      },
      split() {
        ST.modal({ title: 'Split into a new package', submitLabel: 'Create new shipment', wide: true,
          body: `<p class="small muted">Selected quantities move to a new shipment with its own tracking ID, package ID, ETA and delivery confirmation. At least one unit must stay in this shipment.</p>
            <table class="table"><thead><tr><th>Item</th><th class="num">In shipment</th><th class="num">Move</th></tr></thead><tbody>${items.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${i.quantity}</td><td class="num"><input type="number" name="mv-${i.orderItemId}" min="0" max="${i.quantity}" value="0" style="width:80px"></td></tr>`).join('')}</tbody></table>`,
          onSubmit: async (fd) => {
            const allocations = items.map((i) => ({ orderItemId: i.orderItemId, quantity: Number(fd.get(`mv-${i.orderItemId}`)) })).filter((a) => a.quantity > 0);
            const r = await ST.post(`/api/admin/shipments/${encodeURIComponent(s.shipmentNumber)}/split`, { allocations });
            ST.toast(`Created ${r.shipmentNumber}`, 'ok'); A.refresh();
          } });
      },
      cod() { ST.modal({ title: 'Confirm courier COD remittance', submitLabel: 'Confirm', body: `<p class="small">Record only after the courier remitted ${rupee(s.codAmountPaise)}.</p>${field('reference', 'Remittance reference', '<input name="reference" required>')}`, onSubmit: async (fd) => post('cod-confirm', { reference: fd.get('reference') }, 'COD marked collected') }); },
      note() { ST.modal({ title: 'Add timeline note', submitLabel: 'Add note', body: `${field('note', 'Note', '<textarea name="note" required maxlength="400"></textarea>')}<label class="check"><input type="checkbox" name="customerVisible"> Visible to the customer</label>`, onSubmit: async (fd) => post('note', { note: fd.get('note'), customerVisible: !!fd.get('customerVisible') }, 'Note added') }); },
    };
    el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => ACT[b.dataset.a]()));
    const box = el.querySelector('#dispatch-body');
    if (box) {
      const comp = (c) => (c.components ? Object.entries(c.components).map(([k, v]) => `${k} ${Math.round(v)}`).join(' · ') : '');
      Promise.all([ST.get(`/api/admin/intel/dispatch/decisions/${encodeURIComponent(s.shipmentNumber)}`), PRE.includes(s.status) && !activeAssign ? ST.get(`/api/admin/intel/dispatch/preview/${encodeURIComponent(s.shipmentNumber)}`) : null]).then(([dec, prev]) => {
        if (!document.body.contains(box)) return;
        const last = dec.items.find((d) => d.outcome !== 'SKIPPED');
        const ranking = prev ? prev.candidates : (last && last.candidates) || [];
        box.innerHTML = `${last ? `<p class="small" style="margin:0 0 8px"><b>${esc(ST.human(last.mode))} · ${esc(ST.human(last.outcome))}</b> ${ST.rel(last.created_at)}${last.actor ? ` by ${esc(last.actor)}` : ''}<br>${esc(last.explanation)}</p>` : '<p class="small muted" style="margin:0 0 8px">No dispatch decision yet.</p>'}
          ${ranking.length ? `<div class="small muted" style="margin-bottom:4px">${prev ? 'Who would get it now' : 'Candidates at decision time'}</div><div class="table-wrap"><table class="table"><tbody>${ranking.slice(0, 6).map((c) => `<tr><td><b>${esc(c.name)}</b> <span class="muted small">${esc(c.agentCode)}</span><div class="small muted">${c.eligible ? esc(comp(c)) : esc((c.ineligibleReasons || []).join(', '))}</div></td><td class="num">${c.eligible ? `<b>${Math.round(c.score * 10) / 10}</b>` : '<span class="muted">not eligible</span>'}</td></tr>`).join('')}</tbody></table></div>` : ''}
          ${dec.items.length > 1 ? `<details class="small" style="margin-top:8px"><summary>History (${dec.items.length})</summary><ul class="feed">${dec.items.map((d) => `<li>${ST.dt(d.created_at)} · ${esc(ST.human(d.mode))} · ${esc(ST.human(d.outcome))}${d.agent ? ` → ${esc(d.agent)}` : ''}<div class="muted">${esc(d.explanation)}</div></li>`).join('')}</ul></details>` : ''}`;
      }).catch((e) => { box.innerHTML = `<div class="small muted">${esc(ST.errorText(e))}</div>`; });
      const prio = el.querySelector('#prio'); const hold = el.querySelector('#hold');
      const save = (body) => ST.post(`/api/admin/intel/shipments/${encodeURIComponent(s.shipmentNumber)}/priority`, body).then(() => { ST.toast('Saved', 'ok'); A.refresh(); }).catch((e) => ST.toast(ST.errorText(e), 'bad'));
      if (prio) prio.addEventListener('change', () => save({ priority: prio.value }));
      if (hold) hold.addEventListener('change', () => save({ hold: hold.checked }));
    }
  };
})();
