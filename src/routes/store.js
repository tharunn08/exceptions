'use strict';
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const db = require('../db');
const { requireRole } = require('../middleware/auth');
const { validate, patterns } = require('../lib/validate');
const { asyncH, notFound, badRequest, nextNumber, randomToken, sha256, forbidden, paginate } = require('../lib/util');
const orders = require('../services/orders');
const views = require('../services/views');
const requests = require('../services/requests');
const returnsSvc = require('../services/returns');
const delivery = require('../services/delivery');
const geo = require('../services/geo');
const { audit } = require('../services/notify');

const router = express.Router();
const customer = requireRole('CUSTOMER');

const productOut = (p) => ({
  id: p.id, sku: p.sku, slug: p.slug, name: p.name, category: p.category_slug, categoryName: p.category_name,
  shortDescription: p.short_description, description: p.description, pricePaise: p.price_paise, mrpPaise: p.mrp_paise,
  image: p.image_path, rating: Number(p.rating), available: Math.max(0, Number(p.available)),
  stockLabel: p.available <= 0 ? 'Out of stock' : (p.available <= p.low_stock_threshold ? `Only ${p.available} left` : 'In stock'),
});
const PRODUCT_SQL = `SELECT p.*, c.slug AS category_slug, c.name AS category_name, (ib.on_hand - ib.reserved) AS available
                       FROM products p JOIN categories c ON c.id = p.category_id JOIN inventory_balances ib ON ib.product_id = p.id WHERE p.is_active = 1`;

router.get('/config', (_req, res) => {
  res.json({
    warehouse: { name: config.warehouse.name, lat: config.warehouse.lat, lng: config.warehouse.lng },
    geocodingEnabled: config.geocoding.enabled, freeShippingThresholdPaise: config.rules.freeShippingThresholdPaise, shippingFeePaise: config.rules.shippingFeePaise,
    staleLocationMinutes: config.rules.staleLocationMinutes, returnWindowDays: config.rules.returnWindowDays,
  });
});

router.get('/categories', asyncH(async (_req, res) => {
  res.json({ categories: await db.query('SELECT c.id, c.slug, c.name, COUNT(p.id) AS count FROM categories c LEFT JOIN products p ON p.category_id = c.id AND p.is_active = 1 GROUP BY c.id ORDER BY c.name') });
}));

router.get('/products', asyncH(async (req, res) => {
  const where = []; const params = [];
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
  if (q) { where.push('(p.name LIKE ? OR p.short_description LIKE ? OR c.name LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (typeof req.query.category === 'string' && req.query.category) { where.push('c.slug = ?'); params.push(req.query.category); }
  const min = Number.parseInt(req.query.min, 10); const max = Number.parseInt(req.query.max, 10);
  if (Number.isInteger(min)) { where.push('p.price_paise >= ?'); params.push(min * 100); }
  if (Number.isInteger(max)) { where.push('p.price_paise <= ?'); params.push(max * 100); }
  if (req.query.inStock === '1') where.push('ib.on_hand - ib.reserved > 0');
  const sorts = { price_asc: 'p.price_paise ASC', price_desc: 'p.price_paise DESC', rating: 'p.rating DESC', name: 'p.name ASC' };
  const order = sorts[req.query.sort] || 'p.id ASC';
  const rows = await db.query(`${PRODUCT_SQL}${where.length ? ` AND ${where.join(' AND ')}` : ''} ORDER BY ${order}`, params);
  res.json({ products: rows.map(productOut) });
}));

router.get('/products/:slug', asyncH(async (req, res) => {
  const p = await db.one(`${PRODUCT_SQL} AND p.slug = ?`, [req.params.slug]);
  if (!p) throw notFound('Product not found');
  const related = await db.query(`${PRODUCT_SQL} AND p.category_id = ? AND p.id <> ? LIMIT 4`, [p.category_id, p.id]);
  res.json({ product: productOut(p), related: related.map(productOut) });
}));

// ---------- Cart (server-side for signed-in customers; guests keep a local cart merged at sign-in) ----------
async function cartView(userId) {
  const rows = await db.query(`SELECT ci.quantity, p.id, p.slug, p.name, p.price_paise, p.image_path, (ib.on_hand - ib.reserved) AS available
                                 FROM cart_items ci JOIN products p ON p.id = ci.product_id JOIN inventory_balances ib ON ib.product_id = p.id WHERE ci.user_id = ? ORDER BY ci.updated_at`, [userId]);
  const items = rows.map((r) => ({ productId: r.id, slug: r.slug, name: r.name, image: r.image_path, quantity: r.quantity, unitPricePaise: r.price_paise, lineTotalPaise: r.price_paise * r.quantity, available: Number(r.available), stockIssue: r.quantity > r.available }));
  const subtotal = items.reduce((s, i) => s + i.lineTotalPaise, 0);
  const shipping = subtotal === 0 || subtotal >= config.rules.freeShippingThresholdPaise ? 0 : config.rules.shippingFeePaise;
  return { items, subtotalPaise: subtotal, shippingPaise: shipping, totalPaise: subtotal + shipping, count: items.reduce((s, i) => s + i.quantity, 0) };
}

router.get('/cart', customer, asyncH(async (req, res) => res.json(await cartView(req.user.id))));

router.put('/cart/items/:productId', customer, asyncH(async (req, res) => {
  const { quantity } = validate(req.body, { quantity: { type: 'int', required: true, min: 0, max: 10, label: 'Quantity' } });
  const pid = Number.parseInt(req.params.productId, 10);
  const p = await db.one('SELECT id FROM products WHERE id = ? AND is_active = 1', [pid]);
  if (!p) throw notFound('Product not found');
  if (quantity === 0) await db.query('DELETE FROM cart_items WHERE user_id = ? AND product_id = ?', [req.user.id, pid]);
  else await db.query('INSERT INTO cart_items (user_id, product_id, quantity) VALUES (?,?,?) ON DUPLICATE KEY UPDATE quantity = VALUES(quantity)', [req.user.id, pid, quantity]);
  res.json(await cartView(req.user.id));
}));

router.post('/cart/merge', customer, asyncH(async (req, res) => {
  const { items } = validate(req.body, { items: { type: 'array', required: true, max: 20 } });
  for (const it of items) {
    const pid = Number(it.productId); const q = Math.min(10, Math.max(1, Number(it.quantity) || 1));
    if (!Number.isInteger(pid)) continue;
    const p = await db.one('SELECT id FROM products WHERE id = ? AND is_active = 1', [pid]);
    if (p) await db.query('INSERT INTO cart_items (user_id, product_id, quantity) VALUES (?,?,?) ON DUPLICATE KEY UPDATE quantity = LEAST(10, quantity + VALUES(quantity))', [req.user.id, pid, q]);
  }
  res.json(await cartView(req.user.id));
}));

// ---------- Checkout ----------
const checkoutLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test' });
router.post('/checkout', customer, checkoutLimiter, asyncH(async (req, res) => {
  const v = validate(req.body, {
    name: { type: 'string', required: true, pattern: patterns.name, message: 'Enter the recipient’s full name', label: 'Name' },
    phone: { type: 'string', required: true, pattern: patterns.phone, message: 'Enter a valid 10-digit Indian mobile number', label: 'Mobile' },
    email: { type: 'string', required: true, max: 190, pattern: patterns.email, message: 'Enter a valid email', label: 'Email' },
    line: { type: 'string', required: true, min: 5, max: 255, label: 'Address' },
    landmark: { type: 'string', max: 120 },
    city: { type: 'string', required: true, min: 2, max: 80, label: 'City' },
    state: { type: 'string', required: true, min: 2, max: 80, label: 'State' },
    pincode: { type: 'string', required: true, pattern: patterns.pincode, message: 'Enter a valid 6-digit PIN code', label: 'PIN code' },
    instructions: { type: 'string', max: 300 },
    lat: { type: 'number', min: 6, max: 38 }, lng: { type: 'number', min: 68, max: 98 }, // India bounding box
    accuracy: { type: 'number', min: 0, max: 100000 },
    locationSource: { type: 'enum', enum: ['GPS', 'MAP_PIN', 'MANUAL'], default: 'MANUAL' },
    locationConfirmed: { type: 'bool', default: false },
    paymentMethod: { type: 'enum', enum: ['COD', 'PREPAID_DEMO'], required: true, label: 'Payment method' },
    demoPaymentAcknowledged: { type: 'bool', default: false },
    idempotencyKey: { type: 'string', required: true, min: 8, max: 80, pattern: /^[A-Za-z0-9_-]+$/ },
  });
  if ((v.lat == null) !== (v.lng == null)) throw badRequest('Location must include both latitude and longitude');
  if (v.lat != null && !v.locationConfirmed) throw badRequest('Please confirm the delivery location on the map', { location: 'Confirm the pin location' });
  if (v.paymentMethod === 'PREPAID_DEMO' && !v.demoPaymentAcknowledged) throw badRequest('Please acknowledge that this is a demo payment', { demoPaymentAcknowledged: 'Required' });
  // Idempotent replay (double-click, network retry): return the order already created for this key
  const prev = await db.one('SELECT order_number FROM orders WHERE customer_user_id = ? AND idempotency_key = ?', [req.user.id, v.idempotencyKey]);
  if (prev) return res.status(200).json({ orderNumber: prev.order_number, idempotent: true, trackingToken: null });
  const cart = await cartView(req.user.id);
  if (!cart.items.length) throw badRequest('Your cart is empty');
  const result = await orders.createOrder({
    customerUserId: req.user.id, source: 'STOREFRONT', idempotencyKey: v.idempotencyKey, actor: req.user,
    contact: { name: v.name, phone: v.phone, email: v.email.toLowerCase() },
    address: { line: v.line, landmark: v.landmark, city: v.city, state: v.state, pincode: v.pincode, instructions: v.instructions,
      lat: v.lat, lng: v.lng, accuracy: v.accuracy, locationSource: v.lat != null ? v.locationSource : 'MANUAL', confirmed: v.locationConfirmed },
    items: cart.items.map((i) => ({ productId: i.productId, quantity: i.quantity })), paymentMethod: v.paymentMethod,
  });
  await db.query(`UPDATE customers SET default_address_line = ?, default_city = ?, default_state = ?, default_pincode = ? WHERE user_id = ?`, [v.line, v.city, v.state, v.pincode, req.user.id]);
  res.status(result.idempotent ? 200 : 201).json({ orderNumber: result.order.order_number, idempotent: result.idempotent, trackingToken: result.trackingToken || null });
}));

// ---------- Orders ----------
async function ownedOrder(req) {
  const o = await db.one('SELECT id, customer_user_id FROM orders WHERE order_number = ?', [req.params.orderNumber]);
  if (!o) throw notFound('Order not found');
  if (o.customer_user_id !== req.user.id) throw notFound('Order not found');
  return o;
}

router.get('/orders', customer, asyncH(async (req, res) => {
  const { limit, offset, page, pageSize } = paginate(req.query);
  const rows = await db.query(`SELECT o.order_number, o.status, o.total_paise, o.payment_method, o.payment_status, o.created_at,
      (SELECT COUNT(*) FROM shipments s WHERE s.order_id = o.id AND s.direction='FORWARD') AS shipments,
      (SELECT GROUP_CONCAT(oi.product_name SEPARATOR ', ') FROM order_items oi WHERE oi.order_id = o.id) AS items,
      (SELECT MIN(s.eta_at) FROM shipments s WHERE s.order_id = o.id AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')) AS next_eta
    FROM orders o WHERE o.customer_user_id = ? ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit} OFFSET ${offset}`, [req.user.id]);
  const total = await db.one('SELECT COUNT(*) AS n FROM orders WHERE customer_user_id = ?', [req.user.id]);
  res.json({ orders: rows, page, pageSize, total: total.n });
}));

router.get('/orders/:orderNumber', customer, asyncH(async (req, res) => {
  const o = await ownedOrder(req);
  res.json({ order: await views.orderDetail(o.id, 'OWNER') });
}));

router.post('/orders/:orderNumber/tracking-link', customer, asyncH(async (req, res) => {
  const o = await ownedOrder(req);
  const token = randomToken(32);
  await db.query('INSERT INTO tracking_tokens (order_id, token_hash, expires_at) VALUES (?,?, UTC_TIMESTAMP() + INTERVAL ? DAY)', [o.id, sha256(token), config.rules.trackingTokenDays]);
  res.status(201).json({ token, path: `/track.html#t=${token}`, expiresInDays: config.rules.trackingTokenDays });
}));

router.post('/orders/:orderNumber/requests', customer, asyncH(async (req, res) => {
  await ownedOrder(req);
  const v = validate(req.body, {
    type: { type: 'enum', required: true, enum: ['ADDRESS_CHANGE', 'RESCHEDULE', 'CANCELLATION', 'INSTRUCTIONS', 'REATTEMPT'] },
    shipmentNumber: { type: 'string', max: 20 },
  });
  const result = await requests.create({ orderNumber: req.params.orderNumber, customer: req.user, type: v.type, shipmentNumber: v.shipmentNumber, payload: req.body.payload || {} });
  res.status(201).json(result);
}));

router.post('/orders/:orderNumber/ndr-response', customer, asyncH(async (req, res) => {
  await ownedOrder(req);
  const v = validate(req.body, {
    shipmentNumber: { type: 'string', required: true, max: 20 },
    response: { type: 'enum', required: true, enum: ['REATTEMPT', 'RESCHEDULE', 'ADDRESS_CORRECTION', 'CANCEL_RTO'] },
    note: { type: 'string', max: 300 }, date: { type: 'date' },
  });
  await delivery.ndrResponse({ ...v, customer: req.user });
  res.json({ ok: true, message: 'Thanks — our team will act on your response.' });
}));

router.post('/orders/:orderNumber/returns', customer, asyncH(async (req, res) => {
  await ownedOrder(req);
  const v = validate(req.body, {
    shipmentNumber: { type: 'string', required: true, max: 20 },
    items: { type: 'array', required: true, min: 1, max: 20 },
    reasonCode: { type: 'enum', required: true, enum: ['DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'SIZE_FIT', 'NO_LONGER_NEEDED', 'OTHER'], label: 'Reason' },
    note: { type: 'string', max: 500 },
  });
  if (v.reasonCode === 'OTHER' && !v.note) throw badRequest('Describe the reason', { note: 'Required for “Other”' });
  res.status(201).json(await returnsSvc.request({ orderNumber: req.params.orderNumber, customer: req.user, ...v }));
}));

router.post('/orders/:orderNumber/complaints', customer, asyncH(async (req, res) => {
  const o = await ownedOrder(req);
  const v = validate(req.body, {
    category: { type: 'enum', required: true, enum: ['WISMO', 'DELAY', 'DAMAGED', 'WRONG_ITEM', 'AGENT_BEHAVIOUR', 'REFUND', 'OTHER'] },
    description: { type: 'string', required: true, min: 5, max: 1000, label: 'Description' },
    shipmentNumber: { type: 'string', max: 20 },
  });
  const number = await db.tx(async (t) => {
    const n = await nextNumber(t, 'CMP');
    const sh = v.shipmentNumber ? await t.one('SELECT id FROM shipments WHERE shipment_number = ? AND order_id = ?', [v.shipmentNumber, o.id]) : null;
    await t.query('INSERT INTO complaints (complaint_number, order_id, shipment_id, raised_by, channel, category, description) VALUES (?,?,?,?,?,?,?)', [n, o.id, sh ? sh.id : null, req.user.id, 'APP', v.category, v.description]);
    await require('../services/notify').notify(t, { audience: 'ADMIN', type: 'COMPLAINT', title: `Complaint ${n}`, body: `${v.category}: ${v.description.slice(0, 120)}`, link: '/admin/#/support' });
    await audit(t, { actor: req.user, action: 'COMPLAINT_RAISED', entityType: 'COMPLAINT', entityRef: n });
    return n;
  });
  res.status(201).json({ complaintNumber: number });
}));

// ---------- Notifications (any signed-in role) ----------
router.get('/notifications', asyncH(async (req, res) => {
  if (!req.user) throw forbidden();
  const ops = ['ADMIN', 'SUPPORT'].includes(req.user.role);
  const rows = ops
    ? await db.query("SELECT id, type, title, body, link, is_read, created_at FROM notifications WHERE audience = 'ADMIN' ORDER BY id DESC LIMIT 50")
    : await db.query('SELECT id, type, title, body, link, is_read, created_at FROM notifications WHERE recipient_user_id = ? ORDER BY id DESC LIMIT 50', [req.user.id]);
  const unread = ops
    ? await db.one("SELECT COUNT(*) AS n FROM notifications WHERE audience = 'ADMIN' AND is_read = 0")
    : await db.one('SELECT COUNT(*) AS n FROM notifications WHERE recipient_user_id = ? AND is_read = 0', [req.user.id]);
  res.json({ notifications: rows, unread: unread.n });
}));

router.post('/notifications/read', asyncH(async (req, res) => {
  if (!req.user) throw forbidden();
  if (['ADMIN', 'SUPPORT'].includes(req.user.role)) await db.query("UPDATE notifications SET is_read = 1 WHERE audience = 'ADMIN' AND is_read = 0");
  else await db.query('UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ? AND is_read = 0', [req.user.id]);
  res.json({ ok: true });
}));

router.get('/notifications/:id/deliveries', asyncH(async (req, res) => {
  if (!req.user) throw forbidden();
  const n = await db.one('SELECT * FROM notifications WHERE id = ?', [req.params.id]);
  if (!n || (n.recipient_user_id !== req.user.id && !['ADMIN', 'SUPPORT'].includes(req.user.role))) throw notFound();
  res.json({ deliveries: await db.query('SELECT channel, provider, status, destination_masked, error, created_at FROM notification_deliveries WHERE notification_id = ?', [n.id]) });
}));

// ---------- Reverse geocoding proxy (keeps a fair-use User-Agent, caches, rate-limits) ----------
const geoLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test' });
router.get('/geo/reverse', geoLimiter, asyncH(async (req, res) => {
  if (!req.user) throw forbidden('Sign in to use location lookup');
  const v = validate(req.query, { lat: { type: 'number', required: true, min: -90, max: 90 }, lng: { type: 'number', required: true, min: -180, max: 180 } });
  res.json(await geo.reverse(v.lat, v.lng));
}));

module.exports = router;
