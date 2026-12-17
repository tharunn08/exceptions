'use strict';
/**
 * Driver assignment, agent workflow, GPS ingestion, failed attempts / NDR, proof of delivery.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db');
const S = require('../domain/status');
const shipments = require('./shipments');
const eta = require('./eta');
const { notify, audit } = require('./notify');
const { rt } = require('../realtime');
const { badRequest, conflict, forbidden, notFound, randomToken, toMysql } = require('../lib/util');

async function activeLoad(t, agentId) {
  const r = await t.one(`SELECT COUNT(*) AS n FROM driver_assignments WHERE agent_user_id = ? AND status IN ('OFFERED','ACCEPTED')`, [agentId]);
  return r.n;
}

async function assign({ shipmentNumber, agentUserId, actor, reason, replace = false }) {
  const dispatch = require('./dispatch');
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    if (!dispatch.PRE_PICKUP.includes(sh.status) && sh.status !== 'DRIVER_ASSIGNED') throw conflict('Only shipments that have not been picked up can be assigned. Use handover for picked-up packages.');
    if (sh.fulfilment_mode === 'COURIER') throw conflict('This shipment is handled by an external courier');
    const current = await t.one("SELECT * FROM driver_assignments WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED') FOR UPDATE", [sh.id]);
    if (current && !replace) throw conflict('This shipment already has an active assignment');
    if (current) {
      if (!reason || reason.trim().length < 3) throw badRequest('Give a reason for changing the assigned agent', { reason: 'Required' });
      if (current.agent_user_id === Number(agentUserId)) throw badRequest('That agent is already assigned');
      await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = ?, completed_at = UTC_TIMESTAMP() WHERE id = ?", [`MANUAL OVERRIDE: ${reason}`.slice(0, 255), current.id]);
      await t.query('UPDATE shipments SET current_agent_user_id = NULL WHERE id = ?', [sh.id]);
      await notify(t, { audience: 'AGENT', userId: current.agent_user_id, type: 'ASSIGNMENT_CANCELLED', title: `Assignment changed · ${sh.shipment_number}`, body: 'Operations reassigned this shipment to another agent.', link: '/agent/' });
      if (sh.status === 'DRIVER_ASSIGNED') {
        await t.query("UPDATE shipments SET status = 'READY_FOR_DISPATCH' WHERE id = ?", [sh.id]);
        await shipments.addEvent(t, sh, { from: 'DRIVER_ASSIGNED', to: 'READY_FOR_DISPATCH', source: 'ADMIN', actorId: actor.id, customerVisible: false, description: 'Agent changed by operations; waiting for the new agent to accept.' });
      }
      t.after(() => rt.toUser(current.agent_user_id, 'assignment:update', { shipmentNumber: sh.shipment_number }));
    }
    const agent = await t.one(`SELECT da.*, u.full_name, u.is_active FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.user_id = ? FOR UPDATE`, [agentUserId]);
    if (!agent || !agent.is_active) throw notFound('Delivery agent not found');
    if (agent.availability === 'OFF_DUTY') throw conflict(`${agent.full_name} is off duty`);
    if (await activeLoad(t, agent.user_id) >= agent.max_active_shipments) throw conflict(`${agent.full_name} already has the maximum number of active shipments`);
    let res;
    const decId = await dispatch.decision(t, { shipmentId: sh.id, mode: 'MANUAL', outcome: 'ASSIGNED', agentUserId: agent.user_id, actorId: actor.id,
      explanation: `Manually assigned by ${actor.full_name || 'operations'} to ${agent.full_name} (${agent.agent_code})${reason ? `: ${reason}` : ''}.` });
    try {
      res = await t.query("INSERT INTO driver_assignments (shipment_id, agent_user_id, assigned_by, assigned_mode, decision_id) VALUES (?,?,?, 'MANUAL', ?)", [sh.id, agent.user_id, actor.id, decId]);
      await dispatch.cancelJobs(t, sh.id, `Manually assigned by ${actor.full_name || 'operations'}`);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') throw conflict('This shipment already has an active assignment');
      throw e;
    }
    await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'ADMIN', actorId: actor.id, customerVisible: false,
      description: `Assignment offered to ${agent.full_name} (${agent.agent_code}); awaiting acceptance.` });
    await notify(t, { audience: 'AGENT', userId: agent.user_id, type: 'NEW_ASSIGNMENT', title: `New assignment ${sh.shipment_number}`,
      body: `Pickup at ${sh.pickup_name}. Deliver to ${sh.dest_city} ${sh.dest_pincode}. Accept or reject in your dashboard.`, link: '/agent/', shipmentId: sh.id, orderId: sh.order_id });
    await audit(t, { actor, action: current ? 'ASSIGNMENT_OVERRIDDEN' : 'ASSIGNMENT_OFFERED', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { agent: agent.agent_code, reason, previousAgent: current ? current.agent_user_id : null } });
    t.after(() => { rt.toUser(agent.user_id, 'assignment:new', { shipmentNumber: sh.shipment_number }); rt.toOps('shipment:update', { shipmentNumber: sh.shipment_number }); });
    return { assignmentId: res.insertId };
  });
}

async function respond({ assignmentId, agent, accept, reason }) {
  return db.tx(async (t) => {
    const a = await t.one('SELECT * FROM driver_assignments WHERE id = ? FOR UPDATE', [assignmentId]);
    if (!a || a.agent_user_id !== agent.id) throw notFound('Assignment not found');
    if (a.status !== 'OFFERED') throw conflict('This assignment is no longer awaiting a response');
    const sh = await shipments.lockById(t, a.shipment_id);
    if (accept) {
      await t.query("UPDATE driver_assignments SET status = 'ACCEPTED', responded_at = UTC_TIMESTAMP() WHERE id = ?", [a.id]);
      await t.query('UPDATE shipments SET current_agent_user_id = ? WHERE id = ?', [agent.id, sh.id]);
      await t.query("UPDATE delivery_agents SET availability = 'BUSY' WHERE user_id = ? AND availability = 'AVAILABLE'", [agent.id]);
      const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
      if (fresh.status === 'READY_FOR_DISPATCH') await shipments.transition(t, fresh, 'DRIVER_ASSIGNED', { actor: agent, source: 'AGENT' });
      else {
        // Early acceptance reserves the agent; pickup starts only once the package is ready for dispatch
        await shipments.addEvent(t, fresh, { to: fresh.status, type: 'ASSIGNMENT', source: 'AGENT', actorId: agent.id, customerVisible: false, description: `${agent.full_name} accepted in advance; pickup starts when the package is ready for dispatch.` });
      }
    } else {
      if (!reason) throw badRequest('Please give a reason for rejecting');
      await t.query("UPDATE driver_assignments SET status = 'REJECTED', reject_reason = ?, responded_at = UTC_TIMESTAMP() WHERE id = ?", [reason.slice(0, 255), a.id]);
      await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'AGENT', actorId: agent.id, customerVisible: false, description: `Assignment rejected by agent: ${reason}` });
      await require('./dispatch').enqueue(t, sh.id, 'REJECTED', { exclude: [agent.id] });
      await notify(t, { audience: 'ADMIN', type: 'ASSIGNMENT_REJECTED', title: `Assignment rejected · ${sh.shipment_number}`, body: `${agent.full_name}: ${reason}. Auto-dispatch is finding another agent.`, link: `/admin/#/shipments/${sh.shipment_number}`, shipmentId: sh.id });
    }
    await audit(t, { actor: agent, action: accept ? 'ASSIGNMENT_ACCEPTED' : 'ASSIGNMENT_REJECTED', entityType: 'SHIPMENT', entityRef: sh.shipment_number });
    t.after(() => rt.toOps('shipment:update', { shipmentNumber: sh.shipment_number }));
    return { ok: true };
  });
}

async function unassign({ shipmentNumber, actor, note, requeue = true }) {
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    const a = await t.one("SELECT * FROM driver_assignments WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED') FOR UPDATE", [sh.id]);
    if (!a) throw conflict('No active assignment to cancel');
    if (S.rank(sh.status) >= S.rank('PICKED_UP') || S.WITH_AGENT.includes(sh.status)) throw conflict('The agent already has the package; use the NDR / RTO workflow instead');
    await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = ?, completed_at = UTC_TIMESTAMP() WHERE id = ?", [`WITHDRAWN: ${note || 'by operations'}`.slice(0, 255), a.id]);
    if (sh.status === 'DRIVER_ASSIGNED') {
      await shipments.transition(t, sh, 'READY_FOR_DISPATCH', { actor, source: 'ADMIN', note: note || 'Agent unassigned', customerVisible: false, skipNotify: true });
    } else {
      await t.query('UPDATE shipments SET current_agent_user_id = NULL WHERE id = ?', [sh.id]);
      await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'ADMIN', actorId: actor.id, customerVisible: false, description: 'Assignment withdrawn by operations' });
    }
    if (requeue) await require('./dispatch').enqueue(t, sh.id, 'MANUAL_RETRY', { exclude: [a.agent_user_id] });
    await notify(t, { audience: 'AGENT', userId: a.agent_user_id, type: 'ASSIGNMENT_CANCELLED', title: `Assignment withdrawn · ${sh.shipment_number}`, body: 'Operations has withdrawn this assignment.', link: '/agent/' });
    await audit(t, { actor, action: 'ASSIGNMENT_CANCELLED', entityType: 'SHIPMENT', entityRef: sh.shipment_number });
    t.after(() => rt.toUser(a.agent_user_id, 'assignment:update', { shipmentNumber: sh.shipment_number }));
    return { ok: true };
  });
}

async function requireAgentShipment(t, shipmentNumber, agent) {
  const sh = await shipments.lockByNumber(t, shipmentNumber);
  if (sh.current_agent_user_id !== agent.id) throw forbidden('This shipment is not assigned to you');
  return sh;
}

const AGENT_STATUS_TARGETS = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED'];

async function agentStatus({ shipmentNumber, agent, status, reasonCode, note, lat, lng }) {
  if (!AGENT_STATUS_TARGETS.includes(status)) throw badRequest('Agents can only set Picked Up, In Transit, Out for Delivery or Delayed here');
  return db.tx(async (t) => {
    const sh = await requireAgentShipment(t, shipmentNumber, agent);
    if (['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(sh.status)) {
      throw conflict('After a failed attempt, operations decides the next step (re-attempt, reassign or RTO) based on the customer’s response');
    }
    const updated = await shipments.transition(t, sh, status, { actor: agent, source: 'AGENT', reasonCode, note, lat, lng });
    await audit(t, { actor: agent, action: `AGENT_${status}`, entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { reasonCode, note } });
    return updated;
  });
}

async function failedAttempt({ shipmentNumber, agent, reasonCode, note, lat, lng }) {
  if (!shipments.REASONS[reasonCode]) throw badRequest('Choose a failure reason');
  if (reasonCode === 'OTHER' && !note) throw badRequest('Describe the reason');
  return db.tx(async (t) => {
    const sh = await requireAgentShipment(t, shipmentNumber, agent);
    if (sh.status !== 'OUT_FOR_DELIVERY') throw conflict('A delivery attempt can only be recorded while Out for Delivery');
    const attemptNo = sh.attempt_count + 1;
    await t.query(`INSERT INTO delivery_attempts (shipment_id, attempt_no, agent_user_id, outcome, reason_code, reason_note, lat, lng, ndr_status)
                   VALUES (?,?,?, 'FAILED', ?,?,?,?, 'AWAITING_CUSTOMER')`, [sh.id, attemptNo, agent.id, reasonCode, note || null, lat ?? null, lng ?? null]);
    await t.query('UPDATE shipments SET attempt_count = ? WHERE id = ?', [attemptNo, sh.id]);
    const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
    let updated = await shipments.transition(t, fresh, 'DELIVERY_ATTEMPTED', { actor: agent, source: 'AGENT', reasonCode, note: `Attempt ${attemptNo}${note ? ` — ${note}` : ''}`, lat, lng });
    await t.query(`INSERT IGNORE INTO delay_alerts (shipment_id, alert_type, message, severity) VALUES (?, 'FAILED_ATTEMPT', ?, 'CRITICAL')`,
      [sh.id, `Attempt ${attemptNo} failed: ${shipments.REASONS[reasonCode]}`]);
    if (attemptNo >= config.rules.maxDeliveryAttempts) {
      const f2 = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
      updated = await shipments.transition(t, f2, 'FAILED_DELIVERY', { actor: agent, source: 'SYSTEM', reasonCode, note: `Maximum ${config.rules.maxDeliveryAttempts} attempts reached` });
    }
    return { attemptNo, status: updated.status };
  });
}

/** Customer response to an NDR (failed delivery). */
async function ndrResponse({ shipmentNumber, customer, response, note, date }) {
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    const order = await t.one('SELECT * FROM orders WHERE id = ?', [sh.order_id]);
    if (order.customer_user_id !== customer.id) throw forbidden();
    const att = await t.one("SELECT * FROM delivery_attempts WHERE shipment_id = ? AND ndr_status = 'AWAITING_CUSTOMER' ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE", [sh.id]);
    if (!att) throw conflict('There is no failed delivery awaiting your response');
    await t.query("UPDATE delivery_attempts SET ndr_status = 'CUSTOMER_RESPONDED', customer_response = ?, customer_response_note = ?, customer_responded_at = UTC_TIMESTAMP() WHERE id = ?",
      [response, (note || '').slice(0, 500) || null, att.id]);
    await shipments.addEvent(t, sh, { to: sh.status, type: 'CUSTOMER_REQUEST', source: 'CUSTOMER', actorId: customer.id,
      description: `Customer responded to failed delivery: ${response.replace(/_/g, ' ').toLowerCase()}${date ? ` (${date})` : ''}${note ? ` — ${note}` : ''}` });
    await notify(t, { audience: 'ADMIN', type: 'NDR_RESPONSE', title: `NDR response · ${sh.shipment_number}`, body: `Customer chose ${response.replace(/_/g, ' ').toLowerCase()}. Action needed.`, link: `/admin/#/shipments/${sh.shipment_number}`, shipmentId: sh.id });
    if (sh.current_agent_user_id) {
      await notify(t, { audience: 'AGENT', userId: sh.current_agent_user_id, type: 'NDR_RESPONSE', title: `Customer responded · ${sh.shipment_number}`, body: `Customer chose ${response.replace(/_/g, ' ').toLowerCase()}. Wait for operations approval before retrying.`, link: '/agent/' });
    }
    return { ok: true };
  });
}

/** Ops decision on an NDR. action: REATTEMPT | REASSIGN | RTO | MARK_FAILED */
async function ndrAction({ shipmentNumber, actor, action, note, scheduledDate }) {
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    if (!['DELIVERY_ATTEMPTED', 'FAILED_DELIVERY'].includes(sh.status)) throw conflict('NDR actions apply only after a failed delivery');
    const att = await t.one('SELECT * FROM delivery_attempts WHERE shipment_id = ? ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE', [sh.id]);
    if (att) await t.query("UPDATE delivery_attempts SET ndr_status = 'ADMIN_ACTIONED', admin_action = ?, admin_actioned_at = UTC_TIMESTAMP() WHERE id = ?", [action, att.id]);
    if (scheduledDate) await t.query('UPDATE shipments SET scheduled_date = ? WHERE id = ?', [scheduledDate, sh.id]);
    const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
    let out;
    if (action === 'REATTEMPT') {
      if (!fresh.current_agent_user_id) throw conflict('No agent holds this package; use Reassign');
      out = await shipments.transition(t, fresh, 'OUT_FOR_DELIVERY', { actor, source: 'ADMIN', note: note || `Re-attempt approved${scheduledDate ? ` for ${scheduledDate}` : ''}` });
    } else if (action === 'REASSIGN') {
      let s2 = fresh;
      if (s2.status === 'DELIVERY_ATTEMPTED') s2 = await shipments.transition(t, s2, 'FAILED_DELIVERY', { actor, source: 'ADMIN', note: note || 'Reassigning to another agent', skipNotify: true });
      const prevAgent = fresh.current_agent_user_id;
      out = await shipments.transition(t, await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]), 'READY_FOR_DISPATCH', { actor, source: 'ADMIN', note: 'Returned to hub for reassignment' });
      await require('./dispatch').enqueue(t, sh.id, 'FAILED_DELIVERY', { exclude: prevAgent ? [prevAgent] : [] });
    } else if (action === 'RTO') {
      out = await shipments.transition(t, fresh, 'RETURNING_TO_ORIGIN', { actor, source: 'ADMIN', note: note || 'Return to origin after failed delivery' });
    } else if (action === 'MARK_FAILED') {
      if (fresh.status === 'FAILED_DELIVERY') throw conflict('Already marked failed');
      out = await shipments.transition(t, fresh, 'FAILED_DELIVERY', { actor, source: 'ADMIN', note: note || 'Marked failed by operations' });
    } else throw badRequest('Unknown NDR action');
    await t.query("UPDATE delay_alerts SET status = 'RESOLVED', resolved_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND alert_type = 'FAILED_ATTEMPT' AND status <> 'RESOLVED'", [sh.id]);
    await audit(t, { actor, action: `NDR_${action}`, entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { note, scheduledDate } });
    return out;
  });
}

/** GPS ping from an agent. Rejected when the agent has nothing active → tracking stops after delivery. */
async function recordLocation({ agent, lat, lng, accuracy, speed, source, recordedAt }) {
  const when = recordedAt ? new Date(recordedAt) : new Date();
  if (Number.isNaN(when.getTime()) || when > new Date(Date.now() + 60000) || when < new Date(Date.now() - 6 * 3600000)) throw badRequest('Invalid location timestamp');
  return db.tx(async (t) => {
    const active = await t.query(`SELECT id, order_id, shipment_number FROM shipments WHERE current_agent_user_id = ? AND status IN (${S.TRACKABLE.map(() => '?').join(',')})`, [agent.id, ...S.TRACKABLE]);
    if (!active.length) throw conflict('Location sharing is off: you have no active deliveries');
    for (const s of active) {
      await t.query('INSERT INTO driver_locations (agent_user_id, shipment_id, lat, lng, accuracy_m, speed_mps, source, recorded_at) VALUES (?,?,?,?,?,?,?,?)',
        [agent.id, s.id, lat, lng, accuracy != null ? Math.round(accuracy) : null, speed ?? null, source, toMysql(when)]);
    }
    await t.query(`UPDATE delivery_agents SET last_lat = ?, last_lng = ?, last_location_at = ?, last_location_source = ? WHERE user_id = ?
                   AND (last_location_at IS NULL OR last_location_at <= ?)`, [lat, lng, toMysql(when), source, agent.id, toMysql(when)]);
    await t.query("UPDATE delay_alerts SET status = 'RESOLVED', resolved_at = UTC_TIMESTAMP() WHERE alert_type = 'STALE_LOCATION' AND status <> 'RESOLVED' AND shipment_id IN (" + active.map(() => '?').join(',') + ')', active.map((s) => s.id));
    const etas = {};
    for (const s of active) {
      const e = await eta.refresh(t, s.id, { force: true });
      etas[s.shipment_number] = e ? { etaAt: e.eta_at, basis: e.eta_basis } : null;
    }
    const payload = { agentId: agent.public_id, lat, lng, accuracy, source, at: when.toISOString(), shipments: active.map((s) => s.shipment_number), etas };
    t.after(() => rt.location([...new Set(active.map((s) => s.order_id))], payload));
    return { accepted: true, activeShipments: active.length, etas };
  });
}

function saveDataUrlImage(dataUrl, dir) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw badRequest('Signature must be a PNG image');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 400 * 1024) throw badRequest('Signature image too large');
  if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') throw badRequest('Signature is not a valid PNG');
  const name = `sig-${randomToken(16)}.png`;
  fs.writeFileSync(path.join(dir, name), buf, { mode: 0o640 });
  return name;
}

/** Proof of delivery — requires the customer's delivery code and agent confirmation. */
async function deliver({ shipmentNumber, agent, recipientName, recipientRelation, deliveryCode, lat, lng, locationSource, codCollectedPaise, agentConfirmed, signatureDataUrl, photoFile }) {
  if (!agentConfirmed) throw badRequest('Confirm that you handed over the package');
  const dir = path.join(config.uploadsDir, 'pod');
  fs.mkdirSync(dir, { recursive: true });
  let signatureFile = null;
  try {
    return await db.tx(async (t) => {
      const sh = await requireAgentShipment(t, shipmentNumber, agent);
      if (sh.status !== 'OUT_FOR_DELIVERY') throw conflict('Proof of delivery can only be recorded while Out for Delivery');
      if (!deliveryCode || String(deliveryCode) !== sh.delivery_code) throw badRequest('Delivery code does not match. Ask the recipient for the 4-digit code shown in their order.');
      if (sh.cod_amount_paise > 0) {
        if (codCollectedPaise == null) throw badRequest('Enter the cash collected');
        if (Number(codCollectedPaise) !== sh.cod_amount_paise) throw badRequest(`Cash collected must equal the COD amount ₹${(sh.cod_amount_paise / 100).toFixed(2)}`);
      }
      if (signatureDataUrl) signatureFile = saveDataUrlImage(signatureDataUrl, dir);
      await t.query(`INSERT INTO proof_of_delivery (shipment_id, agent_user_id, recipient_name, recipient_relation, delivery_code_verified, lat, lng, location_source,
                       signature_file, photo_file, cod_collected_paise, agent_confirmed) VALUES (?,?,?,?,1,?,?,?,?,?,?,1)`,
      [sh.id, agent.id, recipientName, recipientRelation || null, lat ?? null, lng ?? null, lat != null ? (locationSource || 'DEVICE') : 'UNAVAILABLE',
        signatureFile, photoFile || null, sh.cod_amount_paise > 0 ? Number(codCollectedPaise) : null]);
      await t.query(`INSERT INTO delivery_attempts (shipment_id, attempt_no, agent_user_id, outcome, lat, lng) VALUES (?,?,?, 'DELIVERED', ?, ?)`,
        [sh.id, sh.attempt_count + 1, agent.id, lat ?? null, lng ?? null]);
      await t.query("UPDATE delivery_attempts SET ndr_status = 'CLOSED' WHERE shipment_id = ? AND ndr_status <> 'CLOSED' AND outcome = 'FAILED'", [sh.id]);
      await t.query('UPDATE shipments SET attempt_count = attempt_count + 1, cod_status = IF(cod_amount_paise > 0, \'COLLECTED\', cod_status) WHERE id = ?', [sh.id]);
      const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
      const out = await shipments.transition(t, fresh, 'DELIVERED', { actor: agent, source: 'AGENT', lat, lng, note: `Received by ${recipientName}${recipientRelation && recipientRelation !== 'SELF' ? ` (${recipientRelation.toLowerCase()})` : ''}` });
      const remaining = await t.one(`SELECT COUNT(*) AS n FROM shipments WHERE current_agent_user_id = ? AND status NOT IN ('DELIVERED','CANCELLED','RETURNED')`, [agent.id]);
      if (!remaining.n) await t.query("UPDATE delivery_agents SET availability = 'AVAILABLE' WHERE user_id = ? AND availability = 'BUSY'", [agent.id]);
      await audit(t, { actor: agent, action: 'PROOF_OF_DELIVERY', entityType: 'SHIPMENT', entityRef: sh.shipment_number,
        details: { recipientName, codCollectedPaise: sh.cod_amount_paise > 0 ? Number(codCollectedPaise) : null, hasPhoto: !!photoFile, hasSignature: !!signatureFile, locationSource } });
      return out;
    });
  } catch (e) {
    for (const f of [signatureFile, photoFile]) if (f) fs.rm(path.join(dir, f), { force: true }, () => {});
    throw e;
  }
}

module.exports = { assign, respond, unassign, agentStatus, failedAttempt, ndrResponse, ndrAction, recordLocation, deliver };
