'use strict';
/**
 * Shipment core: creation, validated status transitions, events, order roll-up.
 * All writes happen inside a caller-supplied transaction `t` (see db.tx).
 */
const config = require('../config');
const S = require('../domain/status');
const { nextNumber, badRequest, conflict, notFound, toMysql } = require('../lib/util');
const inventory = require('./inventory');
const eta = require('./eta');
const { notify } = require('./notify');
const { rt } = require('../realtime');

// Which status changes the customer is told about (in-app + external channels when configured)
const CUSTOMER_NOTIFY = {
  ORDER_CONFIRMED: ['Order confirmed', 'Your order {order} is confirmed.'],
  DRIVER_ASSIGNED: ['Delivery agent assigned', 'An agent has been assigned to shipment {shipment}.'],
  PICKED_UP: ['Package picked up', 'Shipment {shipment} has been picked up from our warehouse.'],
  IN_TRANSIT: ['In transit', 'Shipment {shipment} is on its way.'],
  OUT_FOR_DELIVERY: ['Out for delivery', 'Shipment {shipment} is out for delivery. Keep your delivery code ready.'],
  DELIVERED: ['Delivered', 'Shipment {shipment} has been delivered.'],
  DELAYED: ['Shipment delayed', 'Shipment {shipment} is delayed: {reason}'],
  DELIVERY_ATTEMPTED: ['Delivery attempt failed', 'We could not deliver shipment {shipment}: {reason}. Tell us how to proceed.'],
  FAILED_DELIVERY: ['Delivery failed', 'Delivery of shipment {shipment} could not be completed: {reason}'],
  CANCELLED: ['Shipment cancelled', 'Shipment {shipment} was cancelled.'],
  RETURNING_TO_ORIGIN: ['Returning to warehouse', 'Shipment {shipment} is being returned to our warehouse.'],
  HELD_FOR_REVIEW: ['Shipment on hold', 'Shipment {shipment} is on hold for review: {reason}'],
};
const ADMIN_NOTIFY = {
  DELAYED: 'Shipment delayed', DELIVERY_ATTEMPTED: 'Failed delivery attempt', FAILED_DELIVERY: 'Delivery failed',
  RETURNING_TO_ORIGIN: 'RTO initiated', DELIVERED: 'Delivery completed', HELD_FOR_REVIEW: 'Shipment held',
};

const REASONS = {
  RECIPIENT_UNAVAILABLE: 'Recipient unavailable',
  INCORRECT_ADDRESS: 'Incorrect or incomplete address',
  CUSTOMER_RESCHEDULE: 'Customer requested rescheduling',
  WEATHER_OPERATIONAL: 'Weather or operational delay',
  COURIER_EXCEPTION: 'Courier exception',
  VEHICLE_BREAKDOWN: 'Vehicle breakdown',
  HEAVY_LOAD: 'High shipment volume',
  CUSTOMER_REFUSED: 'Customer refused delivery',
  COD_NOT_READY: 'Cash on delivery amount not ready',
  OTHER: 'Other (documented reason)',
};

function fill(tpl, vars) { return tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] || ''); }

async function lockShipment(t, where, param) {
  const sh = await t.one(`SELECT * FROM shipments WHERE ${where} FOR UPDATE`, [param]);
  if (!sh) throw notFound('Shipment not found');
  return sh;
}
const lockByNumber = (t, number) => lockShipment(t, 'shipment_number = ?', number);
const lockById = (t, id) => lockShipment(t, 'id = ?', id);

async function addEvent(t, sh, e) {
  await t.query(
    `INSERT INTO shipment_events (shipment_id, from_status, to_status, event_type, description, reason_code, source, actor_user_id, lat, lng, is_customer_visible, occurred_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, COALESCE(?, UTC_TIMESTAMP()))`,
    [sh.id, e.from || null, e.to || sh.status, e.type || 'STATUS', String(e.description).slice(0, 500), e.reasonCode || null, e.source,
      e.actorId || null, e.lat ?? null, e.lng ?? null, e.customerVisible === false ? 0 : 1, e.occurredAt ? toMysql(e.occurredAt) : null],
  );
}

/** Create a forward shipment with one package containing the given order items. */
async function createShipment(t, order, allocations, { initialStatus = 'ORDER_PLACED', actorId = null, source = 'SYSTEM' } = {}) {
  const shipmentNumber = await nextNumber(t, 'SH');
  const packageNumber = await nextNumber(t, 'PKG');
  const codAmount = order.payment_method === 'COD' ? allocations.reduce((s, a) => s + a.unitPricePaise * a.quantity, 0) : 0;
  const promised = eta.promisedBy(new Date(), order.delivery_lat, order.delivery_lng, order.pincode);
  const code = String(Math.floor(1000 + Math.random() * 9000));
  const r = await t.query(
    `INSERT INTO shipments (shipment_number, order_id, status, pickup_name, pickup_address, pickup_lat, pickup_lng,
       dest_address_line, dest_city, dest_state, dest_pincode, dest_lat, dest_lng, dest_location_source, delivery_instructions,
       cod_amount_paise, cod_status, delivery_code, promised_by, last_event_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, UTC_TIMESTAMP())`,
    [shipmentNumber, order.id, initialStatus, config.warehouse.name, config.warehouse.address, config.warehouse.lat, config.warehouse.lng,
      [order.address_line, order.landmark].filter(Boolean).join(', '), order.city, order.state, order.pincode,
      order.delivery_lat, order.delivery_lng, order.location_source, order.delivery_instructions,
      codAmount, codAmount > 0 ? 'PENDING' : 'NOT_APPLICABLE', code, toMysql(promised)],
  );
  const shipmentId = r.insertId;
  const weight = allocations.reduce((s, a) => s + (a.weightGrams || 0) * a.quantity, 0);
  const p = await t.query('INSERT INTO shipment_packages (package_number, shipment_id, weight_grams) VALUES (?,?,?)', [packageNumber, shipmentId, weight]);
  for (const a of allocations) {
    await t.query('INSERT INTO package_items (package_id, order_item_id, quantity) VALUES (?,?,?)', [p.insertId, a.orderItemId, a.quantity]);
  }
  const sh = await t.one('SELECT * FROM shipments WHERE id = ?', [shipmentId]);
  await addEvent(t, sh, { from: null, to: initialStatus, description: S.EXPLAIN[initialStatus], source, actorId });
  await eta.refresh(t, shipmentId, { force: true });
  return sh;
}

/**
 * Validated status change. Returns the updated shipment row.
 * opts: { actor, source, reasonCode, note, lat, lng, occurredAt, customerVisible, skipNotify, meta }
 */
async function transition(t, shipmentOrId, to, opts = {}) {
  const sh = typeof shipmentOrId === 'object' ? shipmentOrId : await lockById(t, shipmentOrId);
  const source = opts.source || 'SYSTEM';
  const check = S.canTransition(sh.status, to, { preException: sh.pre_exception_status, source });
  if (!check.ok) throw conflict(check.reason, { from: sh.status, to, allowed: S.allowedTargets(sh.status, sh.pre_exception_status) });
  if (['DELAYED', 'HELD_FOR_REVIEW', 'DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(to) && !opts.reasonCode && !opts.note) {
    throw badRequest('A reason is required for this status');
  }
  const actorId = opts.actor ? opts.actor.id : null;
  const reasonText = opts.reasonCode ? (REASONS[opts.reasonCode] || opts.reasonCode) : '';
  const fullReason = [reasonText, opts.note].filter(Boolean).join(' — ');

  // Bookkeeping for exception states
  let preException = sh.pre_exception_status;
  if (to === 'DELAYED' || to === 'HELD_FOR_REVIEW') {
    if (!['DELAYED', 'HELD_FOR_REVIEW'].includes(sh.status)) preException = sh.status;
  } else if (!['DELAYED', 'HELD_FOR_REVIEW'].includes(to)) {
    preException = null;
  }
  const isDelayed = to === 'DELAYED' ? 1 : (S.TERMINAL.includes(to) ? 0 : sh.is_delayed);
  const delayReason = to === 'DELAYED' ? fullReason : (isDelayed ? sh.delay_reason : null);

  await t.query(
    `UPDATE shipments SET status = ?, pre_exception_status = ?, last_event_at = COALESCE(?, UTC_TIMESTAMP()), is_delayed = ?, delay_reason = ?,
       delivered_at = IF(? = 'DELIVERED', UTC_TIMESTAMP(), delivered_at)
     WHERE id = ?`,
    [to, preException, opts.occurredAt ? toMysql(opts.occurredAt) : null, isDelayed, delayReason, to, sh.id],
  );

  // Inventory side effects
  if (to === 'PICKED_UP' || (check.skipped && S.rank(to) >= S.rank('PICKED_UP'))) await inventory.fulfilShipment(t, sh, actorId);
  if (to === 'CANCELLED') await inventory.releaseForShipment(t, sh, actorId);
  if (to === 'RETURNED') await inventory.restockShipment(t, sh, actorId, 'RTO received back at warehouse');
  if (to === 'CANCELLED' || to === 'RETURNED') {
    await t.query("UPDATE shipments SET cod_status = IF(cod_status = 'PENDING', 'NOT_COLLECTED', cod_status) WHERE id = ?", [sh.id]);
  }
  // Assignment bookkeeping
  const releasesAgent = to === 'READY_FOR_DISPATCH' && ['DRIVER_ASSIGNED', 'FAILED_DELIVERY', 'DELAYED', 'HELD_FOR_REVIEW'].includes(sh.status) && S.rank(sh.pre_exception_status || sh.status) >= S.rank('DRIVER_ASSIGNED');
  if (['DELIVERED', 'RETURNED', 'CANCELLED'].includes(to) || releasesAgent || (to === 'READY_FOR_DISPATCH' && sh.status === 'FAILED_DELIVERY')) {
    await t.query(`UPDATE driver_assignments SET status = IF(status = 'ACCEPTED' AND ? = 'DELIVERED', 'COMPLETED', 'CANCELLED'),
                     completed_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')`, [to, sh.id]);
    if (to !== 'DELIVERED') await t.query('UPDATE shipments SET current_agent_user_id = NULL WHERE id = ?', [sh.id]);
  }
  // Resolve open inactivity / promise alerts once real progress is recorded
  await t.query("UPDATE delay_alerts SET status = 'RESOLVED', resolved_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND status <> 'RESOLVED' AND alert_type IN ('INACTIVITY','UNASSIGNED')", [sh.id]);
  if (S.TERMINAL.includes(to)) {
    await t.query("UPDATE delay_alerts SET status = 'RESOLVED', resolved_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND status <> 'RESOLVED'", [sh.id]);
  }

  const description = [S.EXPLAIN[to], opts.reasonCode ? `Reason: ${fullReason}.` : (opts.note ? `${opts.note}.` : ''), check.skipped ? '(reported by carrier)' : ''].filter(Boolean).join(' ');
  await addEvent(t, sh, {
    from: sh.status, to, description, reasonCode: opts.reasonCode, source, actorId, lat: opts.lat, lng: opts.lng,
    occurredAt: opts.occurredAt, customerVisible: opts.customerVisible,
  });

  if (S.TERMINAL.includes(to)) await require('./dispatch').cancelJobs(t, sh.id, `Shipment ${S.LABELS[to].toLowerCase()}`);

  let updated = await eta.refresh(t, sh.id, { force: true });
  const order = await recomputeOrder(t, sh.order_id);

  if (!opts.skipNotify) {
    const vars = { order: order.order_number, shipment: sh.shipment_number, reason: fullReason || 'see tracking page' };
    if (CUSTOMER_NOTIFY[to] && order.customer_user_id) {
      const [title, body] = CUSTOMER_NOTIFY[to];
      await notify(t, {
        audience: 'CUSTOMER', userId: order.customer_user_id, type: `SHIPMENT_${to}`, title, body: fill(body, vars),
        link: `/order.html?o=${encodeURIComponent(order.order_number)}`, orderId: order.id, shipmentId: sh.id, external: true,
        contact: { phone: order.customer_phone, email: order.customer_email },
      });
    }
    if (ADMIN_NOTIFY[to]) {
      await notify(t, { audience: 'ADMIN', type: `OPS_${to}`, title: `${ADMIN_NOTIFY[to]} · ${sh.shipment_number}`,
        body: fill(`${S.LABELS[to]} for {shipment} (order {order}). {reason}`, vars), link: `/admin/#/shipments/${sh.shipment_number}`, orderId: order.id, shipmentId: sh.id });
    }
  }
  t.after(() => rt.shipmentChanged(sh.order_id, { shipmentNumber: sh.shipment_number, orderNumber: order.order_number, status: to, label: S.LABELS[to] }));
  if (sh.current_agent_user_id) t.after(() => rt.toUser(sh.current_agent_user_id, 'assignment:update', { shipmentNumber: sh.shipment_number, status: to }));
  // Agent accepted while the order was still being packed → hand over automatically once it is ready
  if (to === 'READY_FOR_DISPATCH') {
    const acc = await t.one("SELECT a.agent_user_id FROM driver_assignments a WHERE a.shipment_id = ? AND a.status = 'ACCEPTED'", [sh.id]);
    if (acc) {
      const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
      if (!fresh.current_agent_user_id) await t.query('UPDATE shipments SET current_agent_user_id = ? WHERE id = ?', [acc.agent_user_id, sh.id]);
      updated = await transition(t, await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]), 'DRIVER_ASSIGNED', { source: 'SYSTEM', note: 'Pre-assigned agent notified that the package is ready for pickup' });
      return updated;
    }
  }
  // Outbound webhook for API-sourced orders
  if (order.source === 'API') {
    const outbound = require('./integrations');
    await outbound.queueOutbound(t, order, sh, to);
  }
  return { ...updated, status: to };
}

/** Roll shipment states up to an order status + payment status. */
async function recomputeOrder(t, orderId) {
  const order = await t.one('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
  const ships = await t.query("SELECT status, cod_status, cod_amount_paise FROM shipments WHERE order_id = ? AND direction = 'FORWARD'", [orderId]);
  const n = ships.length;
  const count = (pred) => ships.filter(pred).length;
  const delivered = count((s) => s.status === 'DELIVERED');
  const cancelled = count((s) => s.status === 'CANCELLED');
  const returned = count((s) => s.status === 'RETURNED');
  const exception = count((s) => ['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY', 'RETURNING_TO_ORIGIN', 'HELD_FOR_REVIEW'].includes(s.status));
  const progressed = count((s) => S.rank(s.status) > S.rank('ORDER_CONFIRMED') || ['DELAYED'].includes(s.status));
  let status;
  if (n && cancelled === n) status = 'CANCELLED';
  else if (n && delivered > 0 && delivered + cancelled === n) status = cancelled ? 'PARTIALLY_CANCELLED' : 'DELIVERED';
  else if (delivered > 0) status = 'PARTIALLY_DELIVERED';
  else if (returned > 0 && returned + cancelled === n) status = 'RETURNED';
  else if (exception > 0) status = 'EXCEPTION';
  else if (progressed > 0) status = 'IN_FULFILMENT';
  else if (ships.some((s) => s.status === 'ORDER_CONFIRMED')) status = 'CONFIRMED';
  else status = 'PLACED';

  let payment = order.payment_status;
  if (order.payment_method === 'COD') {
    const due = ships.filter((s) => s.cod_amount_paise > 0);
    const collected = due.filter((s) => s.cod_status === 'COLLECTED').length;
    const open = due.filter((s) => s.cod_status === 'PENDING').length;
    if (due.length && collected === due.length) payment = 'COD_COLLECTED';
    else if (collected > 0) payment = 'COD_PARTIALLY_COLLECTED';
    else if (open === 0) payment = 'VOID';
    else payment = 'COD_PENDING';
  }
  if (status !== order.status || payment !== order.payment_status) {
    await t.query('UPDATE orders SET status = ?, payment_status = ? WHERE id = ?', [status, payment, orderId]);
  }
  return { ...order, status, payment_status: payment };
}

module.exports = { createShipment, transition, recomputeOrder, addEvent, lockByNumber, lockById, REASONS };
