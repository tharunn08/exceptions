/* Shared shipment tracking renderer (customer order page + public tracking page). */
(function () {
  'use strict';
  const { esc, rupee } = ST;
  const R = {};
  window.TrackView = R;
  const maps = new Map(); // shipmentNumber -> { map, agentMarker }

  const BASIS_SHORT = {
    LIVE_GPS_DISTANCE: 'Live GPS estimate', ASSIGNED_ROUTE_ESTIMATE: 'Route estimate', ROUTE_DISTANCE_NO_GPS: 'Route estimate (no GPS)',
    STANDARD_SLA: 'Standard delivery promise', REVISED_AFTER_DELAY: 'Revised estimate', CUSTOMER_SCHEDULED_DATE: 'Your chosen date',
  };

  function progress(s) {
    const cur = s.currentRank;
    const ex = ['DELAYED', 'HELD_FOR_REVIEW', 'DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(s.status);
    const segs = s.timelineSteps.map((st, i) => `<div class="seg ${i <= cur ? (ex && i === cur ? 'bad' : 'done') : ''}" title="${esc(st.label)}"></div>`).join('');
    return `<div class="progress-track" aria-hidden="true">${segs}</div><div class="progress-labels"><span>Ordered</span><span>Packed</span><span>Picked up</span><span>Out for delivery</span><span>Delivered</span></div>`;
  }

  function etaBox(s) {
    if (s.status === 'DELIVERED') return `<div class="eta-box confirmed"><div class="small"><b>Delivered</b> · confirmed</div><div class="big">${ST.dt(s.deliveredAt)}</div></div>`;
    if (['CANCELLED', 'RETURNED', 'RETURNING_TO_ORIGIN'].includes(s.status)) return `<div class="eta-box" style="background:#eef1f5"><div class="small"><b>${esc(s.label)}</b></div><div class="big" style="color:var(--ink-2)">No delivery planned</div></div>`;
    if (!s.eta) return '<div class="eta-box"><div class="small">Estimated delivery</div><div class="big">Not available yet</div></div>';
    const live = s.eta.basis === 'LIVE_GPS_DISTANCE' || s.eta.basis === 'ASSIGNED_ROUTE_ESTIMATE';
    return `<div class="eta-box"><div class="small"><b>Estimated</b> delivery · ${esc(BASIS_SHORT[s.eta.basis] || '')}</div>
      <div class="big">${live ? `by ${new Date(s.eta.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })} today` : ST.date(s.eta.at)}</div>
      <div class="small muted" title="${esc(s.eta.basisLabel)}">${esc(s.eta.basisLabel)} Calculated ${ST.rel(s.eta.calculatedAt)}.</div></div>`;
  }

  function timeline(s) {
    if (!s.events.length) return '<p class="muted small">No tracking events yet.</p>';
    return `<ul class="timeline">${s.events.map((e) => {
      const cls = e.type !== 'STATUS' ? 'note' : (e.to === 'DELIVERED' ? 'ok' : (['DELAYED', 'DELIVERY_ATTEMPTED', 'HELD_FOR_REVIEW'].includes(e.to) ? 'ex' : (['FAILED_DELIVERY', 'CANCELLED', 'RETURNING_TO_ORIGIN'].includes(e.to) ? 'bad' : '')));
      const title = e.type === 'STATUS' ? e.label : ({ CUSTOMER_REQUEST: 'Your request', ASSIGNMENT: 'Assignment', NOTE: 'Update', CARRIER: 'Courier update' }[e.type] || 'Update');
      return `<li class="${cls}"><span class="dot"></span><div class="t-title">${esc(title)}</div><div class="t-desc">${esc(e.description)}</div><div class="t-meta">${ST.dt(e.at)} · ${esc(ST.human(e.source))}</div></li>`;
    }).join('')}</ul>`;
  }

  function items(s) {
    return s.packages.map((p) => `<div class="small muted" style="margin-bottom:6px">Package <span class="mono">${esc(p.packageNumber)}</span></div>
      ${p.items.map((i) => `<div class="row" style="gap:10px;margin-bottom:8px">${i.image ? `<img src="${esc(i.image)}" alt="" width="44" height="44" style="border-radius:10px;background:#f1f4f9">` : ''}<div><b>${esc(i.name)}</b><div class="small muted">Qty ${i.quantity}</div></div></div>`).join('')}`).join('');
  }

  R.shipmentCard = function shipmentCard(s, { owner = false, index = 0, total = 1 } = {}) {
    const a = s.actions || {};
    const agentLoc = s.agent && s.agent.location;
    const showMap = !!(s.destination && s.destination.lat != null) || !!agentLoc;
    return `<article class="ship-card" data-ship="${esc(s.shipmentNumber)}">
      <div class="ship-head">
        <div class="row between">
          <div><div class="small muted">${total > 1 ? `Shipment ${index + 1} of ${total} · ` : ''}Tracking ID</div><div class="mono" style="font-size:16px;font-weight:700">${esc(s.shipmentNumber)}</div></div>
          <div class="row">${s.isDelayed ? '<span class="badge b-amber">Delayed</span>' : ''}${ST.badge(s.status, s.label)}</div>
        </div>
        ${progress(s)}
      </div>
      <div class="card-body">
        <p style="margin-bottom:12px"><b>${esc(s.explanation)}</b>${s.delayReason && s.isDelayed ? ` <span class="muted">Reason: ${esc(s.delayReason)}</span>` : ''}</p>
        ${s.freshness ? `<div class="alert alert-warn" style="margin-bottom:12px"><div><strong>No recent update</strong>${esc(s.freshness.message)}</div></div>` : ''}
        ${s.ndrAwaitingCustomer && owner ? `<div class="alert alert-bad" style="margin-bottom:12px"><div><strong>We couldn’t deliver — tell us what to do</strong>${esc((s.attempts.filter((x) => x.outcome === 'FAILED').slice(-1)[0] || {}).reason_note || 'The agent could not complete delivery.')} <div style="margin-top:8px"><button class="btn btn-sm btn-danger" data-act="ndr" data-s="${esc(s.shipmentNumber)}">Respond now</button></div></div></div>` : ''}
        <div class="grid grid-2" style="gap:14px;margin-bottom:14px">
          ${etaBox(s)}
          <div class="small">
            <div><b>Last update:</b> ${ST.dt(s.lastUpdateAt)} <span class="muted">(${ST.rel(s.lastUpdateAt)})</span></div>
            ${s.promisedBy && s.status !== 'DELIVERED' ? `<div><b>Promised by:</b> ${ST.date(s.promisedBy)}</div>` : ''}
            ${s.scheduledDate ? `<div><b>Scheduled for:</b> ${ST.date(`${s.scheduledDate}T06:00:00Z`)}</div>` : ''}
            ${s.courier ? `<div><b>Courier:</b> ${esc(s.courier.name)} ${s.courier.simulated ? '<span class="tag-demo">SIMULATED</span>' : ''}<br><span class="muted">Courier tracking no.</span> <span class="mono">${esc(s.courier.trackingNumber)}</span>${s.courier.lastCarrierUpdateAt ? `<br><span class="muted">Last courier scan ${ST.rel(s.courier.lastCarrierUpdateAt)}: ${esc(s.courier.carrierStatus)}</span>` : '<br><span class="muted">No courier scans received yet.</span>'}</div>` : ''}
            ${s.agent ? `<div><b>Delivery agent:</b> ${esc(s.agent.name)} · ${esc(ST.human(s.agent.vehicle))}</div>` : ''}
            ${s.codAmountPaise && owner ? `<div><b>Cash on delivery:</b> ${rupee(s.codAmountPaise)} ${ST.badge(s.codStatus)}</div>` : ''}
          </div>
        </div>
        ${owner && s.deliveryCode ? `<div class="row" style="margin-bottom:14px;align-items:center"><div class="code-box" aria-label="Delivery code">${esc(s.deliveryCode)}</div><div class="small muted" style="max-width:360px">Share this <b>delivery code</b> with the agent only when you receive the package. It proves the handover happened.</div></div>` : ''}
        ${showMap ? `<div class="map" id="map-${esc(s.shipmentNumber)}"></div>
          <div class="small muted" style="margin:6px 0 12px" id="maplegend-${esc(s.shipmentNumber)}">${agentLoc ? `🛵 Agent location ${agentLoc.source === 'SIMULATED' ? '<span class="tag-demo">SIMULATED GPS</span>' : '(device GPS)'} updated ${ST.rel(agentLoc.at)}${agentLoc.stale ? ' — <b>location is stale</b>, the agent may be offline' : ''}` : (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(s.status) && s.fulfilmentMode === 'AGENT' ? 'Agent location not shared yet.' : '🏠 Your delivery location')}</div>` : ''}
        ${s.proofOfDelivery ? `<div class="alert alert-ok" style="margin-bottom:12px"><div><strong>Proof of delivery</strong>Received by ${esc(s.proofOfDelivery.recipientName)}${s.proofOfDelivery.relation ? ` (${esc(ST.human(s.proofOfDelivery.relation))})` : ''} at ${ST.dt(s.proofOfDelivery.deliveredAt)}. ${s.proofOfDelivery.codeVerified ? 'Delivery code verified.' : ''} ${owner && s.proofOfDelivery.hasPhoto ? `<a href="/api/pod/${esc(s.shipmentNumber)}/photo" target="_blank" rel="noopener">View photo</a>` : ''} ${owner && s.proofOfDelivery.hasSignature ? ` · <a href="/api/pod/${esc(s.shipmentNumber)}/signature" target="_blank" rel="noopener">View signature</a>` : ''}</div></div>` : ''}
        <div class="grid grid-2" style="gap:18px">
          <div><h4>Items in this shipment</h4>${items(s)}</div>
          <div><h4>Tracking history</h4>${timeline(s)}</div>
        </div>
        ${owner ? `<div class="divider"></div><div class="row">
          ${a.changeAddress !== 'NONE' ? `<button class="btn btn-sm btn-secondary" data-act="address" data-s="${esc(s.shipmentNumber)}">Change address${a.changeAddress === 'REVIEW' ? ' (needs review)' : ''}</button>` : ''}
          ${a.reschedule ? `<button class="btn btn-sm btn-secondary" data-act="reschedule" data-s="${esc(s.shipmentNumber)}">Reschedule</button>` : ''}
          ${a.instructions ? `<button class="btn btn-sm btn-secondary" data-act="instructions" data-s="${esc(s.shipmentNumber)}">Delivery instructions</button>` : ''}
          ${a.cancel !== 'NONE' ? `<button class="btn btn-sm btn-ghost" data-act="cancel" data-s="${esc(s.shipmentNumber)}" style="color:var(--bad)">Cancel${a.cancel === 'REVIEW' ? ' (needs review)' : ''}</button>` : ''}
          ${a.requestReturn ? `<button class="btn btn-sm btn-secondary" data-act="return" data-s="${esc(s.shipmentNumber)}">Return items</button>` : ''}
          <button class="btn btn-sm btn-ghost" data-act="help" data-s="${esc(s.shipmentNumber)}">Get help</button>
        </div>` : ''}
      </div></article>`;
  };

  /** Draw / refresh Leaflet maps for each shipment after its card HTML is in the DOM. */
  R.mountMaps = function mountMaps(order) {
    for (const s of order.shipments) {
      const el = document.getElementById(`map-${s.shipmentNumber}`);
      if (!el) continue;
      const prev = maps.get(s.shipmentNumber);
      if (prev) prev.map.remove();
      const map = STMap.create(el, { zoom: 13 });
      const pts = [];
      if (s.destination && s.destination.lat != null) { L.marker([s.destination.lat, s.destination.lng], { icon: STMap.homeIcon() }).addTo(map).bindPopup('Delivery location'); pts.push([s.destination.lat, s.destination.lng]); }
      if (s.pickup && s.agent && s.agent.location && ['DRIVER_ASSIGNED'].includes(s.status)) { L.marker([s.pickup.lat, s.pickup.lng], { icon: STMap.warehouseIcon() }).addTo(map).bindPopup(esc(s.pickup.name)); pts.push([s.pickup.lat, s.pickup.lng]); }
      let agentMarker = null;
      if (s.agent && s.agent.location) {
        agentMarker = L.marker([s.agent.location.lat, s.agent.location.lng], { icon: STMap.agentIcon(s.agent.location) }).addTo(map).bindPopup(`${esc(s.agent.name)} · ${s.agent.location.source === 'SIMULATED' ? 'simulated GPS' : 'device GPS'}`);
        pts.push([s.agent.location.lat, s.agent.location.lng]);
      }
      STMap.fit(map, pts);
      maps.set(s.shipmentNumber, { map, agentMarker });
    }
  };

  /** Live agent position push (socket) → move marker without a full refetch. */
  R.moveAgent = function moveAgent(payload) {
    for (const sn of payload.shipments || []) {
      const m = maps.get(sn);
      if (!m) continue;
      const loc = { source: payload.source, stale: false };
      if (!m.agentMarker) m.agentMarker = L.marker([payload.lat, payload.lng], { icon: STMap.agentIcon(loc) }).addTo(m.map);
      else { m.agentMarker.setLatLng([payload.lat, payload.lng]); m.agentMarker.setIcon(STMap.agentIcon(loc)); }
      const lg = document.getElementById(`maplegend-${sn}`);
      if (lg) lg.innerHTML = `🛵 Agent location ${payload.source === 'SIMULATED' ? '<span class="tag-demo">SIMULATED GPS</span>' : '(device GPS)'} updated just now`;
    }
  };
})();
