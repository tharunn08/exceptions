'use strict';
/**
 * Background monitor (runs in-process every MONITOR_INTERVAL_SECONDS):
 *  - inactivity (frozen status) detection
 *  - promise-date breach (delay) detection
 *  - stale agent GPS detection
 *  - unassigned shipments
 *  - outbound webhook retries
 * Alerts are de-duplicated by a unique "open guard" so each condition alerts once until resolved.
 * The monitor never invents shipment progress — it only flags missing updates.
 */
const config = require('../config');
const db = require('../db');
const S = require('../domain/status');
const { notify } = require('../services/notify');
const integrations = require('../services/integrations');
const { rt } = require('../realtime');

const ACTIVE = S.ALL.filter((s) => !S.TERMINAL.includes(s));
const inList = (arr) => arr.map((s) => `'${s}'`).join(',');

async function raise(sh, type, message, severity, customerMsg) {
  return db.tx(async (t) => {
    const r = await t.query('INSERT IGNORE INTO delay_alerts (shipment_id, alert_type, message, severity) VALUES (?,?,?,?)', [sh.id, type, message, severity]);
    if (r.affectedRows !== 1) return false; // already open
    if (['INACTIVITY', 'PROMISE_BREACH'].includes(type)) {
      await t.query('UPDATE shipments SET is_delayed = 1, delay_reason = COALESCE(delay_reason, ?) WHERE id = ?', [message.slice(0, 255), sh.id]);
    }
    await notify(t, { audience: 'ADMIN', type: `ALERT_${type}`, title: `${type.replace('_', ' ')} · ${sh.shipment_number}`, body: message, link: `/admin/#/shipments/${sh.shipment_number}`, shipmentId: sh.id, orderId: sh.order_id });
    if (customerMsg && sh.customer_user_id) {
      await notify(t, { audience: 'CUSTOMER', userId: sh.customer_user_id, type: `DELAY_${type}`, title: `Update on shipment ${sh.shipment_number}`, body: customerMsg,
        link: `/order.html?o=${sh.order_number}`, orderId: sh.order_id, shipmentId: sh.id, external: true, contact: { phone: sh.customer_phone, email: sh.customer_email } });
    }
    t.after(() => rt.shipmentChanged(sh.order_id, { shipmentNumber: sh.shipment_number, alert: type }));
    return true;
  });
}

const BASE = `SELECT s.*, o.order_number, o.customer_user_id, o.customer_phone, o.customer_email FROM shipments s JOIN orders o ON o.id = s.order_id`;

async function runOnce() {
  const out = { inactivity: 0, promise: 0, stale: 0, unassigned: 0 };
  const inactive = await db.query(`${BASE} WHERE s.status IN (${inList(ACTIVE)}) AND s.last_event_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE LIMIT 200`, [config.rules.inactivityMinutes]);
  for (const sh of inactive) {
    const hours = Math.round((Date.now() - new Date(sh.last_event_at)) / 3600000 * 10) / 10;
    if (await raise(sh, 'INACTIVITY', `No tracking update for ${hours} h while ${S.LABELS[sh.status]}.`, 'WARNING',
      `We haven't received a new update on your shipment for ${hours} hours. Our operations team has been alerted and is checking. We will not show progress until it is confirmed.`)) out.inactivity++;
  }
  const breached = await db.query(`${BASE} WHERE s.status IN (${inList(ACTIVE)}) AND s.promised_by < UTC_TIMESTAMP() LIMIT 200`);
  for (const sh of breached) {
    if (await raise(sh, 'PROMISE_BREACH', `Promised delivery date passed (${new Date(sh.promised_by).toISOString().slice(0, 10)}).`, 'CRITICAL',
      'Your shipment has missed its promised delivery date. We have revised the estimate and are prioritising it.')) {
      out.promise++;
      await db.tx(async (t) => { await require('../services/eta').refresh(t, sh.id, { force: true }); });
    }
  }
  const stale = await db.query(`${BASE} JOIN delivery_agents da ON da.user_id = s.current_agent_user_id
      WHERE s.status IN ('PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY') AND s.fulfilment_mode = 'AGENT'
        AND (da.last_location_at IS NULL OR da.last_location_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE) LIMIT 200`, [config.rules.staleLocationMinutes]);
  for (const sh of stale) {
    if (await raise(sh, 'STALE_LOCATION', `Agent GPS has not updated for over ${config.rules.staleLocationMinutes} min.`, 'WARNING')) out.stale++;
  }
  const unassigned = await db.query(`${BASE} WHERE s.status = 'READY_FOR_DISPATCH' AND s.fulfilment_mode = 'AGENT' AND s.last_event_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE
      AND NOT EXISTS (SELECT 1 FROM driver_assignments a WHERE a.shipment_id = s.id AND a.status IN ('OFFERED','ACCEPTED')) LIMIT 200`, [config.rules.unassignedMinutes]);
  for (const sh of unassigned) {
    if (await raise(sh, 'UNASSIGNED', `Ready for dispatch but unassigned for over ${config.rules.unassignedMinutes} min.`, 'WARNING')) out.unassigned++;
  }
  await integrations.deliverOutbound().catch((e) => console.error('[monitor] outbound', e.message));
  return out;
}

let timer = null;
function start() {
  if (timer) return;
  const tick = () => runOnce().catch((e) => console.error('[monitor]', e.message));
  timer = setInterval(tick, config.rules.monitorIntervalSeconds * 1000);
  timer.unref();
  setTimeout(tick, 5000).unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { runOnce, start, stop };
