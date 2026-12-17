'use strict';
/**
 * End-to-end workflow test: runs the real server against a real MySQL/MariaDB test database.
 * Run: npm test   (requires DB_* env pointing at a server where the user can create the test DB)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, Client } = require('./helpers');

let server; let base; let db; let monitor; let integrations; let ioClient;
const S = {}; // shared state across steps

const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const uid = () => Math.random().toString(36).slice(2, 8);

before(async () => {
  await resetDb();
  server = await require('../server').start();
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  base = `http://127.0.0.1:${server.address().port}`;
  db = require('../src/db');
  monitor = require('../src/jobs/monitor');
  integrations = require('../src/services/integrations');
  ioClient = require('socket.io-client').io;
});

after(async () => {
  if (S.socket) S.socket.close();
  await new Promise((r) => server.close(r));
  require('../src/realtime').getIo().close();
  await db.pool.end();
});

const admin = () => { const c = new Client(base); return c.login('admin@shiptrack.demo', 'Admin@Test2026', 'ADMIN').then(() => c); };

test('01 health endpoint reports DB and migrations', async () => {
  const r = await new Client(base).get('/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.db, 'up');
  assert.equal(r.body.migrations.n, 3);
});

test('02 seed is idempotent (10 products, no duplicates on re-run)', async () => {
  await require('../db/seed').seed({ log: () => {} });
  const p = await db.one('SELECT COUNT(*) AS n FROM products');
  const u = await db.one("SELECT COUNT(*) AS n FROM users WHERE email = 'admin@shiptrack.demo'");
  assert.equal(p.n, 10); assert.equal(u.n, 1);
});

test('03 product display, search, filters and images', async () => {
  const c = new Client(base);
  const all = await c.get('/api/products');
  assert.equal(all.body.products.length, 10);
  const names = all.body.products.map((p) => p.name);
  for (const n of ['Wireless Bluetooth Headphones', 'Smart Watch', 'Laptop Backpack', 'Stainless Steel Water Bottle', 'Wireless Mouse', 'USB-C Fast Charger', 'Desk Lamp', 'Fitness Resistance Bands', 'Portable Bluetooth Speaker', 'Travel Organizer Kit']) assert.ok(names.includes(n), n);
  const hp = all.body.products.find((p) => p.slug === 'wireless-bluetooth-headphones');
  assert.equal(hp.pricePaise, 149900);
  for (const p of all.body.products) {
    const img = await c.get(p.image, { raw: true });
    assert.equal(img.status, 200, `image ${p.image}`);
    assert.match(img.headers.get('content-type'), /svg/);
  }
  const s = await c.get('/api/products?q=wireless');
  assert.ok(s.body.products.length >= 2);
  const f = await c.get('/api/products?category=audio&sort=price_asc');
  assert.deepEqual(f.body.products.map((p) => p.slug), ['portable-bluetooth-speaker', 'wireless-bluetooth-headphones']);
  const d = await c.get('/api/products/desk-lamp');
  assert.equal(d.body.product.name, 'Desk Lamp');
  S.products = Object.fromEntries(all.body.products.map((p) => [p.slug, p]));
});

test('04 customer registration, login, me, validation and CSRF', async () => {
  const c = new Client(base);
  const bad = await c.post('/api/auth/register', { name: 'X', email: 'nope', phone: '123', password: 'short' });
  assert.equal(bad.status, 400); assert.ok(bad.body.error.details.email);
  S.email = `asha.${uid()}@example.com`;
  const r = await c.post('/api/auth/register', { name: 'Asha Verma', email: S.email, phone: '9812345678', password: 'Secure123' });
  assert.equal(r.status, 201);
  const dup = await new Client(base).post('/api/auth/register', { name: 'Asha Verma', email: S.email, phone: '9812345678', password: 'Secure123' });
  assert.equal(dup.status, 409);
  const c2 = new Client(base);
  await c2.login(S.email, 'Secure123', 'CUSTOMER');
  const me = await c2.get('/api/auth/me');
  assert.equal(me.body.user.role, 'CUSTOMER');
  // CSRF: a state-changing call without the header is rejected
  const saved = c2.csrf; c2.csrf = null;
  const noCsrf = await c2.put(`/api/cart/items/${S.products['desk-lamp'].id}`, { quantity: 1 });
  assert.equal(noCsrf.status, 403); c2.csrf = saved;
  S.cust = c2;
});

test('05 role permissions: anonymous 401, customer blocked from admin & agent APIs', async () => {
  assert.equal((await new Client(base).get('/api/admin/dashboard')).status, 401);
  assert.equal((await S.cust.get('/api/admin/dashboard')).status, 403);
  assert.equal((await S.cust.get('/api/agent/assignments')).status, 403);
  const agentAtAdmin = await new Client(base).post('/api/auth/login', { email: 'ravi.agent@shiptrack.demo', password: 'Agent@Test2026', portal: 'ADMIN' });
  assert.equal(agentAtAdmin.status, 403);
});

test('06 cart and quantity management', async () => {
  const c = S.cust; const p = S.products;
  await c.put(`/api/cart/items/${p['wireless-bluetooth-headphones'].id}`, { quantity: 1 });
  await c.put(`/api/cart/items/${p['stainless-steel-water-bottle'].id}`, { quantity: 3 });
  await c.put(`/api/cart/items/${p['wireless-mouse'].id}`, { quantity: 1 });
  await c.put(`/api/cart/items/${p['desk-lamp'].id}`, { quantity: 1 });
  let cart = await c.put(`/api/cart/items/${p['stainless-steel-water-bottle'].id}`, { quantity: 2 });
  assert.equal(cart.body.items.length, 4);
  assert.equal(cart.body.subtotalPaise, 149900 + 2 * 39900 + 59900 + 69900);
  assert.equal(cart.body.shippingPaise, 0); // above free-shipping threshold
  const over = await c.put(`/api/cart/items/${p['desk-lamp'].id}`, { quantity: 11 });
  assert.equal(over.status, 400);
  cart = await c.get('/api/cart');
  assert.equal(cart.body.count, 5);
  S.reservedBefore = await db.one('SELECT reserved, on_hand FROM inventory_balances WHERE product_id = ?', [p['stainless-steel-water-bottle'].id]);
});

test('07 checkout with GPS location: order stored, shipment + tracking IDs created, idempotent replay', async () => {
  const body = {
    name: 'Asha Verma', phone: '9812345678', email: S.email, line: '14, 2nd Main, Indiranagar', landmark: 'Near metro', city: 'Bengaluru', state: 'Karnataka', pincode: '560038',
    instructions: 'Call before arriving', lat: 12.9784, lng: 77.6408, accuracy: 18, locationSource: 'GPS', locationConfirmed: true, paymentMethod: 'COD', idempotencyKey: `idem-${uid()}${uid()}`,
  };
  const unconfirmed = await S.cust.post('/api/checkout', { ...body, locationConfirmed: false });
  assert.equal(unconfirmed.status, 400);
  const r = await S.cust.post('/api/checkout', body);
  assert.equal(r.status, 201, r.text);
  assert.match(r.body.orderNumber, /^ORD-\d{4}-\d{5}$/);
  S.order1 = r.body.orderNumber; S.token1 = r.body.trackingToken;
  const again = await S.cust.post('/api/checkout', body);
  assert.equal(again.status, 200); assert.equal(again.body.idempotent, true); assert.equal(again.body.orderNumber, S.order1);
  const o = await db.one('SELECT * FROM orders WHERE order_number = ?', [S.order1]);
  assert.equal(Number(o.delivery_lat), 12.9784); assert.equal(o.location_source, 'GPS'); assert.ok(o.location_confirmed_at);
  assert.equal((await db.query('SELECT * FROM order_items WHERE order_id = ?', [o.id])).length, 4);
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM orders WHERE customer_user_id = ?', [o.customer_user_id])).n, 1);
  const sh = await db.query('SELECT * FROM shipments WHERE order_id = ?', [o.id]);
  assert.equal(sh.length, 1); assert.match(sh[0].shipment_number, /^SH-\d{4}-\d{5}$/);
  assert.equal(sh[0].status, 'ORDER_CONFIRMED'); assert.equal(Number(sh[0].dest_lat), 12.9784);
  assert.equal(sh[0].cod_amount_paise, o.total_paise);
  const pkg = await db.one('SELECT package_number FROM shipment_packages WHERE shipment_id = ?', [sh[0].id]);
  assert.match(pkg.package_number, /^PKG-\d{4}-\d{5}$/);
  const res = await db.one('SELECT reserved FROM inventory_balances WHERE product_id = ?', [S.products['stainless-steel-water-bottle'].id]);
  assert.equal(res.reserved, S.reservedBefore.reserved + 2);
  assert.equal((await S.cust.get('/api/cart')).body.items.length, 0);
  const detail = await S.cust.get(`/api/orders/${S.order1}`);
  assert.equal(detail.body.order.shipments[0].label, 'Order Confirmed');
  assert.match(detail.body.order.shipments[0].deliveryCode, /^\d{4}$/);
  assert.ok(detail.body.order.shipments[0].eta.at); assert.equal(detail.body.order.shipments[0].eta.estimated, true);
  S.sh1 = sh[0].shipment_number; S.code1 = detail.body.order.shipments[0].deliveryCode;
  S.items1 = detail.body.order.items;
});

test('08 admin sees order (WISMO search by phone / tracking ID) and dashboard is DB-driven', async () => {
  S.admin = await admin();
  const byPhone = await S.admin.get('/api/admin/orders?q=9812345678');
  assert.ok(byPhone.body.orders.some((o) => o.order_number === S.order1));
  const byTracking = await S.admin.get(`/api/admin/orders?q=${S.sh1}`);
  assert.equal(byTracking.body.orders[0].order_number, S.order1);
  const dash = await S.admin.get('/api/admin/dashboard');
  assert.equal(dash.body.kpis.total_orders, (await db.one('SELECT COUNT(*) AS n FROM orders')).n);
});

test('09 split shipment: one order, two tracked packages, per-shipment items', async () => {
  const sh = await S.admin.get(`/api/admin/shipments/${S.sh1}`);
  const items = sh.body.shipment.packages[0].items;
  const lamp = items.find((i) => i.name === 'Desk Lamp'); const mouse = items.find((i) => i.name === 'Wireless Mouse');
  const r = await S.admin.post(`/api/admin/shipments/${S.sh1}/split`, { allocations: [{ orderItemId: lamp.orderItemId, quantity: 1 }, { orderItemId: mouse.orderItemId, quantity: 1 }] });
  assert.equal(r.status, 201, r.text);
  S.sh2 = r.body.shipmentNumber;
  const detail = await S.cust.get(`/api/orders/${S.order1}`);
  assert.equal(detail.body.order.split, true);
  assert.equal(detail.body.order.shipments.length, 2);
  const s2 = detail.body.order.shipments.find((s) => s.shipmentNumber === S.sh2);
  assert.deepEqual(s2.packages[0].items.map((i) => i.name).sort(), ['Desk Lamp', 'Wireless Mouse']);
  const all = await db.query('SELECT cod_amount_paise FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.order_number = ?', [S.order1]);
  const o = await db.one('SELECT total_paise FROM orders WHERE order_number = ?', [S.order1]);
  assert.equal(all.reduce((s, x) => s + x.cod_amount_paise, 0), o.total_paise, 'COD split across shipments sums to order total');
});

test('10 address change before dispatch is applied immediately', async () => {
  const r = await S.cust.post(`/api/orders/${S.order1}/requests`, { type: 'ADDRESS_CHANGE', shipmentNumber: S.sh1,
    payload: { line: '221, 12th Cross, Indiranagar', city: 'Bengaluru', state: 'Karnataka', pincode: '560038', lat: 12.9719, lng: 77.6412, locationSource: 'MAP_PIN' } });
  assert.equal(r.status, 201); assert.equal(r.body.status, 'COMPLETED');
  const s = await db.one('SELECT dest_address_line FROM shipments WHERE shipment_number = ?', [S.sh1]);
  assert.match(s.dest_address_line, /221, 12th Cross/);
});

test('11 invalid transitions are rejected by the backend state machine', async () => {
  const bad = await S.admin.post(`/api/admin/shipments/${S.sh1}/status`, { status: 'OUT_FOR_DELIVERY' });
  assert.equal(bad.status, 409);
  const del = await S.admin.post(`/api/admin/shipments/${S.sh1}/status`, { status: 'DELIVERED' });
  assert.equal(del.status, 400);
  const noReason = await S.admin.post(`/api/admin/shipments/${S.sh1}/status`, { status: 'DELAYED' });
  assert.equal(noReason.status, 400);
  for (const st of ['PROCESSING', 'PACKED', 'READY_FOR_DISPATCH']) {
    const r = await S.admin.post(`/api/admin/shipments/${S.sh1}/status`, { status: st });
    assert.equal(r.status, 200, `${st}: ${r.text}`);
  }
  const ev = await db.query('SELECT to_status FROM shipment_events e JOIN shipments s ON s.id = e.shipment_id WHERE s.shipment_number = ? AND e.event_type = ? ORDER BY e.id', [S.sh1, 'STATUS']);
  assert.deepEqual(ev.map((e) => e.to_status), ['ORDER_PLACED', 'ORDER_CONFIRMED', 'PROCESSING', 'PACKED', 'READY_FOR_DISPATCH']);
});

test('12 address change after dispatch restriction point needs review and is NOT applied', async () => {
  const r = await S.cust.post(`/api/orders/${S.order1}/requests`, { type: 'ADDRESS_CHANGE', shipmentNumber: S.sh1,
    payload: { line: '99, MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' } });
  assert.equal(r.body.status, 'REQUESTED');
  const s = await db.one('SELECT dest_address_line FROM shipments WHERE shipment_number = ?', [S.sh1]);
  assert.doesNotMatch(s.dest_address_line, /MG Road/);
  const noNote = await S.admin.post(`/api/admin/requests/${r.body.requestNumber}/decision`, { decision: 'REJECT' });
  assert.equal(noNote.status, 400);
  const rej = await S.admin.post(`/api/admin/requests/${r.body.requestNumber}/decision`, { decision: 'REJECT', note: 'Package already at dispatch bay' });
  assert.equal(rej.body.status, 'REJECTED');
});

test('13 assignment: offer, conflict prevention, agent acceptance', async () => {
  const r = await S.admin.post(`/api/admin/shipments/${S.sh1}/assign`, { agentCode: 'AG-101' });
  assert.equal(r.status, 201, r.text);
  const dup = await S.admin.post(`/api/admin/shipments/${S.sh1}/assign`, { agentCode: 'AG-102' });
  assert.equal(dup.status, 409);
  S.agent = new Client(base); await S.agent.login('ravi.agent@shiptrack.demo', 'Agent@Test2026', 'AGENT');
  S.agent2 = new Client(base); await S.agent2.login('meena.agent@shiptrack.demo', 'Agent@Test2026', 'AGENT');
  const a = await S.agent.get('/api/agent/assignments');
  const offer = a.body.offered.find((o) => o.shipmentNumber === S.sh1);
  assert.ok(offer);
  assert.equal((await S.agent2.post(`/api/agent/assignments/${offer.assignmentId}/accept`)).status, 404, 'other agent cannot accept');
  const acc = await S.agent.post(`/api/agent/assignments/${offer.assignmentId}/accept`);
  assert.equal(acc.status, 200, acc.text);
  assert.equal((await db.one('SELECT status FROM shipments WHERE shipment_number = ?', [S.sh1])).status, 'DRIVER_ASSIGNED');
  assert.equal((await S.agent2.get(`/api/agent/shipments/${S.sh1}`)).status, 403, 'agents only see their own assignments');
});

test('14 cancellation restrictions: review when agent assigned', async () => {
  const r = await S.cust.post(`/api/orders/${S.order1}/requests`, { type: 'CANCELLATION', shipmentNumber: S.sh1, payload: { reason: 'Changed my mind' } });
  assert.equal(r.body.status, 'REQUESTED');
  await S.admin.post(`/api/admin/requests/${r.body.requestNumber}/decision`, { decision: 'REJECT', note: 'Agent already on the way' });
});

test('15 real-time: customer socket receives status and location updates', async () => {
  S.socket = ioClient(base, { transports: ['websocket'], extraHeaders: { cookie: S.cust.cookieHeader() } });
  S.events = [];
  S.socket.on('shipment:update', (p) => S.events.push(['shipment', p]));
  S.socket.on('agent:location', (p) => S.events.push(['location', p]));
  S.socket.on('notification', (p) => S.events.push(['notification', p]));
  await new Promise((res, rej) => { S.socket.on('connect', res); S.socket.on('connect_error', rej); });
  const ack = await new Promise((res) => S.socket.emit('subscribe:order', S.order1, res));
  assert.equal(ack.ok, true);
  const other = ioClient(base, { transports: ['websocket'] });
  await new Promise((res) => other.on('connect', res));
  const denied = await new Promise((res) => other.emit('subscribe:order', S.order1, res));
  assert.equal(denied.ok, false, 'anonymous socket cannot subscribe to an order');
  other.close();
});

test('16 pickup confirmation fulfils stock; cancellation after dispatch is rejected', async () => {
  const before = await db.one('SELECT on_hand, reserved FROM inventory_balances WHERE product_id = ?', [S.products['stainless-steel-water-bottle'].id]);
  const r = await S.agent.post(`/api/agent/shipments/${S.sh1}/pickup`, { lat: 13.0285, lng: 77.5197 });
  assert.equal(r.status, 200, r.text);
  const afterInv = await db.one('SELECT on_hand, reserved FROM inventory_balances WHERE product_id = ?', [S.products['stainless-steel-water-bottle'].id]);
  assert.equal(afterInv.on_hand, before.on_hand - 2); assert.equal(afterInv.reserved, before.reserved - 2);
  const c = await S.cust.post(`/api/orders/${S.order1}/requests`, { type: 'CANCELLATION', shipmentNumber: S.sh1, payload: { reason: 'Too late?' } });
  assert.equal(c.body.status, 'REJECTED');
  await new Promise((res) => setTimeout(res, 200));
  assert.ok(S.events.some(([k, p]) => k === 'shipment' && p.status === 'PICKED_UP'), 'socket got PICKED_UP');
});

test('17 live GPS: location stored, ETA recalculated from GPS, pushed in real time', async () => {
  const before = await db.one('SELECT eta_basis FROM shipments WHERE shipment_number = ?', [S.sh1]);
  const r = await S.agent.post('/api/agent/location', { lat: 12.99, lng: 77.60, accuracy: 12, source: 'SIMULATED' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.etas[S.sh1].basis, 'LIVE_GPS_DISTANCE');
  assert.notEqual(before.eta_basis, 'LIVE_GPS_DISTANCE');
  const loc = await db.one('SELECT * FROM driver_locations ORDER BY id DESC LIMIT 1');
  assert.equal(loc.source, 'SIMULATED'); assert.equal(Number(loc.lat), 12.99);
  await new Promise((res) => setTimeout(res, 200));
  const ev = S.events.find(([k]) => k === 'location');
  assert.ok(ev, 'socket got location'); assert.equal(ev[1].source, 'SIMULATED');
  const throttled = await S.agent.post('/api/agent/location', { lat: 12.98, lng: 77.61, source: 'DEVICE' });
  assert.equal(throttled.status, 202);
  const map = await S.admin.get('/api/admin/live-map');
  assert.ok(map.body.agents.some((a) => a.agent_code === 'AG-101' && a.last_location_source === 'SIMULATED'));
  const cust = await S.cust.get(`/api/orders/${S.order1}`);
  const s1 = cust.body.order.shipments.find((s) => s.shipmentNumber === S.sh1);
  assert.equal(s1.agent.location.source, 'SIMULATED');
  assert.equal(s1.eta.basis, 'LIVE_GPS_DISTANCE');
});

test('18 failed delivery → NDR → customer response → ops re-attempt', async () => {
  assert.equal((await S.agent.post(`/api/agent/shipments/${S.sh1}/status`, { status: 'IN_TRANSIT' })).status, 200);
  assert.equal((await S.agent.post(`/api/agent/shipments/${S.sh1}/status`, { status: 'OUT_FOR_DELIVERY' })).status, 200);
  const f = await S.agent.post(`/api/agent/shipments/${S.sh1}/attempt-failed`, { reasonCode: 'RECIPIENT_UNAVAILABLE', note: 'Door locked', lat: 12.972, lng: 77.641 });
  assert.equal(f.status, 200, f.text); assert.equal(f.body.status, 'DELIVERY_ATTEMPTED');
  const retry = await S.agent.post(`/api/agent/shipments/${S.sh1}/status`, { status: 'OUT_FOR_DELIVERY' });
  assert.equal(retry.status, 409, 'agent cannot retry without an ops decision');
  const det = await S.cust.get(`/api/orders/${S.order1}`);
  const s1 = det.body.order.shipments.find((s) => s.shipmentNumber === S.sh1);
  assert.equal(s1.actions.ndrRespond, true); assert.equal(s1.attempts[0].reason_code, 'RECIPIENT_UNAVAILABLE');
  const exc = await S.admin.get('/api/admin/exceptions');
  assert.ok(exc.body.alerts.some((a) => a.shipment_number === S.sh1 && a.alert_type === 'FAILED_ATTEMPT'));
  const resp = await S.cust.post(`/api/orders/${S.order1}/ndr-response`, { shipmentNumber: S.sh1, response: 'REATTEMPT', note: 'Home after 6 pm' });
  assert.equal(resp.status, 200);
  const act = await S.admin.post(`/api/admin/shipments/${S.sh1}/ndr-action`, { action: 'REATTEMPT' });
  assert.equal(act.status, 200, act.text); assert.equal(act.body.status, 'OUT_FOR_DELIVERY');
  const n = await db.query("SELECT type FROM notifications WHERE type = 'SHIPMENT_DELIVERY_ATTEMPTED'");
  assert.ok(n.length >= 1, 'customer notified of failed attempt');
});

test('19 proof of delivery: code + COD amount enforced, evidence stored, tracking stops', async () => {
  const sh = await db.one('SELECT cod_amount_paise FROM shipments WHERE shipment_number = ?', [S.sh1]);
  const mk = (over) => {
    const fd = new FormData();
    const f = { recipientName: 'Asha Verma', recipientRelation: 'SELF', deliveryCode: S.code1, codCollectedPaise: String(sh.cod_amount_paise), agentConfirmed: 'true', lat: '12.9719', lng: '77.6412', locationSource: 'SIMULATED', signature: PNG_1x1, ...over };
    for (const [k, v] of Object.entries(f)) if (v !== undefined) fd.append(k, v);
    fd.append('photo', new Blob([JPEG_HEAD], { type: 'image/jpeg' }), 'door.jpg');
    return fd;
  };
  const wrongCode = await S.agent.req('POST', `/api/agent/shipments/${S.sh1}/deliver`, undefined, { form: mk({ deliveryCode: S.code1 === '1111' ? '2222' : '1111' }) });
  assert.equal(wrongCode.status, 400);
  const wrongCod = await S.agent.req('POST', `/api/agent/shipments/${S.sh1}/deliver`, undefined, { form: mk({ codCollectedPaise: '100' }) });
  assert.equal(wrongCod.status, 400);
  const badPhoto = new FormData(); badPhoto.append('recipientName', 'A'); badPhoto.append('photo', new Blob(['<?php evil'], { type: 'image/jpeg' }), 'x.jpg');
  for (const [k, v] of Object.entries({ recipientName: 'Asha', deliveryCode: S.code1, agentConfirmed: 'true', codCollectedPaise: String(sh.cod_amount_paise) })) badPhoto.set(k, v);
  assert.equal((await S.agent.req('POST', `/api/agent/shipments/${S.sh1}/deliver`, undefined, { form: badPhoto })).status, 400, 'non-image upload rejected');
  const ok = await S.agent.req('POST', `/api/agent/shipments/${S.sh1}/deliver`, undefined, { form: mk({}) });
  assert.equal(ok.status, 200, ok.text);
  const pod = await db.one('SELECT p.* FROM proof_of_delivery p JOIN shipments s ON s.id = p.shipment_id WHERE s.shipment_number = ?', [S.sh1]);
  assert.equal(pod.delivery_code_verified, 1); assert.ok(pod.photo_file); assert.ok(pod.signature_file); assert.equal(pod.location_source, 'SIMULATED');
  const s = await db.one('SELECT status, cod_status FROM shipments WHERE shipment_number = ?', [S.sh1]);
  assert.equal(s.status, 'DELIVERED'); assert.equal(s.cod_status, 'COLLECTED');
  const photo = await S.cust.get(`/api/pod/${S.sh1}/photo`, { raw: true });
  assert.equal(photo.status, 200);
  assert.equal((await S.agent2.get(`/api/pod/${S.sh1}/photo`, { raw: true })).status, 404, 'other agent cannot view POD');
  const loc = await S.agent.post('/api/agent/location', { lat: 12.97, lng: 77.64, source: 'DEVICE' });
  assert.ok([409, 202].includes(loc.status));
  await new Promise((r) => setTimeout(r, 2600));
  const loc2 = await S.agent.post('/api/agent/location', { lat: 12.97, lng: 77.64, source: 'DEVICE' });
  assert.equal(loc2.status, 409, 'location sharing stops after the last delivery');
});

test('20 split order is NOT marked delivered while a package is outstanding', async () => {
  const o = await db.one('SELECT status, payment_status FROM orders WHERE order_number = ?', [S.order1]);
  assert.equal(o.status, 'PARTIALLY_DELIVERED'); assert.equal(o.payment_status, 'COD_PARTIALLY_COLLECTED');
});

test('21 courier adapter: handover, simulated + signed webhooks, mapping, duplicates, bad signature, replay, out-of-order', async () => {
  for (const st of ['PROCESSING', 'PACKED', 'READY_FOR_DISPATCH']) assert.equal((await S.admin.post(`/api/admin/shipments/${S.sh2}/status`, { status: st })).status, 200);
  const h = await S.admin.post(`/api/admin/shipments/${S.sh2}/handover`, { courierCode: 'MOCK_SWIFT' });
  assert.equal(h.status, 200, h.text);
  const awb = h.body.trackingNumber;
  const sim = await S.admin.post('/api/admin/integrations/simulate', { shipmentNumber: S.sh2, carrierStatus: 'Picked Up' });
  assert.equal(sim.body.result.status, 'PICKED_UP');
  const send = async (payload, { secret = 'test-courier-secret', code = 'MOCK_SWIFT' } = {}) => {
    const raw = JSON.stringify(payload); const ts = String(Math.floor(Date.now() / 1000));
    return new Client(base).req('POST', `/api/integrations/webhooks/couriers/${code}`, raw, { headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': `sha256=${integrations.sign(secret, ts, raw)}` } });
  };
  const ev = { event_id: `ev-${uid()}`, awb, status: 'Dispatched', timestamp: new Date().toISOString(), location: 'Hosur Road hub' };
  const r1 = await send(ev);
  assert.equal(r1.status, 200); assert.equal(r1.body.status, 'IN_TRANSIT', 'Dispatched → In Transit mapping');
  const dup = await send(ev);
  assert.equal(dup.body.duplicate, true);
  assert.equal((await db.one("SELECT COUNT(*) AS n FROM courier_tracking_events WHERE carrier_status = 'Dispatched'")).n, 1, 'duplicate event not re-applied');
  const forged = await send({ ...ev, event_id: `ev-${uid()}` }, { secret: 'wrong' });
  assert.equal(forged.status, 401);
  const unmapped = await send({ event_id: `ev-${uid()}`, awb, status: 'Weighed At Hub' });
  assert.equal(unmapped.status, 202); assert.equal(unmapped.body.processed, false);
  const failed = await db.one("SELECT id FROM integration_events WHERE status = 'FAILED' ORDER BY id DESC LIMIT 1");
  const rep = await S.admin.post(`/api/admin/integrations/events/${failed.id}/replay`);
  assert.equal(rep.status, 200); assert.equal(rep.body.processed, false, 'replay re-runs processing honestly');
  const stale = await send({ event_id: `ev-${uid()}`, awb, status: 'Picked Up' });
  assert.equal(stale.body.outcome, 'STALE_IGNORED');
  assert.equal((await send({ event_id: `ev-${uid()}`, awb, status: 'Out for Delivery' })).body.status, 'OUT_FOR_DELIVERY');
  assert.equal((await send({ event_id: `ev-${uid()}`, awb, status: 'Delivered' })).body.status, 'DELIVERED');
  const o = await db.one('SELECT status, payment_status FROM orders WHERE order_number = ?', [S.order1]);
  assert.equal(o.status, 'DELIVERED');
  assert.equal(o.payment_status, 'COD_PARTIALLY_COLLECTED', 'courier COD stays pending until remittance is recorded');
  assert.equal((await S.admin.post(`/api/admin/shipments/${S.sh2}/cod-confirm`, { reference: 'SWX-REM-001' })).status, 200);
  assert.equal((await db.one('SELECT payment_status FROM orders WHERE order_number = ?', [S.order1])).payment_status, 'COD_COLLECTED');
  const health = await S.admin.get('/api/admin/integrations');
  const swift = health.body.couriers.find((c) => c.code === 'MOCK_SWIFT');
  assert.equal(swift.modeLabel, 'Simulated (no real courier connection)');
  // Different vocabulary for the second partner
  const bharat = require('../src/integrations/adapters').get('MOCK_BHARAT');
  assert.equal(bharat.normalize({ id: 'x', tracking_no: 'B1', scan_code: 'UDL' }).internalStatus, 'DELIVERY_ATTEMPTED');
  assert.equal(bharat.normalize({ id: 'x', tracking_no: 'B1', scan_code: 'ZZZ' }).internalStatus, null);
});

test('22 secure tracking token: masked public view, phone verification, revoke after failures', async () => {
  const pub = new Client(base);
  assert.equal((await pub.get('/api/track/not-a-real-token')).status, 404);
  const r = await pub.get(`/api/track/${S.token1}`);
  assert.equal(r.status, 200);
  const txt = JSON.stringify(r.body);
  assert.ok(!txt.includes('9812345678'), 'phone masked'); assert.ok(!txt.includes('12th Cross'), 'street hidden');
  assert.ok(!txt.includes(S.email), 'email hidden'); assert.ok(!/"deliveryCode"/.test(txt), 'no delivery code publicly');
  assert.equal(r.body.order.customer.phone, '******5678');
  assert.equal((await pub.post(`/api/track/${S.token1}/verify`, { phoneLast4: '0000' })).status, 401);
  const v = await pub.post(`/api/track/${S.token1}/verify`, { phoneLast4: '5678' });
  assert.equal(v.status, 200);
  const full = await pub.get(`/api/track/${S.token1}`, { headers: { 'x-track-proof': v.body.proof } });
  assert.equal(full.body.verified, true); assert.match(full.body.order.address.line, /12th Cross/);
  const link = await S.cust.post(`/api/orders/${S.order1}/tracking-link`);
  for (let i = 0; i < 5; i++) await pub.post(`/api/track/${link.body.token}/verify`, { phoneLast4: '1234' });
  assert.equal((await pub.get(`/api/track/${link.body.token}`)).status, 410, 'link revoked after 5 failed verifications');
  const tok = await db.one('SELECT token_hash FROM tracking_tokens LIMIT 1');
  assert.equal(tok.token_hash.length, 64, 'only token hashes stored');
});

test('23 returns: request → approve → reverse pickup → warehouse → inspection → refund (admin-recorded, not provider-confirmed)', async () => {
  const hp = S.items1.find((i) => i.name === 'Wireless Bluetooth Headphones');
  const tooMany = await S.cust.post(`/api/orders/${S.order1}/returns`, { shipmentNumber: S.sh1, items: [{ orderItemId: hp.orderItemId, quantity: 5 }], reasonCode: 'DAMAGED' });
  assert.equal(tooMany.status, 400);
  const r = await S.cust.post(`/api/orders/${S.order1}/returns`, { shipmentNumber: S.sh1, items: [{ orderItemId: hp.orderItemId, quantity: 1 }], reasonCode: 'DAMAGED', note: 'Left cup crackles' });
  assert.equal(r.status, 201, r.text);
  const rn = r.body.returnNumber;
  const onHand = (await db.one('SELECT on_hand FROM inventory_balances WHERE product_id = ?', [S.products['wireless-bluetooth-headphones'].id])).on_hand;
  const steps = [
    { to: 'RETURN_APPROVED' }, { to: 'REVERSE_PICKUP_ASSIGNED', agentCode: 'AG-102', pickupDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10) },
    { to: 'PICKED_UP' }, { to: 'IN_TRANSIT' }, { to: 'RECEIVED_AT_WAREHOUSE' }, { to: 'INSPECTION' }, { to: 'REFUND_APPROVED', note: 'Defect confirmed' },
  ];
  for (const s of steps) { const x = await S.admin.post(`/api/admin/returns/${rn}/advance`, s); assert.equal(x.status, 200, `${s.to}: ${x.text}`); }
  const skip = await S.admin.post(`/api/admin/returns/${rn}/advance`, { to: 'REFUND_PROCESSED' });
  assert.equal(skip.status, 400, 'refund needs explicit confirmation + reference');
  const done = await S.admin.post(`/api/admin/returns/${rn}/advance`, { to: 'REFUND_PROCESSED', reference: 'NEFT-DEMO-1', confirmProcessedOutside: true });
  assert.equal(done.status, 200);
  const rf = await db.one('SELECT rf.* FROM refund_records rf JOIN returns r ON r.id = rf.return_id WHERE r.return_number = ?', [rn]);
  assert.equal(rf.status, 'MARKED_PROCESSED'); assert.equal(rf.provider_confirmed, 0); assert.equal(rf.amount_paise, 149900); assert.equal(rf.method, 'BANK_TRANSFER_OFFLINE');
  const after = (await db.one('SELECT on_hand FROM inventory_balances WHERE product_id = ?', [S.products['wireless-bluetooth-headphones'].id])).on_hand;
  assert.equal(after, onHand + 1, 'restocked after inspection passed');
  const view = await S.cust.get(`/api/orders/${S.order1}`);
  const ret = view.body.order.returns[0];
  assert.equal(ret.reverseShipment.status, 'RECEIVED_AT_WAREHOUSE'); assert.match(ret.reverseShipment.number, /^RSH-/);
  assert.equal(ret.refund.providerConfirmed, false);
  assert.equal(ret.events.length, 9);
});

test('24 delay detection: frozen status + missed promise raise alerts and honest customer messages', async () => {
  const c = S.cust;
  await c.put(`/api/cart/items/${S.products['smart-watch'].id}`, { quantity: 1 });
  const r = await c.post('/api/checkout', { name: 'Asha Verma', phone: '9812345678', email: S.email, line: '14, 2nd Main, Indiranagar', city: 'Bengaluru', state: 'Karnataka', pincode: '560038',
    paymentMethod: 'PREPAID_DEMO', demoPaymentAcknowledged: true, idempotencyKey: `idem-${uid()}${uid()}` });
  assert.equal(r.status, 201, r.text);
  S.order2 = r.body.orderNumber;
  const o = await db.one('SELECT id, payment_status FROM orders WHERE order_number = ?', [S.order2]);
  assert.equal(o.payment_status, 'DEMO_PAID');
  const sh = await db.one('SELECT shipment_number FROM shipments WHERE order_id = ?', [o.id]);
  S.sh3 = sh.shipment_number;
  await db.query('UPDATE shipments SET last_event_at = UTC_TIMESTAMP() - INTERVAL 10 HOUR, promised_by = UTC_TIMESTAMP() - INTERVAL 1 HOUR WHERE shipment_number = ?', [S.sh3]);
  const out = await monitor.runOnce();
  assert.ok(out.inactivity >= 1 && out.promise >= 1);
  const again = await monitor.runOnce();
  assert.equal(again.inactivity, 0, 'alerts are not duplicated');
  const alerts = await db.query('SELECT alert_type FROM delay_alerts a JOIN shipments s ON s.id = a.shipment_id WHERE s.shipment_number = ? AND a.status = ?', [S.sh3, 'OPEN']);
  assert.deepEqual(alerts.map((a) => a.alert_type).sort(), ['INACTIVITY', 'PROMISE_BREACH']);
  const view = await c.get(`/api/orders/${S.order2}`);
  const s = view.body.order.shipments[0];
  assert.equal(s.isDelayed, true); assert.equal(s.freshness.stale, true); assert.equal(s.eta.basis, 'REVISED_AFTER_DELAY');
  assert.equal(s.label, 'Order Confirmed', 'no invented progress');
  const notes = await db.query("SELECT type FROM notifications WHERE order_id = ? AND type LIKE 'DELAY_%'", [o.id]);
  assert.equal(notes.length, 2);
  // Real progress resolves the inactivity alert
  await S.admin.post(`/api/admin/shipments/${S.sh3}/status`, { status: 'DELAYED', reasonCode: 'WEATHER_OPERATIONAL', note: 'Heavy rain' });
  const resumed = await S.admin.post(`/api/admin/shipments/${S.sh3}/status`, { status: 'PROCESSING' });
  assert.equal(resumed.status, 200, resumed.text);
  const open = await db.query("SELECT alert_type FROM delay_alerts a JOIN shipments s ON s.id = a.shipment_id WHERE s.shipment_number = ? AND a.status <> 'RESOLVED'", [S.sh3]);
  assert.ok(!open.some((a) => a.alert_type === 'INACTIVITY'));
});

test('25 rescheduling request: requested → approved → completed, ETA uses chosen date', async () => {
  const d = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const r = await S.cust.post(`/api/orders/${S.order2}/requests`, { type: 'RESCHEDULE', payload: { date: d, slot: 'EVENING' } });
  assert.equal(r.body.status, 'REQUESTED');
  const ok = await S.admin.post(`/api/admin/requests/${r.body.requestNumber}/decision`, { decision: 'APPROVE' });
  assert.equal(ok.body.status, 'COMPLETED');
  const s = await db.one('SELECT scheduled_date, eta_basis FROM shipments WHERE shipment_number = ?', [S.sh3]);
  assert.equal(s.scheduled_date, d); assert.equal(s.eta_basis, 'CUSTOMER_SCHEDULED_DATE');
});

test('26 cancellation before dispatch is immediate and releases reserved stock', async () => {
  const before = await db.one('SELECT reserved FROM inventory_balances WHERE product_id = ?', [S.products['smart-watch'].id]);
  const r = await S.cust.post(`/api/orders/${S.order2}/requests`, { type: 'CANCELLATION', payload: { reason: 'Ordered by mistake' } });
  assert.equal(r.body.status, 'COMPLETED', r.text);
  const after = await db.one('SELECT reserved FROM inventory_balances WHERE product_id = ?', [S.products['smart-watch'].id]);
  assert.equal(after.reserved, before.reserved - 1);
  assert.equal((await db.one('SELECT status FROM orders WHERE order_number = ?', [S.order2])).status, 'CANCELLED');
});

test('27 overselling prevented under concurrent checkouts', async () => {
  const pid = S.products['travel-organizer-kit'].id;
  const bal = await db.one('SELECT on_hand - reserved AS a FROM inventory_balances WHERE product_id = ?', [pid]);
  await S.admin.post(`/api/admin/inventory/${pid}/adjust`, { delta: -(bal.a - 1), note: 'Test: leave 1 unit' });
  const buyers = []; const bn = ['Kiran Test', 'Nisha Test', 'Omar Test'];
  for (let i = 0; i < 3; i++) {
    const c = new Client(base);
    const em = `buyer${i}.${uid()}@example.com`;
    await c.post('/api/auth/register', { name: bn[i], email: em, phone: `98765${String(10000 + i).slice(-5)}`, password: 'Secure123' });
    await c.put(`/api/cart/items/${pid}`, { quantity: 1 });
    buyers.push(c);
  }
  const results = await Promise.all(buyers.map((c, i) => c.post('/api/checkout', { name: bn[i], phone: '9876500999', email: `b${i}@example.com`, line: '1, Test Street, Area', city: 'Bengaluru', state: 'Karnataka', pincode: '560001', paymentMethod: 'COD', idempotencyKey: `idem-${uid()}${uid()}` })));
  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 409, 409], JSON.stringify(results.map((r) => r.body)));
  const after = await db.one('SELECT on_hand - reserved AS a FROM inventory_balances WHERE product_id = ?', [pid]);
  assert.equal(after.a, 0);
  const moves = await db.query("SELECT movement_type FROM inventory_movements WHERE product_id = ? AND movement_type = 'ADJUST' AND COALESCE(reference_type, '') <> 'DEMO'", [pid]);
  assert.equal(moves.length, 1, 'adjustment history recorded');
});

test('28 order ingestion API (external business): API key, idempotency, then RTO workflow after 3 failed attempts', async () => {
  const api = new Client(base);
  const body = { external_reference: `PS-${uid()}`, customer_name: 'Rahul Nair', customer_phone: '9900112233', customer_email: 'rahul@example.com', address_line: '7, Lake View Road, Koramangala', city: 'Bengaluru', state: 'Karnataka', pincode: '560034', lat: 12.9352, lng: 77.6245, payment_method: 'COD', items: [{ sku: 'AUD-SP-001', quantity: 1 }] };
  assert.equal((await api.post('/api/integrations/v1/orders', body, { headers: { 'x-api-key': 'wrong' } })).status, 401);
  const k = { headers: { 'x-api-key': 'stk_test_integration_key_0123456789' } };
  const r = await api.post('/api/integrations/v1/orders', body, k);
  assert.equal(r.status, 201, r.text);
  const again = await api.post('/api/integrations/v1/orders', body, k);
  assert.equal(again.status, 200); assert.equal(again.body.order_number, r.body.order_number);
  const shn = r.body.shipments[0].shipment_number; S.sh4 = shn;
  const st = await api.get(`/api/integrations/v1/shipments/${shn}`, k);
  assert.equal(st.body.status, 'ORDER_CONFIRMED');
  for (const s of ['PROCESSING', 'PACKED', 'READY_FOR_DISPATCH']) await S.admin.post(`/api/admin/shipments/${shn}/status`, { status: s });
  await S.admin.post(`/api/admin/shipments/${shn}/assign`, { agentCode: 'AG-102' });
  const offer = (await S.agent2.get('/api/agent/assignments')).body.offered.find((o) => o.shipmentNumber === shn);
  await S.agent2.post(`/api/agent/assignments/${offer.assignmentId}/accept`);
  await S.agent2.post(`/api/agent/shipments/${shn}/pickup`);
  await S.agent2.post(`/api/agent/shipments/${shn}/status`, { status: 'OUT_FOR_DELIVERY' });
  for (let i = 1; i <= 3; i++) {
    const f = await S.agent2.post(`/api/agent/shipments/${shn}/attempt-failed`, { reasonCode: 'INCORRECT_ADDRESS', note: `try ${i}` });
    assert.equal(f.status, 200, f.text);
    if (i < 3) { assert.equal(f.body.status, 'DELIVERY_ATTEMPTED'); await S.admin.post(`/api/admin/shipments/${shn}/ndr-action`, { action: 'REATTEMPT' }); } else assert.equal(f.body.status, 'FAILED_DELIVERY', 'auto-failed after max attempts');
  }
  const onHand = (await db.one('SELECT on_hand FROM inventory_balances WHERE product_id = ?', [S.products['portable-bluetooth-speaker'].id])).on_hand;
  assert.equal((await S.admin.post(`/api/admin/shipments/${shn}/ndr-action`, { action: 'RTO', note: 'Address unreachable' })).body.status, 'RETURNING_TO_ORIGIN');
  assert.equal((await S.admin.post(`/api/admin/shipments/${shn}/status`, { status: 'RETURNED' })).status, 200);
  const after = (await db.one('SELECT on_hand FROM inventory_balances WHERE product_id = ?', [S.products['portable-bluetooth-speaker'].id])).on_hand;
  assert.equal(after, onHand + 1, 'RTO restocks');
  const s = await db.one('SELECT cod_status FROM shipments WHERE shipment_number = ?', [shn]);
  assert.equal(s.cod_status, 'NOT_COLLECTED', 'COD never marked collected without confirmation');
  const hist = await db.query('SELECT to_status FROM shipment_events e JOIN shipments s ON s.id = e.shipment_id WHERE s.shipment_number = ? AND e.event_type = ? ORDER BY e.id', [shn, 'STATUS']);
  assert.ok(hist.map((h) => h.to_status).join(',').endsWith('FAILED_DELIVERY,RETURNING_TO_ORIGIN,RETURNED'));
});

test('29 support role can read & handle requests but cannot override statuses', async () => {
  const sup = new Client(base); await sup.login('support@shiptrack.demo', 'Support@Test2026', 'ADMIN');
  assert.equal((await sup.get('/api/admin/shipments?status=ACTIVE')).status, 200);
  assert.equal((await sup.post(`/api/admin/shipments/${S.sh3}/status`, { status: 'PROCESSING' })).status, 403);
  const c = await sup.post('/api/admin/complaints', { orderNumber: S.order1, category: 'WISMO', channel: 'PHONE', description: 'Customer called asking where package 2 is' });
  assert.equal(c.status, 201);
  assert.equal((await sup.post(`/api/admin/complaints/${c.body.complaintNumber}/resolve`, { resolution: 'Shared live tracking link' })).status, 200);
});

test('30 customer isolation: another customer cannot read or act on this order', async () => {
  const other = new Client(base);
  await other.post('/api/auth/register', { name: 'Other Person', email: `other.${uid()}@example.com`, phone: '9811111111', password: 'Secure123' });
  assert.equal((await other.get(`/api/orders/${S.order1}`)).status, 404);
  assert.equal((await other.post(`/api/orders/${S.order1}/requests`, { type: 'INSTRUCTIONS', payload: { instructions: 'x y z' } })).status, 404);
  assert.equal((await other.get(`/api/pod/${S.sh1}/photo`, { raw: true })).status, 404);
});

test('31 notifications: in-app delivered; SMS/WhatsApp/email honestly recorded as not sent (demo)', async () => {
  const n = await S.cust.get('/api/notifications');
  assert.ok(n.body.notifications.length >= 5);
  const types = n.body.notifications.map((x) => x.type);
  for (const t of ['ORDER_CONFIRMED', 'SHIPMENT_PICKED_UP', 'SHIPMENT_OUT_FOR_DELIVERY', 'SHIPMENT_DELIVERED']) assert.ok(types.includes(t), t);
  const delivered = n.body.notifications.find((x) => x.type === 'SHIPMENT_DELIVERED');
  const d = await S.cust.get(`/api/notifications/${delivered.id}/deliveries`);
  const byCh = Object.fromEntries(d.body.deliveries.map((x) => [x.channel, x.status]));
  assert.equal(byCh.IN_APP, 'DELIVERED_IN_APP'); assert.equal(byCh.SMS, 'DEMO_NOT_SENT'); assert.equal(byCh.WHATSAPP, 'DEMO_NOT_SENT');
  const agentN = await S.agent.get('/api/notifications');
  assert.ok(agentN.body.notifications.some((x) => x.type === 'NEW_ASSIGNMENT'));
});

test('32 analytics, CSV report and audit history computed from records', async () => {
  const a = await S.admin.get('/api/admin/analytics');
  assert.equal(a.status, 200, a.text);
  const total = (await db.one("SELECT COUNT(*) AS n FROM shipments WHERE direction='FORWARD'")).n;
  assert.equal(a.body.summary.total, total);
  assert.equal(a.body.summary.delivered, 2);
  assert.equal(a.body.summary.insufficient, true, 'small samples are flagged');
  assert.ok(a.body.stages.length > 3);
  assert.ok(a.body.couriers.some((c) => /SwiftShip/.test(c.courier)));
  const csv = await S.admin.get('/api/admin/reports/shipments.csv', { raw: true });
  assert.equal(csv.status, 200); assert.match(csv.text.split('\n')[0], /^shipment_number,order_number,status/);
  const audit = await S.admin.get(`/api/admin/audit?entity=${S.sh1}`);
  const actions = audit.body.entries.map((e) => e.action);
  for (const x of ['STATUS_CHANGE', 'ASSIGNMENT_OFFERED', 'ASSIGNMENT_ACCEPTED', 'PROOF_OF_DELIVERY', 'NDR_REATTEMPT']) assert.ok(actions.includes(x), x);
});

test('33 login lockout after repeated failures', async () => {
  const c = new Client(base);
  for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/auth/login', { email: S.email, password: 'Wrong123' })).status, 401);
  assert.equal((await c.post('/api/auth/login', { email: S.email, password: 'Secure123' })).status, 423);
});

test('34 data persists in MySQL across a fresh connection', async () => {
  const mysql = require('mysql2/promise'); const config = require('../src/config');
  const c = await mysql.createConnection({ host: config.db.host, user: config.db.user, password: config.db.password, database: config.db.database, ...config.dbConnectionOptions() });
  const [rows] = await c.query('SELECT order_number, status FROM orders WHERE order_number = ?', [S.order1]);
  await c.end();
  assert.equal(rows[0].status, 'DELIVERED');
});
