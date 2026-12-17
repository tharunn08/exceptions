(function () {
  'use strict';
  const { esc, rupee, field } = ST;
  const main = document.getElementById('main');
  const idem = ST.idemKey(); // one key per checkout page load → safe against double submits
  const loc = { lat: null, lng: null, accuracy: null, source: 'MANUAL', confirmed: false };
  let map = null; let marker = null; let accCircle = null; let cfg = null;

  const STATES = ['Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal', 'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Lakshadweep'];

  async function init() {
    const user = await ST.storeChrome('');
    if (!user || user.role !== 'CUSTOMER') { location.href = '/login.html?next=/checkout.html'; return; }
    const [cart, c] = await Promise.all([ST.get('/api/cart'), ST.get('/api/config')]);
    cfg = c;
    if (!cart.items.length) { main.innerHTML = `<div class="card">${ST.emptyState('cart', 'Your cart is empty', 'Add products before checking out.', '<a class="btn" href="/">Shop now</a>')}</div>`; return; }
    main.innerHTML = `
      <div class="steps" style="margin-bottom:10px"><span class="on">1 Cart</span>›<span class="on">2 Delivery & payment</span>›<span>3 Confirmation</span></div>
      <h1>Checkout</h1>
      <form id="f" novalidate class="split">
        <div class="stack">
          <section class="card card-pad">
            <h3>Contact</h3>
            <div class="form-grid">
              ${field('name', 'Recipient name', `<input id="f-name" name="name" autocomplete="name" value="${esc(user.name)}" required>`)}
              ${field('phone', 'Mobile number', `<input id="f-phone" name="phone" inputmode="numeric" maxlength="10" autocomplete="tel-national" value="${esc(user.phone || '')}" required>`, 'Used by the delivery agent and for tracking verification.')}
              <div class="full">${field('email', 'Email', `<input id="f-email" name="email" type="email" autocomplete="email" value="${esc(user.email)}" required>`)}</div>
            </div>
          </section>

          <section class="card card-pad">
            <div class="row between"><h3 style="margin:0">Delivery location</h3><span id="loc-badge" class="badge b-grey plain">Address only</span></div>
            <p class="small muted" style="margin-top:6px">Share your location for a precise drop point, or drop a pin on the map. You can always edit the address fields.</p>
            <div class="row" style="margin-bottom:10px">
              <button type="button" class="btn" id="gps-btn">${ST.icon('pin', 16)}Use my current location</button>
              <button type="button" class="btn btn-secondary" id="pin-btn">Drop a pin on the map</button>
              <button type="button" class="btn btn-ghost hidden" id="clear-btn">Remove pin</button>
            </div>
            <div id="loc-msg" class="hidden" style="margin-bottom:10px"></div>
            <div id="map-wrap" class="hidden">
              <div id="map" class="map" aria-label="Delivery location map"></div>
              <div class="row between small" style="margin-top:8px"><span id="coords" class="muted mono"></span><button type="button" class="linklike small hidden" id="regeo-btn">↻ Update address from pin</button></div>
              <label class="check" style="margin-top:10px"><input type="checkbox" id="confirm-pin" name="locationConfirmed"> <span>I confirm the pin marks my delivery location. <span class="muted">Drag the pin or tap the map to adjust.</span></span></label>
              <div class="field" style="margin:0"><input type="hidden" name="location"><div class="err"></div></div>
            </div>
            <div class="divider"></div>
            <div class="form-grid">
              <div class="full">${field('line', 'House / flat, street, area', '<input id="f-line" name="line" autocomplete="street-address" required>')}</div>
              <div class="full">${field('landmark', 'Landmark (optional)', '<input id="f-landmark" name="landmark">')}</div>
              ${field('city', 'City', '<input id="f-city" name="city" autocomplete="address-level2" required>')}
              ${field('state', 'State', `<select id="f-state" name="state" required><option value="">Select state</option>${STATES.map((s) => `<option>${esc(s)}</option>`).join('')}</select>`)}
              ${field('pincode', 'PIN code', '<input id="f-pincode" name="pincode" inputmode="numeric" maxlength="6" autocomplete="postal-code" required>')}
              <div class="full">${field('instructions', 'Delivery instructions (optional)', '<textarea id="f-instructions" name="instructions" maxlength="300" placeholder="e.g. Ring the bell twice, leave with security"></textarea>')}</div>
            </div>
          </section>

          <section class="card card-pad">
            <h3>Payment</h3>
            <div class="grid grid-2">
              <label class="radio-card"><input type="radio" name="paymentMethod" value="COD" checked><span><b>Cash on delivery</b><br><span class="small muted">Pay the agent at handover. Keep the exact amount ready.</span></span></label>
              <label class="radio-card"><input type="radio" name="paymentMethod" value="PREPAID_DEMO"><span><b>Prepaid — demo</b> <span class="tag-demo">DEMO</span><br><span class="small muted">Simulated payment. No card, UPI or bank details are collected and no money is charged.</span></span></label>
            </div>
            <div class="field hidden" id="ack-wrap" style="margin-top:12px"><label class="check"><input type="checkbox" name="demoPaymentAcknowledged"> <span>I understand this is a <b>demo payment</b> and no real payment is taken.</span></label><div class="err"></div></div>
          </section>
        </div>

        <aside class="card card-pad" style="position:sticky;top:84px">
          <h3>Order summary</h3>
          ${cart.items.map((i) => `<div class="row between small" style="padding:6px 0"><span>${esc(i.name)} × ${i.quantity}</span><span>${rupee(i.lineTotalPaise)}</span></div>`).join('')}
          <div class="divider"></div>
          <div class="summary-line"><span>Subtotal</span><span>${rupee(cart.subtotalPaise)}</span></div>
          <div class="summary-line"><span>Delivery</span><span>${cart.shippingPaise ? rupee(cart.shippingPaise) : 'Free'}</span></div>
          <div class="summary-line total"><span>Total</span><span>${rupee(cart.totalPaise)}</span></div>
          <div class="alert alert-bad hidden" id="err" style="margin-top:12px"></div>
          <button class="btn btn-lg btn-block" type="submit" style="margin-top:14px">Place order</button>
          <div class="small muted" style="margin-top:10px">Estimated delivery is shown on the confirmation page with how it was calculated.</div>
        </aside>
      </form>`;
    wire();
  }

  function setMsg(kind, html) {
    const m = document.getElementById('loc-msg');
    m.className = `alert alert-${kind}`; m.innerHTML = html;
  }
  function setBadge() {
    const b = document.getElementById('loc-badge');
    const map = { GPS: ['b-green', `Device GPS${loc.accuracy ? ` · ±${Math.round(loc.accuracy)} m` : ''}`], MAP_PIN: ['b-blue', 'Pin set on map'], MANUAL: ['b-grey', 'Address only'] };
    const [cls, txt] = map[loc.lat == null ? 'MANUAL' : loc.source];
    b.className = `badge ${cls}`; b.textContent = txt;
    document.getElementById('coords').textContent = loc.lat == null ? '' : `${loc.lat.toFixed(6)}, ${loc.lng.toFixed(6)}`;
    document.getElementById('clear-btn').classList.toggle('hidden', loc.lat == null);
  }

  function ensureMap(center, zoom) {
    document.getElementById('map-wrap').classList.remove('hidden');
    if (!map) {
      map = STMap.create(document.getElementById('map'), { center: center || [cfg.warehouse.lat, cfg.warehouse.lng], zoom: zoom || 12 });
      map.on('click', (e) => placePin(e.latlng.lat, e.latlng.lng, 'MAP_PIN'));
    } else if (center) map.setView(center, zoom || map.getZoom());
    setTimeout(() => map.invalidateSize(), 50);
  }

  function placePin(lat, lng, source, accuracy) {
    loc.lat = lat; loc.lng = lng; loc.source = source; loc.accuracy = accuracy ?? null; loc.confirmed = false;
    document.getElementById('confirm-pin').checked = false;
    if (!marker) {
      marker = L.marker([lat, lng], { draggable: true, icon: STMap.homeIcon(), keyboard: true, title: 'Delivery location (drag to adjust)' }).addTo(map);
      marker.on('dragend', () => { const p = marker.getLatLng(); placePin(p.lat, p.lng, 'MAP_PIN'); document.getElementById('regeo-btn').classList.remove('hidden'); });
    } else marker.setLatLng([lat, lng]);
    if (accCircle) { accCircle.remove(); accCircle = null; }
    if (accuracy && source === 'GPS') accCircle = L.circle([lat, lng], { radius: accuracy, color: '#2f6bff', weight: 1, fillOpacity: 0.08 }).addTo(map);
    setBadge();
  }

  async function reverseGeocode(lat, lng, { onlyEmpty = false } = {}) {
    if (!cfg.geocodingEnabled) { setMsg('info', 'Address lookup is not available on this server. Please type your address — your pin is saved.'); return; }
    setMsg('info', '<span class="dot-live"></span> Looking up the address for this location…');
    try {
      const r = await ST.get(`/api/geo/reverse?lat=${lat}&lng=${lng}`);
      if (!r.available) { setMsg('warn', `${esc(r.reason)}`); return; }
      const a = r.address; const filled = [];
      const put = (name, val) => {
        const el = document.querySelector(`[name="${name}"]`);
        if (!val || (onlyEmpty && el.value.trim())) return;
        if (name === 'state') { const opt = [...el.options].find((o) => o.value.toLowerCase() === val.toLowerCase()); if (!opt) return; }
        el.value = val; filled.push(name);
        el.style.background = '#f2f7ff';
      };
      put('line', a.line); put('city', a.city); put('state', a.state); put('pincode', a.pincode);
      setMsg('ok', `<div><strong>Address filled from your location.</strong> Please check every field and add your house/flat number.${r.pincodeReliable ? '' : ' <b>PIN code could not be determined reliably</b> — please enter it.'}<div class="small muted" style="margin-top:4px">${esc(r.attribution)}</div></div>`);
      if (!filled.includes('pincode')) document.getElementById('f-pincode').focus();
    } catch (e) {
      setMsg('warn', 'Address lookup failed. Please type your address — your pin location is still saved.');
    }
  }

  function useGps(btn) {
    if (!('geolocation' in navigator)) { setMsg('warn', 'Your browser does not support location access. Drop a pin on the map or type your address.'); return; }
    if (!window.isSecureContext) { setMsg('warn', 'Location access needs a secure (HTTPS) connection. Drop a pin on the map instead.'); return; }
    btn.disabled = true; btn.classList.add('loading');
    setMsg('info', 'Waiting for location permission… Your browser will ask before sharing.');
    navigator.geolocation.getCurrentPosition((pos) => {
      btn.disabled = false; btn.classList.remove('loading');
      const { latitude, longitude, accuracy } = pos.coords;
      if (latitude < 6 || latitude > 38 || longitude < 68 || longitude > 98) {
        setMsg('warn', 'Your location appears to be outside India, where we deliver. Please drop a pin at your delivery address.');
        ensureMap(); return;
      }
      ensureMap([latitude, longitude], 17);
      placePin(latitude, longitude, 'GPS', accuracy);
      if (accuracy > 200) setMsg('warn', `Location accuracy is low (±${Math.round(accuracy)} m). Please drag the pin to your exact building.`);
      reverseGeocode(latitude, longitude);
    }, (err) => {
      btn.disabled = false; btn.classList.remove('loading');
      const msg = { 1: 'Location permission was denied. You can allow it in your browser settings, drop a pin on the map, or type your address.', 2: 'Your location could not be determined. Drop a pin on the map or type your address.', 3: 'Locating took too long. Try again, or drop a pin on the map.' }[err.code] || 'Location unavailable.';
      setMsg('warn', msg);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  }

  function wire() {
    const f = document.getElementById('f');
    document.getElementById('gps-btn').addEventListener('click', (e) => useGps(e.currentTarget));
    document.getElementById('pin-btn').addEventListener('click', () => { ensureMap(); setMsg('info', 'Tap the map to drop a pin at your delivery location, then drag to fine-tune.'); });
    document.getElementById('clear-btn').addEventListener('click', () => {
      loc.lat = loc.lng = loc.accuracy = null; loc.source = 'MANUAL'; loc.confirmed = false;
      if (marker) { marker.remove(); marker = null; } if (accCircle) { accCircle.remove(); accCircle = null; }
      document.getElementById('map-wrap').classList.add('hidden'); document.getElementById('loc-msg').className = 'hidden'; setBadge();
    });
    document.getElementById('regeo-btn').addEventListener('click', (e) => { e.currentTarget.classList.add('hidden'); reverseGeocode(loc.lat, loc.lng); });
    document.getElementById('confirm-pin').addEventListener('change', (e) => {
      loc.confirmed = e.target.checked;
      const fe = document.querySelector('[name=location]').closest('.field'); fe.classList.remove('invalid'); fe.querySelector('.err').textContent = '';
    });
    f.querySelectorAll('input[name=paymentMethod]').forEach((r) => r.addEventListener('change', () => document.getElementById('ack-wrap').classList.toggle('hidden', f.paymentMethod.value !== 'PREPAID_DEMO')));
    f.addEventListener('input', (e) => { if (e.target.style) e.target.style.background = ''; });

    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      const err = document.getElementById('err'); err.classList.add('hidden');
      f.querySelectorAll('.field').forEach((x) => { x.classList.remove('invalid'); const er = x.querySelector('.err'); if (er) er.textContent = ''; });
      const d = Object.fromEntries(new FormData(f));
      const body = {
        name: d.name, phone: d.phone, email: d.email, line: d.line, landmark: d.landmark, city: d.city, state: d.state, pincode: d.pincode,
        instructions: d.instructions, paymentMethod: d.paymentMethod, demoPaymentAcknowledged: !!d.demoPaymentAcknowledged, idempotencyKey: idem,
      };
      if (loc.lat != null) Object.assign(body, { lat: Number(loc.lat.toFixed(7)), lng: Number(loc.lng.toFixed(7)), accuracy: loc.accuracy, locationSource: loc.source, locationConfirmed: loc.confirmed });
      if (loc.lat != null && !loc.confirmed) {
        const fe = document.querySelector('[name=location]').closest('.field'); fe.classList.add('invalid'); fe.querySelector('.err').textContent = 'Please confirm the pin, or remove it to use the typed address only.';
        document.getElementById('confirm-pin').focus(); return;
      }
      try {
        const r = await ST.busy(btn, () => ST.post('/api/checkout', body));
        if (r.trackingToken) { try { sessionStorage.setItem(`st_track_${r.orderNumber}`, r.trackingToken); } catch (_) { /* ignore */ } }
        location.href = `/order.html?o=${encodeURIComponent(r.orderNumber)}&placed=1`;
      } catch (ex) {
        ST.showFieldErrors(f, ex);
        err.textContent = ST.errorText(ex); err.classList.remove('hidden');
        const firstBad = f.querySelector('.field.invalid input, .field.invalid select'); if (firstBad) firstBad.focus();
      }
    });
  }

  init().catch((e) => { main.innerHTML = `<div class="alert alert-bad">${esc(ST.errorText(e))}</div>`; });
})();
