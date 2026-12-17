'use strict';
/**
 * Integration hub: signed courier webhooks (idempotent, duplicate-safe, replayable),
 * courier handover, outbound status webhooks to partner businesses, health.
 */
const config = require('../config');
const db = require('../db');
const S = require('../domain/status');
const adapters = require('../integrations/adapters');
const { hmacHex, safeEqualHex, badRequest, conflict, notFound, randomToken, AppError } = require('../lib/util');
const secretbox = require('../lib/secretbox');

function secretFor(code) {
  const specific = process.env[`COURIER_${code}_WEBHOOK_SECRET`];
  return specific || config.integrations.mockCourierSecret || (config.isProd ? '' : 'local-mock-courier-secret');
}

function sign(secret, timestamp, rawBody) {
  return hmacHex(secret, `${timestamp}.${rawBody}`);
}

function verifySignature(code, rawBody, timestamp, signature) {
  const secret = secretFor(code);
  if (!secret) return { ok: false, error: 'Webhook secret not configured for this courier' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > config.integrations.webhookToleranceSeconds) return { ok: false, error: 'Timestamp outside tolerance window' };
  const expected = sign(secret, timestamp, rawBody);
  const provided = String(signature || '').replace(/^sha256=/, '');
  return safeEqualHex(expected, provided) ? { ok: true } : { ok: false, error: 'Invalid signature' };
}

/** Apply a normalised carrier event to its shipment. Used by live ingestion and by replay. */
async function applyCarrierEvent(integrationEventId, courier, ev) {
  const shipments = require('./shipments');
  return db.tx(async (t) => {
    const sh = await t.one('SELECT * FROM shipments WHERE courier_partner_id = ? AND external_tracking_number = ? FOR UPDATE', [courier.id, ev.trackingNumber]);
    if (!sh) throw new AppError(422, 'UNKNOWN_TRACKING', `No shipment with tracking number ${ev.trackingNumber} for ${courier.code}`);
    await t.query('UPDATE integration_events SET shipment_id = ?, order_id = ? WHERE id = ?', [sh.id, sh.order_id, integrationEventId]);
    await t.query(`INSERT INTO courier_tracking_events (courier_partner_id, shipment_id, integration_event_id, carrier_status, normalized_status, location_text, occurred_at)
                   VALUES (?,?,?,?,?,?,?)`, [courier.id, sh.id, integrationEventId, ev.carrierStatus, ev.internalStatus, ev.location, ev.occurredAt.toISOString().slice(0, 19).replace('T', ' ')]);
    await t.query('UPDATE shipments SET carrier_status = ?, last_carrier_update_at = UTC_TIMESTAMP() WHERE id = ?', [ev.carrierStatus, sh.id]);
    await t.query('UPDATE courier_partners SET last_event_at = UTC_TIMESTAMP() WHERE id = ?', [courier.id]);
    if (!ev.internalStatus) throw new AppError(422, 'UNMAPPED_STATUS', `Carrier status "${ev.carrierStatus}" has no internal mapping`);
    if (ev.internalStatus === sh.status) return { outcome: 'NO_CHANGE', status: sh.status };
    // Out-of-order protection: an older scan never moves a shipment backwards
    if (S.MAIN.includes(ev.internalStatus) && S.MAIN.includes(sh.status) && S.rank(ev.internalStatus) < S.rank(sh.status)) {
      return { outcome: 'STALE_IGNORED', status: sh.status };
    }
    if (ev.internalStatus === 'DELIVERY_ATTEMPTED') {
      await t.query(`INSERT INTO delivery_attempts (shipment_id, attempt_no, outcome, reason_code, reason_note, ndr_status) VALUES (?,?, 'FAILED', 'COURIER_EXCEPTION', ?, 'AWAITING_CUSTOMER')`,
        [sh.id, sh.attempt_count + 1, ev.remarks]);
      await t.query('UPDATE shipments SET attempt_count = attempt_count + 1 WHERE id = ?', [sh.id]);
    }
    if (ev.internalStatus === 'DELIVERED' && sh.cod_amount_paise > 0) {
      // Courier says delivered, but COD stays PENDING until a remittance confirmation is recorded.
    }
    const fresh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
    const out = await shipments.transition(t, fresh, ev.internalStatus, {
      source: 'CARRIER', reasonCode: ev.reasonCode, note: [`${courier.name}: ${ev.carrierStatus}`, ev.location, ev.remarks].filter(Boolean).join(' · '), occurredAt: ev.occurredAt,
    });
    return { outcome: 'APPLIED', status: out.status };
  });
}

/** Inbound courier webhook. Returns { httpStatus, body }. */
async function ingestCourierWebhook({ code, rawBody, headers }) {
  const adapter = adapters.get(code);
  const courier = await db.one('SELECT * FROM courier_partners WHERE code = ? AND is_active = 1', [code]);
  if (!adapter || !courier) throw notFound('Unknown courier');
  const sig = verifySignature(code, rawBody, headers['x-timestamp'], headers['x-signature']);
  let body;
  try { body = JSON.parse(rawBody); } catch (_) { throw badRequest('Body must be JSON'); }
  let ev;
  try { ev = adapter.normalize(body); } catch (e) { throw badRequest(e.message); }

  if (!sig.ok) {
    // Log rejected attempts for monitoring, keyed separately so they never block a later valid delivery
    await db.query(`INSERT IGNORE INTO integration_events (direction, source, event_type, external_event_id, payload, signature_valid, status, error)
                    VALUES ('INBOUND', ?, 'courier.status', ?, ?, 0, 'REJECTED', ?)`, [code, `rejected:${ev.externalEventId}:${randomToken(6)}`, rawBody, sig.error]);
    throw new AppError(401, 'BAD_SIGNATURE', sig.error);
  }
  let id;
  try {
    const r = await db.query(`INSERT INTO integration_events (direction, source, event_type, external_event_id, payload, signature_valid, status, attempts)
                              VALUES ('INBOUND', ?, 'courier.status', ?, ?, 1, 'RECEIVED', 1)`, [code, ev.externalEventId, rawBody]);
    id = r.insertId;
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') {
      const prev = await db.one("SELECT id, status FROM integration_events WHERE direction='INBOUND' AND source=? AND external_event_id=?", [code, ev.externalEventId]);
      return { httpStatus: 200, body: { received: true, duplicate: true, eventId: ev.externalEventId, originalStatus: prev && prev.status } };
    }
    throw e;
  }
  return processStored(id, courier, ev);
}

async function processStored(id, courier, ev, { replay = false } = {}) {
  try {
    const res = await applyCarrierEvent(id, courier, ev);
    await db.query("UPDATE integration_events SET status = ?, error = ?, processed_at = UTC_TIMESTAMP() WHERE id = ?",
      [replay ? 'REPLAYED' : 'PROCESSED', res.outcome === 'APPLIED' ? null : res.outcome, id]);
    return { httpStatus: 200, body: { received: true, duplicate: false, outcome: res.outcome, status: res.status } };
  } catch (e) {
    await db.query("UPDATE integration_events SET status = 'FAILED', error = ?, processed_at = UTC_TIMESTAMP() WHERE id = ?", [String(e.message).slice(0, 500), id]);
    // Acknowledge receipt (so the courier does not hammer retries) but report the processing failure
    return { httpStatus: 202, body: { received: true, processed: false, error: e.message } };
  }
}

async function replay(eventId, actor) {
  const ev = await db.one('SELECT * FROM integration_events WHERE id = ?', [eventId]);
  if (!ev) throw notFound('Event not found');
  if (ev.direction !== 'INBOUND' || !['FAILED'].includes(ev.status)) throw conflict('Only failed inbound events can be replayed');
  const adapter = adapters.get(ev.source);
  const courier = await db.one('SELECT * FROM courier_partners WHERE code = ?', [ev.source]);
  if (!adapter || !courier) throw conflict('Courier adapter not available');
  const payload = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload;
  await db.query('UPDATE integration_events SET attempts = attempts + 1 WHERE id = ?', [ev.id]);
  const out = await processStored(ev.id, courier, adapter.normalize(payload), { replay: true });
  await db.query("INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_ref, details) VALUES (?,?, 'INTEGRATION_REPLAY', 'INTEGRATION_EVENT', ?, ?)",
    [actor.id, actor.role, String(ev.id), JSON.stringify(out.body)]);
  return out.body;
}

/** Hand a Ready-for-Dispatch shipment to an external courier (mock in demo). */
async function handover({ shipmentNumber, courierCode, trackingNumber, actor }) {
  const shipments = require('./shipments');
  const { audit } = require('./notify');
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    if (sh.status !== 'READY_FOR_DISPATCH') throw conflict('Only Ready for Dispatch shipments can be handed to a courier');
    const courier = await t.one("SELECT * FROM courier_partners WHERE code = ? AND kind = 'EXTERNAL' AND is_active = 1", [courierCode]);
    if (!courier) throw badRequest('Unknown courier');
    const awb = trackingNumber || `${courierCode === 'MOCK_SWIFT' ? 'SWX' : 'BHL'}${Date.now().toString().slice(-9)}${Math.floor(Math.random() * 10)}`;
    await t.query("UPDATE shipments SET fulfilment_mode = 'COURIER', courier_partner_id = ?, external_tracking_number = ? WHERE id = ?", [courier.id, awb, sh.id]);
    await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'ADMIN', actorId: actor.id, description: `Handed over to ${courier.name}. Courier tracking number ${awb}.` });
    await audit(t, { actor, action: 'COURIER_HANDOVER', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { courier: courier.code, awb } });
    return { courier: courier.code, trackingNumber: awb, integrationMode: courier.integration_mode };
  });
}

/** Admin simulator: builds a payload in the courier's own vocabulary, signs it, and pushes it through the real ingestion path. */
async function simulate({ shipmentNumber, carrierStatus }) {
  const sh = await db.one('SELECT s.*, c.code AS courier_code FROM shipments s JOIN courier_partners c ON c.id = s.courier_partner_id WHERE s.shipment_number = ?', [shipmentNumber]);
  if (!sh) throw notFound('Shipment is not with an external courier');
  const adapter = adapters.get(sh.courier_code);
  if (!adapter || adapter.live) throw conflict('Simulation is only available for mock couriers');
  const payload = adapter.samplePayload(sh.external_tracking_number, carrierStatus, `sim-${randomToken(9)}`);
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = sign(secretFor(sh.courier_code), ts, raw);
  const res = await ingestCourierWebhook({ code: sh.courier_code, rawBody: raw, headers: { 'x-timestamp': ts, 'x-signature': `sha256=${signature}` } });
  return { simulated: true, payload, signatureHeader: `sha256=${signature.slice(0, 12)}…`, result: res.body, rawForDuplicateTest: raw, timestamp: ts, signature };
}

/** Queue an outbound status webhook for API-sourced orders (delivered by the monitor with retries). */
async function queueOutbound(t, order, sh, status) {
  const endpoints = await t.query(`SELECT we.id FROM webhook_endpoints we JOIN integration_clients ic ON ic.id = we.integration_client_id
                                     WHERE ic.source_code = ? AND we.is_active = 1`, [order.external_source]);
  for (const ep of endpoints) {
    const body = { event: 'shipment.status_changed', order_reference: order.external_reference, order_number: order.order_number, shipment_number: sh.shipment_number, status, label: S.LABELS[status], at: new Date().toISOString() };
    await t.query(`INSERT INTO integration_events (direction, source, event_type, external_event_id, shipment_id, order_id, payload, status)
                   VALUES ('OUTBOUND', ?, 'shipment.status_changed', ?, ?, ?, ?, 'RECEIVED')`, [`endpoint:${ep.id}`, `${sh.shipment_number}:${status}:${Date.now()}`, sh.id, order.id, JSON.stringify(body)]);
  }
}

async function deliverOutbound() {
  const due = await db.query(`SELECT * FROM integration_events WHERE direction = 'OUTBOUND' AND status IN ('RECEIVED','FAILED') AND attempts < 5
                                AND (processed_at IS NULL OR processed_at < UTC_TIMESTAMP() - INTERVAL POW(2, attempts) MINUTE) ORDER BY id LIMIT 20`);
  for (const ev of due) {
    const epId = Number(String(ev.source).split(':')[1]);
    const ep = await db.one('SELECT * FROM webhook_endpoints WHERE id = ? AND is_active = 1', [epId]);
    if (!ep) { await db.query("UPDATE integration_events SET status = 'REJECTED', error = 'Endpoint inactive' WHERE id = ?", [ev.id]); continue; }
    const raw = typeof ev.payload === 'string' ? ev.payload : JSON.stringify(ev.payload);
    const ts = String(Math.floor(Date.now() / 1000));
    try {
      const resp = await fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': `sha256=${sign(secretbox.open(ep.secret_enc), ts, raw)}`, 'x-event-id': ev.external_event_id }, body: raw, signal: AbortSignal.timeout(8000) });
      const ok = resp.ok;
      await db.query('UPDATE integration_events SET status = ?, attempts = attempts + 1, error = ?, processed_at = UTC_TIMESTAMP() WHERE id = ?', [ok ? 'PROCESSED' : 'FAILED', ok ? null : `HTTP ${resp.status}`, ev.id]);
      await db.query('UPDATE webhook_endpoints SET last_status = ?, last_attempt_at = UTC_TIMESTAMP() WHERE id = ?', [ok ? 'OK' : `HTTP ${resp.status}`, ep.id]);
    } catch (e) {
      await db.query("UPDATE integration_events SET status = 'FAILED', attempts = attempts + 1, error = ?, processed_at = UTC_TIMESTAMP() WHERE id = ?", [String(e.message).slice(0, 200), ev.id]);
      await db.query('UPDATE webhook_endpoints SET last_status = ?, last_attempt_at = UTC_TIMESTAMP() WHERE id = ?', ['ERROR', ep.id]);
    }
  }
}

async function registerEndpoint({ sourceCode, url }) {
  if (!/^https:\/\/[^\s]+$/i.test(url || '')) throw badRequest('Webhook URL must use https://');
  const ic = await db.one('SELECT * FROM integration_clients WHERE source_code = ?', [sourceCode]);
  if (!ic) throw notFound('Integration client not found');
  const secret = `whsec_${randomToken(24)}`;
  const r = await db.query('INSERT INTO webhook_endpoints (integration_client_id, url, secret_enc) VALUES (?,?,?)', [ic.id, url, secretbox.seal(secret)]);
  return { id: r.insertId, url, signingSecret: secret, note: 'Store this signing secret now; it will not be shown again.' };
}

async function health() {
  const couriers = await db.query(`SELECT c.code, c.name, c.kind, c.integration_mode, c.last_event_at,
      (SELECT COUNT(*) FROM shipments s WHERE s.courier_partner_id = c.id AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')) AS active_shipments,
      (SELECT COUNT(*) FROM integration_events e WHERE e.source = c.code AND e.direction='INBOUND' AND e.status IN ('PROCESSED','REPLAYED') AND e.received_at > UTC_TIMESTAMP() - INTERVAL 1 DAY) AS ok_24h,
      (SELECT COUNT(*) FROM integration_events e WHERE e.source = c.code AND e.direction='INBOUND' AND e.status = 'FAILED') AS failed_open,
      (SELECT COUNT(*) FROM integration_events e WHERE e.source = c.code AND e.direction='INBOUND' AND e.status = 'REJECTED' AND e.received_at > UTC_TIMESTAMP() - INTERVAL 1 DAY) AS rejected_24h
    FROM courier_partners c ORDER BY c.id`);
  const clients = await db.query(`SELECT ic.name, ic.source_code, ic.api_key_prefix, ic.is_active, ic.last_used_at,
      (SELECT COUNT(*) FROM orders o WHERE o.external_source = ic.source_code) AS orders_ingested,
      (SELECT COUNT(*) FROM webhook_endpoints we WHERE we.integration_client_id = ic.id AND we.is_active = 1) AS endpoints
    FROM integration_clients ic`);
  return {
    couriers: couriers.map((c) => ({ ...c, health: c.integration_mode === 'NONE' ? 'INTERNAL' : (c.failed_open > 0 ? 'DEGRADED' : (c.last_event_at ? 'HEALTHY' : 'NO_EVENTS_YET')),
      modeLabel: c.integration_mode === 'MOCK' ? 'Simulated (no real courier connection)' : c.integration_mode === 'LIVE' ? 'Live' : 'In-house fleet' })),
    clients,
  };
}

module.exports = { ingestCourierWebhook, replay, handover, simulate, queueOutbound, deliverOutbound, registerEndpoint, health, sign, secretFor, verifySignature };
