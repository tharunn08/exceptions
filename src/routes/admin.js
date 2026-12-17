'use strict';
const express = require('express');
const db = require('../db');
const S = require('../domain/status');
const { requireRole } = require('../middleware/auth');
const { validate } = require('../lib/validate');
const { asyncH, notFound, badRequest, conflict, paginate } = require('../lib/util');
const views = require('../services/views');
const shipmentsSvc = require('../services/shipments');
const delivery = require('../services/delivery');
const orders = require('../services/orders');
const requests = require('../services/requests');
const returnsSvc = require('../services/returns');
const integrations = require('../services/integrations');
const analytics = require('../services/analytics');
const inventory = require('../services/inventory');
const { audit, notify } = require('../services/notify');

const router = express.Router();
const ops = requireRole('ADMIN', 'SUPPORT');
const adminOnly = requireRole('ADMIN');
router.use(ops);

const dateRange = (q, col, where, params) => {
  if (q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) { where.push(`${col} >= ?`); params.push(`${q.from} 00:00:00`); }
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) { where.push(`${col} <= ?`); params.push(`${q.to} 23:59:59`); }
};

router.get('/dashboard', asyncH(async (_req, res) => res.json(await analytics.dashboard())));
router.get('/analytics', asyncH(async (req, res) => res.json(await analytics.performance(req.query))));

// ---------- Orders (WISMO search) ----------
router.get('/orders', asyncH(async (req, res) => {
  const { limit, offset, page, pageSize } = paginate(req.query);
  const where = ['1=1']; const params = [];
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  if (q) {
    where.push(`(o.order_number = ? OR o.customer_phone LIKE ? OR o.customer_email LIKE ? OR o.customer_name LIKE ? OR o.external_reference = ?
                 OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id AND (s.shipment_number = ? OR s.external_tracking_number = ?)))`);
    params.push(q, `%${q}%`, `%${q}%`, `%${q}%`, q, q, q);
  }
  if (req.query.status) { where.push('o.status = ?'); params.push(String(req.query.status)); }
  if (req.query.payment) { where.push('o.payment_method = ?'); params.push(String(req.query.payment)); }
  dateRange(req.query, 'o.created_at', where, params);
  const rows = await db.query(`SELECT o.order_number, o.customer_name, o.customer_phone, o.city, o.pincode, o.status, o.payment_method, o.payment_status, o.total_paise, o.source, o.created_at,
      (SELECT COUNT(*) FROM shipments s WHERE s.order_id = o.id AND s.direction='FORWARD') AS shipment_count
    FROM orders o WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit} OFFSET ${offset}`, params);
  const total = await db.one(`SELECT COUNT(*) AS n FROM orders o WHERE ${where.join(' AND ')}`, params);
  res.json({ orders: rows, page, pageSize, total: total.n });
}));

router.get('/orders/:orderNumber', asyncH(async (req, res) => {
  const o = await db.one('SELECT id FROM orders WHERE order_number = ?', [req.params.orderNumber]);
  if (!o) throw notFound('Order not found');
  res.json({ order: await views.orderDetail(o.id, 'OPS') });
}));

// ---------- Shipments ----------
router.get('/shipments', asyncH(async (req, res) => {
  const { limit, offset, page, pageSize } = paginate(req.query);
  const where = ["s.direction = 'FORWARD'"]; const params = [];
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  if (q) { where.push('(s.shipment_number = ? OR o.order_number = ? OR s.external_tracking_number = ? OR o.customer_phone LIKE ? OR o.customer_name LIKE ? OR s.dest_pincode = ?)'); params.push(q, q, q, `%${q}%`, `%${q}%`, q); }
  if (req.query.status) {
    const st = String(req.query.status);
    if (st === 'ACTIVE') where.push("s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')");
    else if (st === 'UNASSIGNED') where.push("s.status = 'READY_FOR_DISPATCH' AND s.fulfilment_mode='AGENT' AND NOT EXISTS (SELECT 1 FROM driver_assignments a WHERE a.shipment_id = s.id AND a.status IN ('OFFERED','ACCEPTED'))");
    else if (st === 'EXCEPTIONS') where.push("(s.status IN ('DELAYED','DELIVERY_ATTEMPTED','FAILED_DELIVERY','HELD_FOR_REVIEW','RETURNING_TO_ORIGIN') OR (s.is_delayed = 1 AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')))");
    else if (S.ALL.includes(st)) { where.push('s.status = ?'); params.push(st); }
  }
  if (req.query.delayed === '1') where.push("(s.is_delayed = 1 OR s.status = 'DELAYED') AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')");
  if (req.query.courier) { if (req.query.courier === 'SHIPTRACK_FLEET') where.push("s.fulfilment_mode = 'AGENT'"); else { where.push('c.code = ?'); params.push(String(req.query.courier)); } }
  if (req.query.agent) { where.push('da.agent_code = ?'); params.push(String(req.query.agent)); }
  dateRange(req.query, 's.created_at', where, params);
  const from = `FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN courier_partners c ON c.id = s.courier_partner_id
                LEFT JOIN users u ON u.id = s.current_agent_user_id LEFT JOIN delivery_agents da ON da.user_id = s.current_agent_user_id WHERE ${where.join(' AND ')}`;
  const rows = await db.query(`SELECT s.shipment_number, s.status, s.is_delayed, s.delay_reason, s.eta_at, s.eta_basis, s.promised_by, s.last_event_at, s.dest_city, s.dest_pincode, s.fulfilment_mode,
      s.external_tracking_number, s.cod_amount_paise, s.cod_status, s.attempt_count, o.order_number, o.customer_name, c.name AS courier, u.full_name AS agent, da.agent_code,
      (SELECT a.status FROM driver_assignments a WHERE a.shipment_id = s.id AND a.status IN ('OFFERED','ACCEPTED') LIMIT 1) AS assignment_status
    ${from} ORDER BY s.last_event_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  const total = await db.one(`SELECT COUNT(*) AS n ${from}`, params);
  res.json({ shipments: rows.map((r) => ({ ...r, label: S.LABELS[r.status] })), page, pageSize, total: total.n });
}));

router.get('/shipments/:number', asyncH(async (req, res) => {
  const sh = await db.one('SELECT id, order_id FROM shipments WHERE shipment_number = ?', [req.params.number]);
  if (!sh) throw notFound('Shipment not found');
  const order = await views.orderDetail(sh.order_id, 'OPS');
  res.json({ order, shipment: order.shipments.find((s) => s.shipmentNumber === req.params.number), reasons: shipmentsSvc.REASONS });
}));

router.post('/shipments/:number/status', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { status: { type: 'enum', required: true, enum: S.ALL }, reasonCode: { type: 'enum', enum: Object.keys(shipmentsSvc.REASONS) }, note: { type: 'string', max: 300 } });
  if (v.status === 'DELIVERED') throw badRequest('Delivered can only be recorded with proof of delivery (agent) or a courier event');
  if (v.status === 'DRIVER_ASSIGNED') throw badRequest('Use the Assign agent action');
  const out = await db.tx(async (t) => {
    const sh = await shipmentsSvc.lockByNumber(t, req.params.number);
    if (v.status === 'PICKED_UP' && sh.fulfilment_mode === 'AGENT') throw badRequest('Pickup is confirmed by the assigned agent');
    const r = await shipmentsSvc.transition(t, sh, v.status, { actor: req.user, source: 'ADMIN', reasonCode: v.reasonCode, note: v.note });
    await audit(t, { actor: req.user, action: 'STATUS_CHANGE', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { from: sh.status, to: v.status, reasonCode: v.reasonCode, note: v.note }, ip: req.ip });
    return r;
  });
  res.json({ status: out.status });
}));

router.post('/shipments/:number/assign', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { agentCode: { type: 'string', required: true, max: 20, label: 'Agent' }, reason: { type: 'string', max: 300 }, replace: { type: 'bool' } });
  const a = await db.one('SELECT user_id FROM delivery_agents WHERE agent_code = ?', [v.agentCode]);
  if (!a) throw notFound('Agent not found');
  res.status(201).json(await delivery.assign({ shipmentNumber: req.params.number, agentUserId: a.user_id, actor: req.user, reason: v.reason, replace: v.replace }));
}));
router.post('/shipments/:number/unassign', adminOnly, asyncH(async (req, res) => {
  res.json(await delivery.unassign({ shipmentNumber: req.params.number, actor: req.user, note: req.body && req.body.note }));
}));
router.post('/shipments/:number/handover', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { courierCode: { type: 'enum', required: true, enum: ['MOCK_SWIFT', 'MOCK_BHARAT'] }, trackingNumber: { type: 'string', max: 60, pattern: /^[A-Za-z0-9-]+$/ } });
  res.json(await integrations.handover({ shipmentNumber: req.params.number, ...v, actor: req.user }));
}));
router.post('/shipments/:number/ndr-action', asyncH(async (req, res) => {
  const v = validate(req.body, { action: { type: 'enum', required: true, enum: ['REATTEMPT', 'REASSIGN', 'RTO', 'MARK_FAILED'] }, note: { type: 'string', max: 300 }, scheduledDate: { type: 'date' } });
  const out = await delivery.ndrAction({ shipmentNumber: req.params.number, actor: req.user, ...v });
  res.json({ status: out.status });
}));
router.post('/shipments/:number/cod-confirm', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { reference: { type: 'string', required: true, min: 3, max: 60, label: 'Remittance reference' } });
  await db.tx(async (t) => {
    const sh = await shipmentsSvc.lockByNumber(t, req.params.number);
    if (sh.fulfilment_mode !== 'COURIER' || sh.status !== 'DELIVERED' || sh.cod_status !== 'PENDING') throw conflict('COD remittance can only be confirmed for delivered courier shipments with COD pending');
    await t.query("UPDATE shipments SET cod_status = 'COLLECTED' WHERE id = ?", [sh.id]);
    await shipmentsSvc.addEvent(t, sh, { to: sh.status, type: 'NOTE', source: 'ADMIN', actorId: req.user.id, customerVisible: false, description: `COD remittance from courier confirmed (ref ${v.reference}).` });
    await shipmentsSvc.recomputeOrder(t, sh.order_id);
    await audit(t, { actor: req.user, action: 'COD_REMITTANCE_CONFIRMED', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: v });
  });
  res.json({ ok: true });
}));
router.post('/shipments/:number/split', adminOnly, asyncH(async (req, res) => {
  const { allocations } = validate(req.body, { allocations: { type: 'array', required: true, min: 1, max: 20 } });
  const created = await orders.splitShipment({ shipmentNumber: req.params.number, allocations, actor: req.user });
  res.status(201).json({ shipmentNumber: created.shipment_number });
}));
router.post('/shipments/:number/note', asyncH(async (req, res) => {
  const v = validate(req.body, { note: { type: 'string', required: true, min: 2, max: 400 }, customerVisible: { type: 'bool', default: false } });
  await db.tx(async (t) => {
    const sh = await shipmentsSvc.lockByNumber(t, req.params.number);
    await shipmentsSvc.addEvent(t, sh, { to: sh.status, type: 'NOTE', source: 'ADMIN', actorId: req.user.id, customerVisible: v.customerVisible, description: v.note });
    await audit(t, { actor: req.user, action: 'SHIPMENT_NOTE', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: v });
  });
  res.status(201).json({ ok: true });
}));

// ---------- Agents & live map ----------
router.get('/agents', asyncH(async (_req, res) => {
  const rows = await db.query(`SELECT da.agent_code, da.vehicle_type, da.vehicle_number, da.zone, da.availability, da.max_active_shipments, da.last_lat, da.last_lng, da.last_location_at, da.last_location_source,
      u.full_name, u.phone, (SELECT COUNT(*) FROM driver_assignments a WHERE a.agent_user_id = da.user_id AND a.status IN ('OFFERED','ACCEPTED')) AS active_assignments
    FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE u.is_active = 1 ORDER BY u.full_name`);
  res.json({ agents: rows });
}));

router.get('/live-map', asyncH(async (_req, res) => {
  const agents = await db.query(`SELECT da.agent_code, u.full_name, da.availability, da.last_lat, da.last_lng, da.last_location_at, da.last_location_source FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.last_lat IS NOT NULL`);
  const active = await db.query(`SELECT s.shipment_number, s.status, s.dest_lat, s.dest_lng, s.dest_city, s.dest_pincode, s.eta_at, s.is_delayed, da.agent_code, o.order_number
                                   FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN delivery_agents da ON da.user_id = s.current_agent_user_id
                                  WHERE s.status NOT IN ('DELIVERED','CANCELLED','RETURNED') AND s.direction='FORWARD'`);
  res.json({ agents, shipments: active.map((s) => ({ ...s, label: S.LABELS[s.status] })) });
}));

// ---------- Exceptions, alerts, requests ----------
router.get('/exceptions', asyncH(async (_req, res) => {
  const alerts = await db.query(`SELECT a.id, a.alert_type, a.message, a.severity, a.status, a.created_at, s.shipment_number, s.status AS shipment_status, o.order_number
                                   FROM delay_alerts a JOIN shipments s ON s.id = a.shipment_id JOIN orders o ON o.id = s.order_id WHERE a.status <> 'RESOLVED' ORDER BY FIELD(a.severity,'CRITICAL','WARNING','INFO'), a.created_at DESC LIMIT 200`);
  const ndr = await db.query(`SELECT d.attempt_no, d.reason_code, d.reason_note, d.ndr_status, d.customer_response, d.customer_response_note, d.attempted_at, s.shipment_number, s.status, o.order_number, o.customer_name
                                FROM delivery_attempts d JOIN shipments s ON s.id = d.shipment_id JOIN orders o ON o.id = s.order_id
                               WHERE d.outcome = 'FAILED' AND d.ndr_status IN ('AWAITING_CUSTOMER','CUSTOMER_RESPONDED') AND s.status IN ('DELIVERY_ATTEMPTED','FAILED_DELIVERY') ORDER BY d.attempted_at DESC`);
  const reqs = await db.query(`SELECT r.request_number, r.request_type, r.status, r.payload, r.courier_confirmation, r.created_at, o.order_number, s.shipment_number, s.status AS shipment_status
                                 FROM customer_requests r JOIN orders o ON o.id = r.order_id LEFT JOIN shipments s ON s.id = r.shipment_id
                                WHERE r.status = 'REQUESTED' OR (r.status = 'APPROVED' AND r.courier_confirmation = 'PENDING') ORDER BY r.created_at`);
  const held = await db.query(`SELECT s.shipment_number, s.status, s.delay_reason, s.last_event_at, o.order_number FROM shipments s JOIN orders o ON o.id = s.order_id WHERE s.status IN ('HELD_FOR_REVIEW','RETURNING_TO_ORIGIN')`);
  res.json({ alerts, ndr, requests: reqs.map((r) => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload })), held });
}));
router.post('/alerts/:id/:action(ack|resolve)', asyncH(async (req, res) => {
  const status = req.params.action === 'ack' ? 'ACKNOWLEDGED' : 'RESOLVED';
  const r = await db.query(`UPDATE delay_alerts SET status = ?, acknowledged_by = ?, resolved_at = IF(? = 'RESOLVED', UTC_TIMESTAMP(), resolved_at) WHERE id = ? AND status <> 'RESOLVED'`, [status, req.user.id, status, req.params.id]);
  if (!r.affectedRows) throw notFound('Alert not found or already resolved');
  await db.tx((t) => audit(t, { actor: req.user, action: `ALERT_${status}`, entityType: 'ALERT', entityRef: req.params.id }));
  res.json({ status });
}));
router.post('/requests/:number/decision', asyncH(async (req, res) => {
  const v = validate(req.body, { decision: { type: 'enum', required: true, enum: ['APPROVE', 'REJECT'] }, note: { type: 'string', max: 300 } });
  if (v.decision === 'REJECT' && !v.note) throw badRequest('Give the customer a reason', { note: 'Required when rejecting' });
  res.json(await requests.decide({ requestNumber: req.params.number, actor: req.user, ...v }));
}));
router.post('/requests/:number/courier-confirm', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { reference: { type: 'string', required: true, min: 3, max: 60 } });
  res.json(await requests.courierConfirm({ requestNumber: req.params.number, actor: req.user, reference: v.reference }));
}));

// ---------- Returns ----------
router.get('/returns', asyncH(async (req, res) => {
  const where = ['1=1']; const params = [];
  if (req.query.status) { where.push('r.status = ?'); params.push(String(req.query.status)); }
  const rows = await db.query(`SELECT r.return_number, r.status, r.reason_code, r.created_at, o.order_number, o.customer_name, s.shipment_number, rf.status AS refund_status, rf.amount_paise
                                 FROM returns r JOIN orders o ON o.id = r.order_id JOIN shipments s ON s.id = r.shipment_id LEFT JOIN refund_records rf ON rf.return_id = r.id
                                WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT 200`, params);
  res.json({ returns: rows.map((r) => ({ ...r, label: returnsSvc.LABELS[r.status], nextAllowed: returnsSvc.FLOW[r.status] || [] })) });
}));
router.get('/returns/:number', asyncH(async (req, res) => {
  const r = await db.one('SELECT order_id FROM returns WHERE return_number = ?', [req.params.number]);
  if (!r) throw notFound('Return not found');
  const list = await views.returnsFor(r.order_id);
  res.json({ return: list.find((x) => x.returnNumber === req.params.number) });
}));
router.post('/returns/:number/advance', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, {
    to: { type: 'enum', required: true, enum: Object.keys(returnsSvc.LABELS) }, note: { type: 'string', max: 300 },
    agentCode: { type: 'string', max: 20 }, pickupDate: { type: 'date' }, inspectionResult: { type: 'enum', enum: ['PASSED', 'FAILED'] },
    reference: { type: 'string', max: 80 }, confirmProcessedOutside: { type: 'bool', default: false },
  });
  let agentUserId = null;
  if (v.agentCode) { const a = await db.one('SELECT user_id FROM delivery_agents WHERE agent_code = ?', [v.agentCode]); agentUserId = a && a.user_id; }
  res.json(await returnsSvc.advance({ returnNumber: req.params.number, actor: req.user, ...v, agentUserId }));
}));

// ---------- Complaints (support) ----------
router.get('/complaints', asyncH(async (req, res) => {
  const st = ['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(req.query.status) ? req.query.status : null;
  res.json({ complaints: await db.query(`SELECT c.complaint_number, c.category, c.description, c.status, c.resolution, c.channel, c.created_at, c.resolved_at, o.order_number, o.customer_name, s.shipment_number
                                           FROM complaints c JOIN orders o ON o.id = c.order_id LEFT JOIN shipments s ON s.id = c.shipment_id ${st ? 'WHERE c.status = ?' : ''} ORDER BY c.created_at DESC LIMIT 200`, st ? [st] : []) });
}));
router.post('/complaints', asyncH(async (req, res) => {
  const v = validate(req.body, { orderNumber: { type: 'string', required: true, max: 20 }, category: { type: 'enum', required: true, enum: ['WISMO', 'DELAY', 'DAMAGED', 'WRONG_ITEM', 'AGENT_BEHAVIOUR', 'REFUND', 'OTHER'] },
    channel: { type: 'enum', enum: ['PHONE', 'EMAIL', 'CHAT', 'APP'], default: 'PHONE' }, description: { type: 'string', required: true, min: 5, max: 1000 } });
  const o = await db.one('SELECT id FROM orders WHERE order_number = ?', [v.orderNumber]);
  if (!o) throw notFound('Order not found');
  const n = await db.tx(async (t) => {
    const num = await require('../lib/util').nextNumber(t, 'CMP');
    await t.query('INSERT INTO complaints (complaint_number, order_id, channel, category, description, handled_by, status) VALUES (?,?,?,?,?,?, \'IN_PROGRESS\')', [num, o.id, v.channel, v.category, v.description, req.user.id]);
    await audit(t, { actor: req.user, action: 'COMPLAINT_LOGGED', entityType: 'COMPLAINT', entityRef: num });
    return num;
  });
  res.status(201).json({ complaintNumber: n });
}));
router.post('/complaints/:number/resolve', asyncH(async (req, res) => {
  const v = validate(req.body, { resolution: { type: 'string', required: true, min: 3, max: 1000 } });
  await db.tx(async (t) => {
    const c = await t.one('SELECT c.*, o.customer_user_id, o.order_number FROM complaints c JOIN orders o ON o.id = c.order_id WHERE complaint_number = ? FOR UPDATE', [req.params.number]);
    if (!c) throw notFound('Complaint not found');
    if (c.status === 'RESOLVED') throw conflict('Already resolved');
    await t.query("UPDATE complaints SET status = 'RESOLVED', resolution = ?, handled_by = ?, resolved_at = UTC_TIMESTAMP() WHERE id = ?", [v.resolution, req.user.id, c.id]);
    if (c.customer_user_id) await notify(t, { audience: 'CUSTOMER', userId: c.customer_user_id, type: 'COMPLAINT_RESOLVED', title: `Complaint ${c.complaint_number} resolved`, body: v.resolution.slice(0, 300), link: `/order.html?o=${c.order_number}` });
    await audit(t, { actor: req.user, action: 'COMPLAINT_RESOLVED', entityType: 'COMPLAINT', entityRef: c.complaint_number });
  });
  res.json({ ok: true });
}));

// ---------- Inventory ----------
router.get('/inventory', asyncH(async (_req, res) => {
  const items = await db.query(`SELECT p.id, p.sku, p.name, p.low_stock_threshold, ib.on_hand, ib.reserved, ib.on_hand - ib.reserved AS available FROM products p JOIN inventory_balances ib ON ib.product_id = p.id ORDER BY p.name`);
  const movements = await db.query(`SELECT m.movement_type, m.qty_on_hand_delta, m.qty_reserved_delta, m.reference_type, m.reference_id, m.note, m.created_at, p.name FROM inventory_movements m JOIN products p ON p.id = m.product_id ORDER BY m.id DESC LIMIT 100`);
  res.json({ items, movements });
}));
router.post('/inventory/:productId/adjust', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { delta: { type: 'int', required: true, min: -1000, max: 1000 }, note: { type: 'string', required: true, min: 3, max: 200, label: 'Reason' } });
  if (v.delta === 0) throw badRequest('Adjustment cannot be zero');
  await db.tx(async (t) => {
    await inventory.adjust(t, Number(req.params.productId), v.delta, v.note, req.user.id);
    await audit(t, { actor: req.user, action: 'INVENTORY_ADJUST', entityType: 'PRODUCT', entityRef: req.params.productId, details: v });
  });
  res.json({ ok: true });
}));

// ---------- Integrations ----------
router.get('/integrations', asyncH(async (req, res) => {
  const st = ['RECEIVED', 'PROCESSED', 'DUPLICATE', 'FAILED', 'REJECTED', 'REPLAYED'].includes(req.query.status) ? req.query.status : null;
  const events = await db.query(`SELECT e.id, e.direction, e.source, e.event_type, e.external_event_id, e.status, e.error, e.attempts, e.signature_valid, e.received_at, e.processed_at, s.shipment_number
                                   FROM integration_events e LEFT JOIN shipments s ON s.id = e.shipment_id ${st ? 'WHERE e.status = ?' : ''} ORDER BY e.id DESC LIMIT 100`, st ? [st] : []);
  const mappings = Object.values(require('../integrations/adapters').ADAPTERS).map((a) => ({ courier: a.code, live: a.live, map: Object.entries(a.statusMap).map(([ext, internal]) => ({ external: ext, internal, label: S.LABELS[internal] })) }));
  res.json({ ...(await integrations.health()), events, mappings });
}));
router.get('/integrations/events/:id', asyncH(async (req, res) => {
  const e = await db.one('SELECT * FROM integration_events WHERE id = ?', [req.params.id]);
  if (!e) throw notFound();
  res.json({ event: { ...e, payload: typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload } });
}));
router.post('/integrations/events/:id/replay', adminOnly, asyncH(async (req, res) => res.json(await integrations.replay(Number(req.params.id), req.user))));
router.post('/integrations/simulate', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { shipmentNumber: { type: 'string', required: true, max: 20 }, carrierStatus: { type: 'string', required: true, max: 40 } });
  const out = await integrations.simulate(v);
  await db.tx((t) => audit(t, { actor: req.user, action: 'COURIER_EVENT_SIMULATED', entityType: 'SHIPMENT', entityRef: v.shipmentNumber, details: { carrierStatus: v.carrierStatus, result: out.result } }));
  res.json({ simulated: out.simulated, payload: out.payload, result: out.result });
}));
router.post('/integrations/webhook-endpoints', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { sourceCode: { type: 'string', required: true, max: 40 }, url: { type: 'string', required: true, max: 255 } });
  res.status(201).json(await integrations.registerEndpoint(v));
}));

// ---------- Audit & reports ----------
router.get('/audit', asyncH(async (req, res) => {
  const { limit, offset, page, pageSize } = paginate(req.query);
  const where = ['1=1']; const params = [];
  if (req.query.entity) { where.push('a.entity_ref = ?'); params.push(String(req.query.entity)); }
  if (req.query.action) { where.push('a.action LIKE ?'); params.push(`%${String(req.query.action)}%`); }
  dateRange(req.query, 'a.created_at', where, params);
  const rows = await db.query(`SELECT a.id, a.action, a.entity_type, a.entity_ref, a.details, a.actor_role, a.ip, a.created_at, u.full_name AS actor
                                 FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ${limit} OFFSET ${offset}`, params);
  res.json({ entries: rows.map((r) => ({ ...r, details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details })), page, pageSize });
}));

const csvCell = (v) => {
  if (v == null) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula-injection guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
router.get('/reports/shipments.csv', asyncH(async (req, res) => {
  const where = ["s.direction='FORWARD'"]; const params = [];
  dateRange(req.query, 's.created_at', where, params);
  const rows = await db.query(`SELECT s.shipment_number, o.order_number, s.status, s.fulfilment_mode, COALESCE(c.name,'In-house') AS courier, u.full_name AS agent, s.dest_city, s.dest_pincode,
      s.created_at, s.promised_by, s.delivered_at, (s.delivered_at <= s.promised_by) AS on_time, s.attempt_count, s.is_delayed, s.delay_reason, o.payment_method, s.cod_amount_paise / 100 AS cod_amount_inr, s.cod_status
    FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN courier_partners c ON c.id = s.courier_partner_id LEFT JOIN users u ON u.id = s.current_agent_user_id
    WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT 10000`, params);
  const cols = rows.length ? Object.keys(rows[0]) : ['shipment_number'];
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="shipments-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send([cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n'));
}));

router.get('/meta', asyncH(async (_req, res) => {
  res.json({ statuses: S.ALL.map((s) => ({ status: s, label: S.LABELS[s] })), reasons: shipmentsSvc.REASONS,
    couriers: await db.query('SELECT code, name, kind, integration_mode FROM courier_partners WHERE is_active = 1'),
    agents: await db.query('SELECT da.agent_code, u.full_name, da.availability FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE u.is_active = 1 ORDER BY u.full_name'),
    returnLabels: returnsSvc.LABELS, returnFlow: returnsSvc.FLOW });
}));

module.exports = router;
