'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const db = require('../db');
const S = require('../domain/status');
const { requireRole } = require('../middleware/auth');
const { validate } = require('../lib/validate');
const { asyncH, notFound, badRequest, forbidden } = require('../lib/util');
const delivery = require('../services/delivery');
const shipmentsSvc = require('../services/shipments');
const views = require('../services/views');

const router = express.Router();
router.use(requireRole('AGENT'));

// Photo uploads: memory buffer → magic-byte check → random filename outside the web root
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 1, fields: 20 } });
function savePhoto(file) {
  if (!file) return null;
  const b = file.buffer;
  let ext = null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ext = 'jpg';
  else if (b.slice(0, 8).toString('hex') === '89504e470d0a1a0a') ext = 'png';
  else if (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') ext = 'webp';
  if (!ext) throw badRequest('Photo must be a JPEG, PNG or WebP image');
  const dir = path.join(config.uploadsDir, 'pod');
  fs.mkdirSync(dir, { recursive: true });
  const name = `photo-${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, name), b, { mode: 0o640 });
  return name;
}

router.get('/me', asyncH(async (req, res) => {
  const a = await db.one('SELECT da.*, u.full_name, u.email, u.phone FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.user_id = ?', [req.user.id]);
  const stats = await db.one(`SELECT SUM(status = 'DELIVERED' AND delivered_at >= UTC_DATE()) AS delivered_today, SUM(status = 'DELIVERED') AS delivered_total
                                FROM shipments WHERE current_agent_user_id = ?`, [req.user.id]);
  const areas = await db.query('SELECT pincode_prefix FROM agent_service_areas WHERE agent_user_id = ? ORDER BY pincode_prefix', [req.user.id]);
  const load = await db.one("SELECT COUNT(*) AS n FROM driver_assignments WHERE agent_user_id = ? AND status IN ('OFFERED','ACCEPTED')", [req.user.id]);
  res.json({ agent: { name: a.full_name, areas: areas.map((x) => x.pincode_prefix), load: load.n, autoDispatch: !!a.auto_dispatch_enabled, email: a.email, phone: a.phone, code: a.agent_code, vehicle: a.vehicle_type, vehicleNumber: a.vehicle_number, zone: a.zone, availability: a.availability,
    maxActive: a.max_active_shipments, lastLocation: a.last_lat != null ? { lat: a.last_lat, lng: a.last_lng, at: a.last_location_at, source: a.last_location_source } : null },
  stats: { deliveredToday: Number(stats.delivered_today || 0), deliveredTotal: Number(stats.delivered_total || 0) } });
}));

router.patch('/availability', asyncH(async (req, res) => {
  const { availability } = validate(req.body, { availability: { type: 'enum', required: true, enum: ['AVAILABLE', 'OFF_DUTY'] } });
  if (availability === 'OFF_DUTY') {
    const active = await db.one(`SELECT COUNT(*) AS n FROM shipments WHERE current_agent_user_id = ? AND status IN (${S.TRACKABLE.map(() => '?').join(',')})`, [req.user.id, ...S.TRACKABLE]);
    if (active.n) throw badRequest('Finish or hand back your active deliveries before going off duty');
  }
  const released = await db.tx(async (t) => {
    await t.query('UPDATE delivery_agents SET availability = ? WHERE user_id = ?', [availability, req.user.id]);
    const n = availability === 'OFF_DUTY' ? await require('../services/dispatch').releaseAgent(t, req.user.id, 'went off duty') : 0;
    if (availability === 'AVAILABLE') t.after(() => require('../services/dispatch').kick());
    return n;
  });
  res.json({ availability, released });
}));

const SHIP_COLS = `s.shipment_number, s.status, s.dest_address_line, s.dest_city, s.dest_pincode, s.dest_lat, s.dest_lng, s.dest_location_source, s.delivery_instructions,
  s.cod_amount_paise, s.cod_status, s.eta_at, s.eta_basis, s.scheduled_date, s.pickup_name, s.pickup_address, s.pickup_lat, s.pickup_lng, s.attempt_count, s.is_delayed, s.delay_reason,
  o.order_number, o.customer_name, o.customer_phone`;

router.get('/assignments', asyncH(async (req, res) => {
  const offered = await db.query(`SELECT a.id AS assignment_id, a.offered_at, a.expires_at, a.assigned_mode, s.priority, ${SHIP_COLS} FROM driver_assignments a JOIN shipments s ON s.id = a.shipment_id JOIN orders o ON o.id = s.order_id
                                    WHERE a.agent_user_id = ? AND a.status = 'OFFERED' ORDER BY a.offered_at`, [req.user.id]);
  const active = await db.query(`SELECT ${SHIP_COLS} FROM shipments s JOIN orders o ON o.id = s.order_id WHERE s.current_agent_user_id = ? AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')
                                   ORDER BY FIELD(s.status, 'OUT_FOR_DELIVERY','DELIVERY_ATTEMPTED','IN_TRANSIT','PICKED_UP','DELAYED','DRIVER_ASSIGNED'), s.eta_at`, [req.user.id]);
  // Accepted in advance: the parcel is still being packed, so it is not in the active list yet
  const upcoming = await db.query(`SELECT a.id AS assignment_id, a.responded_at, s.priority, ${SHIP_COLS} FROM driver_assignments a JOIN shipments s ON s.id = a.shipment_id JOIN orders o ON o.id = s.order_id
                                     WHERE a.agent_user_id = ? AND a.status = 'ACCEPTED' AND s.status IN ('ORDER_CONFIRMED','PROCESSING','PACKED','READY_FOR_DISPATCH') ORDER BY FIELD(s.priority,'URGENT','HIGH','NORMAL'), a.responded_at`, [req.user.id]);
  const reverse = await db.query(`SELECT rs.reverse_number, rs.status, rs.pickup_scheduled_for, r.return_number, o.order_number, o.city, o.pincode, o.address_line
                                    FROM reverse_shipments rs JOIN returns r ON r.id = rs.return_id JOIN orders o ON o.id = r.order_id
                                   WHERE rs.agent_user_id = ? AND rs.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')`, [req.user.id]);
  // Offered assignments show area only — full contact details appear after acceptance
  res.json({
    offered: offered.map((o) => ({ assignmentId: o.assignment_id, offeredAt: o.offered_at, shipmentNumber: o.shipment_number, orderNumber: o.order_number, pickup: o.pickup_name,
      destination: `${o.dest_city} ${o.dest_pincode}`, codAmountPaise: o.cod_amount_paise, expiresAt: o.expires_at, auto: o.assigned_mode === 'AUTO', priority: o.priority, shipmentStatus: o.status, shipmentLabel: S.LABELS[o.status] })),
    upcoming: upcoming.map((u) => ({ assignmentId: u.assignment_id, shipmentNumber: u.shipment_number, priority: u.priority, status: u.status, label: S.LABELS[u.status], pickup: u.pickup_name, destination: `${u.dest_city} ${u.dest_pincode}`, codAmountPaise: u.cod_amount_paise })),
    active: active.map((s) => ({ ...s, label: S.LABELS[s.status], customer_phone: s.customer_phone })),
    reversePickups: reverse,
  });
}));

router.get('/history', asyncH(async (req, res) => {
  res.json({ history: await db.query(`SELECT s.shipment_number, s.status, s.delivered_at, s.dest_city, s.dest_pincode, o.order_number, p.recipient_name, s.cod_amount_paise, s.cod_status
                                        FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN proof_of_delivery p ON p.shipment_id = s.id
                                       WHERE (s.current_agent_user_id = ? AND s.status IN ('DELIVERED')) OR p.agent_user_id = ? ORDER BY s.delivered_at DESC LIMIT 100`, [req.user.id, req.user.id]) });
}));

router.get('/shipments/:number', asyncH(async (req, res) => {
  const sh = await db.one('SELECT id, order_id, current_agent_user_id FROM shipments WHERE shipment_number = ?', [req.params.number]);
  if (!sh) throw notFound('Shipment not found');
  if (sh.current_agent_user_id !== req.user.id) throw forbidden('This shipment is not assigned to you');
  const detail = await views.orderDetail(sh.order_id, 'OPS');
  const mine = detail.shipments.find((s) => s.shipmentNumber === req.params.number);
  // Agents get only what they need for this delivery
  res.json({ shipment: { ...mine, locationTrail: undefined, alerts: undefined, assignments: undefined, allowedTransitions: undefined },
    order: { orderNumber: detail.orderNumber, customer: { name: detail.customer.name, phone: detail.customer.phone }, payment: { method: detail.payment.method } },
    reasons: shipmentsSvc.REASONS });
}));

router.post('/assignments/:id/accept', asyncH(async (req, res) => {
  res.json(await delivery.respond({ assignmentId: Number(req.params.id), agent: req.user, accept: true }));
}));
router.post('/assignments/:id/reject', asyncH(async (req, res) => {
  const { reason } = validate(req.body, { reason: { type: 'string', required: true, min: 3, max: 255, label: 'Reason' } });
  res.json(await delivery.respond({ assignmentId: Number(req.params.id), agent: req.user, accept: false, reason }));
}));

const geoFields = { lat: { type: 'number', min: -90, max: 90 }, lng: { type: 'number', min: -180, max: 180 } };

router.post('/shipments/:number/pickup', asyncH(async (req, res) => {
  const v = validate(req.body, geoFields);
  const sh = await delivery.agentStatus({ shipmentNumber: req.params.number, agent: req.user, status: 'PICKED_UP', ...v, note: 'Pickup confirmed by agent' });
  res.json({ status: sh.status });
}));

router.post('/shipments/:number/status', asyncH(async (req, res) => {
  const v = validate(req.body, { status: { type: 'enum', required: true, enum: ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED', 'PICKED_UP'] }, reasonCode: { type: 'enum', enum: Object.keys(shipmentsSvc.REASONS) }, note: { type: 'string', max: 300 }, ...geoFields });
  const sh = await delivery.agentStatus({ shipmentNumber: req.params.number, agent: req.user, ...v });
  res.json({ status: sh.status });
}));

router.post('/shipments/:number/attempt-failed', asyncH(async (req, res) => {
  const v = validate(req.body, { reasonCode: { type: 'enum', required: true, enum: Object.keys(shipmentsSvc.REASONS), label: 'Reason' }, note: { type: 'string', max: 300 }, ...geoFields });
  res.json(await delivery.failedAttempt({ shipmentNumber: req.params.number, agent: req.user, ...v }));
}));

router.post('/shipments/:number/deliver', upload.single('photo'), asyncH(async (req, res) => {
  const v = validate(req.body, {
    recipientName: { type: 'string', required: true, min: 2, max: 120, label: 'Recipient name' },
    recipientRelation: { type: 'enum', enum: ['SELF', 'FAMILY', 'NEIGHBOUR', 'SECURITY', 'COLLEAGUE', 'OTHER'] },
    deliveryCode: { type: 'string', required: true, pattern: /^\d{4}$/, message: 'Enter the 4-digit delivery code', label: 'Delivery code' },
    codCollectedPaise: { type: 'int', min: 0, max: 100000000 },
    agentConfirmed: { type: 'bool', required: true },
    locationSource: { type: 'enum', enum: ['DEVICE', 'SIMULATED'] },
    signature: { type: 'string', max: 600000, trim: false },
    ...geoFields,
  });
  const photo = savePhoto(req.file);
  const sh = await delivery.deliver({ shipmentNumber: req.params.number, agent: req.user, ...v, signatureDataUrl: v.signature, photoFile: photo });
  res.json({ status: sh.status });
}));

const locationLimiter = new Map();
router.post('/location', asyncH(async (req, res) => {
  const v = validate(req.body, {
    lat: { type: 'number', required: true, min: -90, max: 90 }, lng: { type: 'number', required: true, min: -180, max: 180 },
    accuracy: { type: 'number', min: 0, max: 100000 }, speed: { type: 'number', min: 0, max: 100 },
    source: { type: 'enum', required: true, enum: ['DEVICE', 'SIMULATED'] }, recordedAt: { type: 'string', max: 40 },
  });
  const last = locationLimiter.get(req.user.id) || 0;
  if (Date.now() - last < 2500) return res.status(202).json({ accepted: false, throttled: true });
  locationLimiter.set(req.user.id, Date.now());
  res.json(await delivery.recordLocation({ agent: req.user, ...v }));
}));

module.exports = router;
