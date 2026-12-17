(function () {
  'use strict';
  const { esc } = ST;
  const main = document.getElementById('main');
  ST.storeChrome('');
  const token = new URLSearchParams(location.hash.slice(1)).get('t');
  let proof = null;
  try { proof = sessionStorage.getItem(`st_proof_${token}`); } catch (_) { /* ignore */ }

  function lookupForm(msg) {
    main.innerHTML = `<div class="card card-pad" style="max-width:560px;margin:0 auto">
      <div class="eyebrow">ShipTrack</div><h1>Track your shipment</h1>
      ${msg ? `<div class="alert alert-warn" style="margin-bottom:12px">${esc(msg)}</div>` : ''}
      <p class="muted">Open the secure tracking link from your order confirmation, or sign in to see all your orders.</p>
      <div class="row"><a class="btn" href="/orders.html">Sign in & view my orders</a></div>
      <div class="divider"></div><p class="small muted">For your privacy, tracking links are unguessable, expire automatically and never show your full address or phone number without verification.</p></div>`;
  }

  async function load() {
    const r = await ST.get(`/api/track/${encodeURIComponent(token)}`, { headers: proof ? { 'X-Track-Proof': proof } : {} });
    const o = r.order;
    if (!r.verified) { proof = null; try { sessionStorage.removeItem(`st_proof_${token}`); } catch (_) { /* ignore */ } }
    document.title = `Tracking ${o.orderNumber} · ShipTrack`;
    main.innerHTML = `
      <div class="row between" style="margin-bottom:14px"><div><div class="eyebrow">Shipment tracking</div><h1 style="margin:0">Order <span class="mono">${esc(o.orderNumber)}</span></h1>
        <div class="muted small">For ${esc(o.customer.name)} · ${esc(o.address.city)} ${esc(o.address.pincode)}</div></div><div class="row"><span id="live" class="small muted"></span>${ST.badge(o.status)}</div></div>
      ${r.verified ? `<div class="alert alert-ok" style="margin-bottom:16px"><div><strong>Verified</strong>Showing the full delivery address and live agent location for 30 minutes.</div></div>`
        : `<form class="card card-pad row" id="verify" style="margin-bottom:16px;align-items:end" novalidate><div style="flex:1;min-width:220px"><b>See full address & live location</b><div class="small muted">Enter the last 4 digits of the recipient's mobile number (${esc(o.customer.phone)}).</div></div>
           <div class="field" style="margin:0;width:130px"><label class="sr-only" for="l4">Last 4 digits</label><input id="l4" name="phoneLast4" inputmode="numeric" maxlength="4" placeholder="••••" required><div class="err"></div></div><button class="btn">Verify</button></form>`}
      ${r.verified && o.address.line ? `<div class="card card-pad small" style="margin-bottom:16px"><b>Delivery address:</b> ${esc(o.address.line)}, ${esc(o.address.city)}, ${esc(o.address.state)} ${esc(o.address.pincode)}</div>` : ''}
      ${o.split ? `<div class="alert alert-info" style="margin-bottom:16px"><div><strong>${o.shipments.length} packages</strong>This order is being delivered in separate shipments, each tracked below.</div></div>` : ''}
      <div>${o.shipments.map((s, i) => TrackView.shipmentCard(s, { owner: false, index: i, total: o.shipments.length })).join('')}</div>
      <p class="small muted" style="margin-top:16px">Want to change the address, reschedule or cancel? <a href="/order.html?o=${encodeURIComponent(o.orderNumber)}">Sign in to manage this order</a>.</p>`;
    TrackView.mountMaps(o);
    ST.liveIndicator(document.getElementById('live'));
    const vf = document.getElementById('verify');
    if (vf) vf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fieldEl = vf.querySelector('.field'); fieldEl.classList.remove('invalid');
      try {
        const res = await ST.busy(vf.querySelector('button'), () => ST.post(`/api/track/${encodeURIComponent(token)}/verify`, { phoneLast4: vf.phoneLast4.value }));
        proof = res.proof; try { sessionStorage.setItem(`st_proof_${token}`, proof); } catch (_) { /* ignore */ }
        await load(); subscribe();
      } catch (ex) { fieldEl.classList.add('invalid'); fieldEl.querySelector('.err').textContent = ST.errorText(ex); }
    });
  }

  let sock = null;
  async function subscribe() {
    try {
      sock = sock || await ST.socket();
      sock.emit('subscribe:track', { token, proof }, () => {});
    } catch (_) { /* polling below */ }
  }
  (async () => {
    if (!token) return lookupForm();
    try {
      await load();
      await subscribe();
      let t = null;
      sock.on('connect', subscribe);
      sock.on('track:refresh', () => { clearTimeout(t); t = setTimeout(() => load().catch(() => {}), 400); });
      sock.on('agent:location', (p) => TrackView.moveAgent(p));
      setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 60000);
    } catch (e) {
      lookupForm(e.status === 404 || e.status === 410 ? ST.errorText(e) : `Could not load tracking: ${ST.errorText(e)}`);
    }
  })();
})();
