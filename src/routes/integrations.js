'use strict';
/**
 * Public integration API (no cookies; API keys / HMAC signatures only).
 *   POST /api/integrations/v1/orders               – order ingestion from external business sites (X-API-Key, Idempotency via external_reference)
 *   GET  /api/integrations/v1/shipments/:number    – status for an ingested order's shipment
 *   POST /api/integrations/webhooks/couriers/:code – signed courier status webhooks (X-Timestamp, X-Signature: sha256=HMAC(secret, ts + "." + body))
 */
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const db = require('../db');
const S = require('../domain/status');
const orders = require('../services/orders');
const integrations = require('../services/integrations');
const { validate, patterns } = require('../lib/validate');
const { asyncH, sha256, AppError, notFound } = require('../lib/util');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });
router.use(limiter);

async function apiClient(req, _res, next) {
  try {
    const key = req.get('x-api-key');
    if (!key || key.length > 100) throw new AppError(401, 'API_KEY_REQUIRED', 'Missing X-API-Key');
    const c = await db.one('SELECT * FROM integration_clients WHERE api_key_hash = ? AND is_active = 1', [sha256(key)]);
    if (!c) throw new AppError(401, 'API_KEY_INVALID', 'Invalid API key');
    db.query('UPDATE integration_clients SET last_used_at = UTC_TIMESTAMP() WHERE id = ?', [c.id]).catch(() => {});
    req.client = c;
    next();
  } catch (e) { next(e); }
}

router.post('/v1/orders', express.json({ limit: '64kb' }), apiClient, asyncH(async (req, res) => {
  const v = validate(req.body, {
    external_reference: { type: 'string', required: true, min: 1, max: 80, pattern: /^[A-Za-z0-9._:-]+$/ },
    customer_name: { type: 'string', required: true, pattern: patterns.name, message: 'Invalid name' },
    customer_phone: { type: 'string', required: true, pattern: patterns.phone, message: 'Invalid Indian mobile' },
    customer_email: { type: 'string', required: true, pattern: patterns.email, message: 'Invalid email' },
    address_line: { type: 'string', required: true, min: 5, max: 255 }, city: { type: 'string', required: true, max: 80 }, state: { type: 'string', required: true, max: 80 },
    pincode: { type: 'string', required: true, pattern: patterns.pincode, message: 'Invalid PIN' }, instructions: { type: 'string', max: 300 },
    lat: { type: 'number', min: 6, max: 38 }, lng: { type: 'number', min: 68, max: 98 },
    payment_method: { type: 'enum', required: true, enum: ['COD', 'PREPAID_DEMO'] },
    items: { type: 'array', required: true, min: 1, max: 20 },
  });
  const result = await orders.createOrder({
    source: 'API', externalSource: req.client.source_code, externalReference: v.external_reference,
    contact: { name: v.customer_name, phone: v.customer_phone, email: v.customer_email.toLowerCase() },
    address: { line: v.address_line, city: v.city, state: v.state, pincode: v.pincode, instructions: v.instructions, lat: v.lat, lng: v.lng, locationSource: v.lat != null ? 'MAP_PIN' : 'MANUAL', confirmed: v.lat != null },
    items: v.items.map((i) => ({ sku: String(i.sku || ''), quantity: Number(i.quantity) })), paymentMethod: v.payment_method,
    actor: { id: null, role: `API:${req.client.source_code}` },
  });
  const ships = await db.query("SELECT shipment_number, status FROM shipments WHERE order_id = ? AND direction='FORWARD'", [result.order.id]);
  res.status(result.idempotent ? 200 : 201).json({
    idempotent: result.idempotent, order_number: result.order.order_number, external_reference: result.order.external_reference, status: result.order.status,
    shipments: ships.map((s) => ({ shipment_number: s.shipment_number, status: s.status, label: S.LABELS[s.status] })),
    tracking_url: result.trackingToken ? `/track.html#t=${result.trackingToken}` : undefined,
  });
}));

router.get('/v1/shipments/:number', apiClient, asyncH(async (req, res) => {
  const s = await db.one(`SELECT s.*, o.order_number, o.external_reference FROM shipments s JOIN orders o ON o.id = s.order_id WHERE s.shipment_number = ? AND o.external_source = ?`, [req.params.number, req.client.source_code]);
  if (!s) throw notFound('Shipment not found');
  const events = await db.query('SELECT to_status, description, occurred_at FROM shipment_events WHERE shipment_id = ? AND is_customer_visible = 1 ORDER BY occurred_at', [s.id]);
  res.json({ shipment_number: s.shipment_number, order_number: s.order_number, external_reference: s.external_reference, status: s.status, label: S.LABELS[s.status],
    eta: s.eta_at, eta_basis: s.eta_basis, last_update: s.last_event_at, events: events.map((e) => ({ status: e.to_status, label: S.LABELS[e.to_status], description: e.description, at: e.occurred_at })) });
}));

// Raw body is required for signature verification
router.post('/webhooks/couriers/:code', express.raw({ type: '*/*', limit: '64kb' }), asyncH(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const out = await integrations.ingestCourierWebhook({ code: String(req.params.code).toUpperCase(), rawBody: raw, headers: { 'x-timestamp': req.get('x-timestamp'), 'x-signature': req.get('x-signature') } });
  res.status(out.httpStatus).json(out.body);
}));

module.exports = router;
