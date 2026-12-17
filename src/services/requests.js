'use strict';
/**
 * Customer self-service requests: ADDRESS_CHANGE, RESCHEDULE, CANCELLATION, INSTRUCTIONS, REATTEMPT.
 * Lifecycle: REQUESTED → APPROVED / REJECTED → COMPLETED. Every step is recorded.
 * Address changes after the dispatch restriction point (Ready for Dispatch) need ops review,
 * and for courier shipments additionally a recorded courier confirmation before COMPLETED.
 */
const db = require('../db');
const S = require('../domain/status');
const shipments = require('./shipments');
const eta = require('./eta');
const { notify, audit } = require('./notify');
const { nextNumber, badRequest, conflict, forbidden, notFound } = require('../lib/util');
const { validate, patterns } = require('../lib/validate');

const ADDRESS_LOCK_FROM = 'READY_FOR_DISPATCH';
const addressEditable = (s) => S.PRE_DISPATCH.includes(s);

async function loadOrderShipments(t, orderNumber, customer) {
  const order = await t.one('SELECT * FROM orders WHERE order_number = ? FOR UPDATE', [orderNumber]);
  if (!order) throw notFound('Order not found');
  if (customer && order.customer_user_id !== customer.id) throw forbidden();
  const ships = await t.query("SELECT * FROM shipments WHERE order_id = ? AND direction = 'FORWARD' ORDER BY id FOR UPDATE", [order.id]);
  return { order, ships };
}

async function record(t, { order, shipment, customer, type, payload, status, review, courier, note }) {
  const number = await nextNumber(t, 'REQ');
  await t.query(`INSERT INTO customer_requests (request_number, order_id, shipment_id, requested_by, request_type, status, payload, requires_admin_review, courier_confirmation, resolution_note,
                   resolved_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?, IF(? IN ('APPROVED','REJECTED','COMPLETED'), UTC_TIMESTAMP(), NULL), IF(? = 'COMPLETED', UTC_TIMESTAMP(), NULL))`,
  [number, order.id, shipment ? shipment.id : null, customer ? customer.id : null, type, status, JSON.stringify(payload), review ? 1 : 0, courier || 'NOT_REQUIRED', note || null, status, status]);
  return number;
}

async function applyAddress(t, order, targetShips, a, actor) {
  await t.query(`UPDATE orders SET address_line = ?, landmark = ?, city = ?, state = ?, pincode = ?, delivery_lat = ?, delivery_lng = ?, location_source = ?,
                   location_confirmed_at = IF(? IS NULL, NULL, UTC_TIMESTAMP()) WHERE id = ?`,
  [a.line, a.landmark || null, a.city, a.state, a.pincode, a.lat ?? null, a.lng ?? null, a.lat != null ? (a.locationSource || 'MAP_PIN') : 'MANUAL', a.lat ?? null, order.id]);
  for (const sh of targetShips) {
    await t.query(`UPDATE shipments SET dest_address_line = ?, dest_city = ?, dest_state = ?, dest_pincode = ?, dest_lat = ?, dest_lng = ?, dest_location_source = ? WHERE id = ?`,
      [[a.line, a.landmark].filter(Boolean).join(', '), a.city, a.state, a.pincode, a.lat ?? null, a.lng ?? null, a.lat != null ? (a.locationSource || 'MAP_PIN') : 'MANUAL', sh.id]);
    await shipments.addEvent(t, sh, { to: sh.status, type: 'CUSTOMER_REQUEST', source: actor && actor.role !== 'CUSTOMER' ? 'ADMIN' : 'CUSTOMER', actorId: actor ? actor.id : null,
      description: `Delivery address updated to ${a.city} ${a.pincode}.` });
    await eta.refresh(t, sh.id, { force: true });
    // An offer not yet accepted was scored for the old address: withdraw and re-dispatch
    const offer = await t.one("SELECT id, agent_user_id FROM driver_assignments WHERE shipment_id = ? AND status = 'OFFERED'", [sh.id]);
    if (offer && require('./dispatch').PRE_PICKUP.includes(sh.status)) {
      await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = 'ADDRESS_CHANGED: re-scored for new address', completed_at = UTC_TIMESTAMP() WHERE id = ?", [offer.id]);
      await notify(t, { audience: 'AGENT', userId: offer.agent_user_id, type: 'ASSIGNMENT_CANCELLED', title: `Offer withdrawn · ${sh.shipment_number}`, body: 'The delivery address changed, so the job is being re-dispatched.', link: '/agent/' });
      await require('./dispatch').enqueue(t, sh.id, 'ADDRESS_CHANGED');
    }
    if (sh.current_agent_user_id) {
      await notify(t, { audience: 'AGENT', userId: sh.current_agent_user_id, type: 'ADDRESS_CHANGED', title: `Address changed · ${sh.shipment_number}`, body: `New address: ${a.line}, ${a.city} ${a.pincode}`, link: '/agent/' });
    }
  }
}

const addressSchema = {
  line: { type: 'string', required: true, min: 5, max: 255, label: 'Address' },
  landmark: { type: 'string', max: 120 },
  city: { type: 'string', required: true, min: 2, max: 80, label: 'City' },
  state: { type: 'string', required: true, min: 2, max: 80, label: 'State' },
  pincode: { type: 'string', required: true, pattern: patterns.pincode, message: 'Enter a valid 6-digit PIN code', label: 'PIN code' },
  lat: { type: 'number', min: -90, max: 90 }, lng: { type: 'number', min: -180, max: 180 },
  locationSource: { type: 'enum', enum: ['GPS', 'MAP_PIN', 'MANUAL'] },
};

async function create({ orderNumber, customer, type, shipmentNumber, payload }) {
  return db.tx(async (t) => {
    const { order, ships } = await loadOrderShipments(t, orderNumber, customer);
    const target = shipmentNumber ? ships.filter((s) => s.shipment_number === shipmentNumber) : ships.filter((s) => !S.TERMINAL.includes(s.status));
    if (shipmentNumber && !target.length) throw notFound('Shipment not found in this order');
    if (!target.length) throw conflict('There are no open shipments on this order');
    const shipment = target.length === 1 ? target[0] : null;
    let result;

    if (type === 'ADDRESS_CHANGE') {
      const a = validate(payload, addressSchema);
      if (target.some((s) => S.TERMINAL.includes(s.status) || ['RETURNING_TO_ORIGIN'].includes(s.status))) throw conflict('Address can no longer be changed for this shipment');
      if (target.every((s) => addressEditable(s.status))) {
        await applyAddress(t, order, target, a, customer);
        const n = await record(t, { order, shipment, customer, type, payload: a, status: 'COMPLETED', note: 'Applied automatically (before dispatch restriction point)' });
        result = { requestNumber: n, status: 'COMPLETED', message: 'Address updated.' };
      } else {
        const courier = target.some((s) => s.fulfilment_mode === 'COURIER') ? 'PENDING' : 'NOT_REQUIRED';
        const n = await record(t, { order, shipment, customer, type, payload: a, status: 'REQUESTED', review: true, courier });
        result = { requestNumber: n, status: 'REQUESTED', message: `Your shipment has passed the ${S.LABELS[ADDRESS_LOCK_FROM]} stage, so the change needs review by our team${courier === 'PENDING' ? ' and confirmation from the courier' : ''}. Your address is NOT changed yet.` };
      }
    } else if (type === 'RESCHEDULE') {
      const p = validate(payload, { date: { type: 'date', required: true, label: 'Date' }, slot: { type: 'enum', enum: ['MORNING', 'AFTERNOON', 'EVENING'], default: 'AFTERNOON' }, note: { type: 'string', max: 300 } });
      const d = new Date(`${p.date}T00:00:00Z`);
      const today = new Date(); today.setUTCHours(0, 0, 0, 0);
      if (d <= today || d > new Date(today.getTime() + 7 * 86400000)) throw badRequest('Choose a date within the next 7 days');
      if (target.some((s) => S.TERMINAL.includes(s.status) || s.status === 'RETURNING_TO_ORIGIN')) throw conflict('This shipment can no longer be rescheduled');
      const n = await record(t, { order, shipment, customer, type, payload: p, status: 'REQUESTED', review: true });
      result = { requestNumber: n, status: 'REQUESTED', message: 'Reschedule request sent. We will confirm the new date.' };
    } else if (type === 'CANCELLATION') {
      const p = validate(payload || {}, { reason: { type: 'string', required: true, min: 3, max: 300, label: 'Reason' } });
      if (target.every((s) => S.CANCELLABLE_DIRECT.includes(s.status))) {
        for (const s of target) await shipments.transition(t, s, 'CANCELLED', { actor: customer, source: 'CUSTOMER', note: `Cancelled by customer: ${p.reason}` });
        const n = await record(t, { order, shipment, customer, type, payload: p, status: 'COMPLETED', note: 'Cancelled before dispatch; reserved stock released' });
        result = { requestNumber: n, status: 'COMPLETED', message: 'Cancelled. Nothing will be shipped for the cancelled items.' };
      } else if (target.every((s) => s.status === 'DRIVER_ASSIGNED' || S.CANCELLABLE_DIRECT.includes(s.status))) {
        const n = await record(t, { order, shipment, customer, type, payload: p, status: 'REQUESTED', review: true });
        result = { requestNumber: n, status: 'REQUESTED', message: 'A delivery agent is already assigned, so our team will review your cancellation.' };
      } else {
        const n = await record(t, { order, shipment, customer, type, payload: p, status: 'REJECTED', note: 'Shipment already dispatched. You can refuse delivery or request a return after delivery.' });
        result = { requestNumber: n, status: 'REJECTED', message: 'The shipment has already left our warehouse and can no longer be cancelled. You can refuse delivery or request a return once delivered.' };
      }
    } else if (type === 'INSTRUCTIONS') {
      const p = validate(payload, { instructions: { type: 'string', required: true, min: 2, max: 300, label: 'Instructions' } });
      const open = target.filter((s) => !S.TERMINAL.includes(s.status));
      for (const s of open) {
        await t.query('UPDATE shipments SET delivery_instructions = ? WHERE id = ?', [p.instructions, s.id]);
        await shipments.addEvent(t, s, { to: s.status, type: 'CUSTOMER_REQUEST', source: 'CUSTOMER', actorId: customer.id, description: 'Delivery instructions updated.' });
        if (s.current_agent_user_id) await notify(t, { audience: 'AGENT', userId: s.current_agent_user_id, type: 'INSTRUCTIONS', title: `New instructions · ${s.shipment_number}`, body: p.instructions, link: '/agent/' });
      }
      await t.query('UPDATE orders SET delivery_instructions = ? WHERE id = ?', [p.instructions, order.id]);
      const n = await record(t, { order, shipment, customer, type, payload: p, status: 'COMPLETED' });
      result = { requestNumber: n, status: 'COMPLETED', message: 'Instructions saved and shared with the delivery agent.' };
    } else if (type === 'REATTEMPT') {
      if (!shipment || !['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(shipment.status)) throw conflict('A re-attempt can only be requested after a failed delivery');
      const p = validate(payload || {}, { note: { type: 'string', max: 300 } });
      const n = await record(t, { order, shipment, customer, type, payload: p, status: 'REQUESTED', review: true });
      result = { requestNumber: n, status: 'REQUESTED', message: 'Re-attempt requested. Operations will schedule it.' };
    } else {
      throw badRequest('Unknown request type');
    }
    if (result.status === 'REQUESTED') {
      await notify(t, { audience: 'ADMIN', type: 'CUSTOMER_REQUEST', title: `${type.replace('_', ' ')} request · ${order.order_number}`, body: `Request ${result.requestNumber} needs review.`, link: '/admin/#/exceptions' });
    }
    await audit(t, { actor: customer, action: `REQUEST_${type}`, entityType: 'ORDER', entityRef: order.order_number, details: { request: result.requestNumber, status: result.status } });
    return result;
  });
}

/** Ops decision on a REQUESTED item. decision: APPROVE | REJECT */
async function decide({ requestNumber, actor, decision, note }) {
  return db.tx(async (t) => {
    const r = await t.one('SELECT * FROM customer_requests WHERE request_number = ? FOR UPDATE', [requestNumber]);
    if (!r) throw notFound('Request not found');
    if (r.status !== 'REQUESTED') throw conflict(`Request is already ${r.status.toLowerCase()}`);
    const order = await t.one('SELECT * FROM orders WHERE id = ? FOR UPDATE', [r.order_id]);
    const ships = r.shipment_id
      ? await t.query('SELECT * FROM shipments WHERE id = ? FOR UPDATE', [r.shipment_id])
      : await t.query("SELECT * FROM shipments WHERE order_id = ? AND direction='FORWARD' AND status NOT IN ('DELIVERED','CANCELLED','RETURNED') FOR UPDATE", [r.order_id]);
    const payload = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
    let status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    let msg = note || null;
    if (decision === 'APPROVE') {
      if (r.request_type === 'ADDRESS_CHANGE') {
        if (ships.some((s) => S.TERMINAL.includes(s.status))) throw conflict('Shipment already completed; address can no longer change');
        if (r.courier_confirmation === 'PENDING') {
          msg = msg || 'Approved internally; waiting for courier confirmation before the address is changed.';
        } else {
          await applyAddress(t, order, ships, payload, actor);
          status = 'COMPLETED';
        }
      } else if (r.request_type === 'RESCHEDULE') {
        for (const s of ships) {
          await t.query('UPDATE shipments SET scheduled_date = ? WHERE id = ?', [payload.date, s.id]);
          await shipments.addEvent(t, s, { to: s.status, type: 'CUSTOMER_REQUEST', source: 'ADMIN', actorId: actor.id, description: `Delivery rescheduled to ${payload.date} (${payload.slot.toLowerCase()}).` });
          await eta.refresh(t, s.id, { force: true });
          if (s.current_agent_user_id) await notify(t, { audience: 'AGENT', userId: s.current_agent_user_id, type: 'RESCHEDULED', title: `Rescheduled · ${s.shipment_number}`, body: `New delivery date ${payload.date}`, link: '/agent/' });
        }
        status = 'COMPLETED';
      } else if (r.request_type === 'CANCELLATION') {
        for (const s of ships) {
          if (s.status === 'DRIVER_ASSIGNED' || S.CANCELLABLE_DIRECT.includes(s.status)) {
            await shipments.transition(t, s, 'CANCELLED', { actor, source: 'ADMIN', note: `Customer cancellation approved: ${payload.reason}` });
          } else throw conflict(`Shipment ${s.shipment_number} has already been picked up and cannot be cancelled`);
        }
        status = 'COMPLETED';
      } else if (r.request_type === 'REATTEMPT') {
        for (const s of ships) {
          if (!['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(s.status)) continue;
          await t.query("UPDATE delivery_attempts SET ndr_status = 'ADMIN_ACTIONED', admin_action = 'REATTEMPT', admin_actioned_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND ndr_status IN ('AWAITING_CUSTOMER','CUSTOMER_RESPONDED')", [s.id]);
          if (s.current_agent_user_id) await shipments.transition(t, s, 'OUT_FOR_DELIVERY', { actor, source: 'ADMIN', note: 'Re-attempt approved' });
          else await shipments.transition(t, s, s.status === 'DELIVERY_ATTEMPTED' ? 'FAILED_DELIVERY' : 'READY_FOR_DISPATCH', { actor, source: 'ADMIN', note: 'Re-attempt approved; reassigning' });
        }
        status = 'COMPLETED';
      }
    }
    await t.query('UPDATE customer_requests SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = UTC_TIMESTAMP(), completed_at = IF(? = \'COMPLETED\', UTC_TIMESTAMP(), NULL) WHERE id = ?',
      [status, msg, actor.id, status, r.id]);
    if (order.customer_user_id) {
      await notify(t, { audience: 'CUSTOMER', userId: order.customer_user_id, type: 'REQUEST_UPDATE',
        title: `Request ${requestNumber}: ${status.toLowerCase()}`, body: `${r.request_type.replace('_', ' ').toLowerCase()} — ${msg || (status === 'COMPLETED' ? 'done' : status.toLowerCase())}`,
        link: `/order.html?o=${order.order_number}`, orderId: order.id, external: true, contact: { phone: order.customer_phone, email: order.customer_email } });
    }
    await audit(t, { actor, action: `REQUEST_${decision}`, entityType: 'REQUEST', entityRef: requestNumber, details: { status, note } });
    return { status };
  });
}

/** Record courier confirmation for an approved courier address change, then apply it. */
async function courierConfirm({ requestNumber, actor, reference }) {
  return db.tx(async (t) => {
    const r = await t.one('SELECT * FROM customer_requests WHERE request_number = ? FOR UPDATE', [requestNumber]);
    if (!r || r.request_type !== 'ADDRESS_CHANGE') throw notFound('Request not found');
    if (r.status !== 'APPROVED' || r.courier_confirmation !== 'PENDING') throw conflict('Request is not awaiting courier confirmation');
    if (!reference) throw badRequest('Enter the courier confirmation reference');
    const order = await t.one('SELECT * FROM orders WHERE id = ? FOR UPDATE', [r.order_id]);
    const ships = r.shipment_id ? await t.query('SELECT * FROM shipments WHERE id = ?', [r.shipment_id])
      : await t.query("SELECT * FROM shipments WHERE order_id = ? AND direction='FORWARD' AND status NOT IN ('DELIVERED','CANCELLED','RETURNED')", [r.order_id]);
    const payload = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
    await applyAddress(t, order, ships, payload, actor);
    await t.query("UPDATE customer_requests SET courier_confirmation = 'CONFIRMED', status = 'COMPLETED', completed_at = UTC_TIMESTAMP(), resolution_note = CONCAT(COALESCE(resolution_note,''), ' Courier ref: ', ?) WHERE id = ?", [reference.slice(0, 60), r.id]);
    await audit(t, { actor, action: 'COURIER_ADDRESS_CONFIRMED', entityType: 'REQUEST', entityRef: requestNumber, details: { reference } });
    return { status: 'COMPLETED' };
  });
}

module.exports = { create, decide, courierConfirm, addressSchema };
