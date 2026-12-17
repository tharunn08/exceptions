'use strict';
/**
 * Delivery performance analytics — every number is computed from stored records.
 * Results with too few samples are flagged `insufficient: true` instead of being presented as trends.
 */
const db = require('../db');
const S = require('../domain/status');

const MIN_SAMPLE = 5;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

function range(q) {
  const to = q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? `${q.to} 23:59:59` : new Date().toISOString().slice(0, 19).replace('T', ' ');
  const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? `${q.from} 00:00:00` : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  return { from, to };
}

async function dashboard() {
  const k = await db.one(`SELECT
      (SELECT COUNT(*) FROM orders) AS total_orders,
      (SELECT COUNT(*) FROM orders WHERE created_at >= UTC_DATE()) AS orders_today,
      SUM(status NOT IN ('DELIVERED','CANCELLED','RETURNED')) AS active_shipments,
      SUM(status = 'READY_FOR_DISPATCH' AND fulfilment_mode = 'AGENT' AND NOT EXISTS (SELECT 1 FROM driver_assignments a WHERE a.shipment_id = shipments.id AND a.status IN ('OFFERED','ACCEPTED'))) AS unassigned,
      SUM(status IN ('DRIVER_ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY')) AS in_progress,
      SUM(status NOT IN ('DELIVERED','CANCELLED','RETURNED') AND (is_delayed = 1 OR status = 'DELAYED')) AS delayed_count,
      SUM(status IN ('DELIVERY_ATTEMPTED','FAILED_DELIVERY')) AS failed_attempts,
      SUM(status IN ('RETURNING_TO_ORIGIN','RETURNED')) AS rto,
      SUM(status = 'DELIVERED') AS delivered,
      SUM(status = 'HELD_FOR_REVIEW') AS held
    FROM shipments WHERE direction = 'FORWARD'`);
  const r = await db.one("SELECT COUNT(*) AS n FROM returns WHERE status NOT IN ('RETURN_REJECTED','REFUND_REJECTED','REFUND_PROCESSED')");
  const a = await db.one("SELECT SUM(availability = 'AVAILABLE') AS available, SUM(availability = 'BUSY') AS busy, COUNT(*) AS total FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE u.is_active = 1");
  const alerts = await db.one("SELECT COUNT(*) AS n FROM delay_alerts WHERE status <> 'RESOLVED'");
  const reqs = await db.one("SELECT COUNT(*) AS n FROM customer_requests WHERE status = 'REQUESTED' OR (status = 'APPROVED' AND courier_confirmation = 'PENDING')");
  const ndr = await db.one("SELECT COUNT(*) AS n FROM delivery_attempts WHERE ndr_status IN ('AWAITING_CUSTOMER','CUSTOMER_RESPONDED')");
  const statusBreakdown = await db.query("SELECT status, COUNT(*) AS n FROM shipments WHERE direction='FORWARD' GROUP BY status");
  const daily = await db.query(`SELECT DATE(created_at) AS d, COUNT(*) AS n FROM orders WHERE created_at >= UTC_DATE() - INTERVAL 13 DAY GROUP BY DATE(created_at) ORDER BY d`);
  const lowStock = await db.query('SELECT p.name, ib.on_hand - ib.reserved AS available, p.low_stock_threshold FROM inventory_balances ib JOIN products p ON p.id = ib.product_id WHERE ib.on_hand - ib.reserved <= p.low_stock_threshold');
  const toNum = (o) => Object.fromEntries(Object.entries(o).map(([key, v]) => [key, Number(v || 0)]));
  return {
    kpis: { ...toNum(k), returns_in_progress: r.n, agents_available: Number(a.available || 0), agents_busy: Number(a.busy || 0), agents_total: a.total,
      open_alerts: alerts.n, pending_requests: reqs.n, ndr_open: ndr.n },
    statusBreakdown: statusBreakdown.map((s) => ({ status: s.status, label: S.LABELS[s.status] || s.status, count: s.n })),
    dailyOrders: daily.map((d) => ({ date: d.d instanceof Date ? d.d.toISOString().slice(0, 10) : String(d.d).slice(0, 10), count: d.n })),
    lowStock,
  };
}

async function performance(q) {
  const { from, to } = range(q);
  const base = await db.one(`SELECT COUNT(*) AS total,
      SUM(status = 'DELIVERED') AS delivered,
      SUM(status = 'DELIVERED' AND delivered_at <= promised_by) AS on_time,
      AVG(CASE WHEN status = 'DELIVERED' THEN TIMESTAMPDIFF(MINUTE, created_at, delivered_at) END) AS avg_minutes,
      SUM(is_delayed = 1 OR status = 'DELAYED') AS delayed_count,
      SUM(attempt_count > 0 AND EXISTS (SELECT 1 FROM delivery_attempts d WHERE d.shipment_id = shipments.id AND d.outcome = 'FAILED')) AS with_failed_attempt,
      SUM(status IN ('RETURNING_TO_ORIGIN','RETURNED')) AS rto,
      SUM(status = 'CANCELLED') AS cancelled
    FROM shipments WHERE direction = 'FORWARD' AND created_at BETWEEN ? AND ?`, [from, to]);
  const total = Number(base.total || 0); const delivered = Number(base.delivered || 0);
  const summary = {
    total, delivered, delayed: Number(base.delayed_count || 0), cancelled: Number(base.cancelled || 0),
    onTimePct: pct(Number(base.on_time || 0), delivered),
    avgDeliveryHours: base.avg_minutes != null ? Math.round(Number(base.avg_minutes) / 6) / 10 : null,
    failedPct: pct(Number(base.with_failed_attempt || 0), total - Number(base.cancelled || 0)),
    rtoPct: pct(Number(base.rto || 0), total - Number(base.cancelled || 0)),
    insufficient: delivered < MIN_SAMPLE,
  };
  // Average time spent in each stage: gap between an event and the next status event (window function)
  const stages = await db.query(`SELECT to_status AS status, COUNT(*) AS samples, AVG(TIMESTAMPDIFF(SECOND, occurred_at, next_at)) / 60 AS avg_minutes FROM (
        SELECT e.shipment_id, e.to_status, e.occurred_at,
               LEAD(e.occurred_at) OVER (PARTITION BY e.shipment_id ORDER BY e.occurred_at, e.id) AS next_at
          FROM shipment_events e JOIN shipments s ON s.id = e.shipment_id
         WHERE e.event_type = 'STATUS' AND s.created_at BETWEEN ? AND ?) x
      WHERE next_at IS NOT NULL GROUP BY to_status`, [from, to]);
  const order = [...S.MAIN, ...S.EXCEPTIONS];
  const stageRows = stages.map((s) => ({ status: s.status, label: S.LABELS[s.status] || s.status, samples: s.samples, avgMinutes: Math.round(Number(s.avg_minutes) * 10) / 10, insufficient: s.samples < MIN_SAMPLE }))
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));

  const couriers = await db.query(`SELECT COALESCE(c.name, 'ShipTrack Fleet (in-house agents)') AS courier, COUNT(*) AS total, SUM(s.status='DELIVERED') AS delivered,
      SUM(s.status='DELIVERED' AND s.delivered_at <= s.promised_by) AS on_time, SUM(s.status IN ('RETURNING_TO_ORIGIN','RETURNED')) AS rto,
      AVG(CASE WHEN s.status='DELIVERED' THEN TIMESTAMPDIFF(MINUTE, s.created_at, s.delivered_at) END) AS avg_minutes
    FROM shipments s LEFT JOIN courier_partners c ON c.id = s.courier_partner_id
    WHERE s.direction='FORWARD' AND s.created_at BETWEEN ? AND ? GROUP BY courier`, [from, to]);
  const pincodes = await db.query(`SELECT dest_pincode AS pincode, MIN(dest_city) AS city, COUNT(*) AS total, SUM(status='DELIVERED') AS delivered,
      SUM(status='DELIVERED' AND delivered_at <= promised_by) AS on_time, SUM(attempt_count > 0 AND status <> 'DELIVERED') AS problem
    FROM shipments WHERE direction='FORWARD' AND created_at BETWEEN ? AND ? GROUP BY dest_pincode ORDER BY total DESC LIMIT 20`, [from, to]);
  const agents = await db.query(`SELECT u.full_name AS agent, da.agent_code, da.availability,
      (SELECT COUNT(*) FROM shipments s WHERE s.current_agent_user_id = da.user_id AND s.status NOT IN ('DELIVERED','CANCELLED','RETURNED')) AS active_now,
      (SELECT COUNT(*) FROM shipments s WHERE s.current_agent_user_id = da.user_id AND s.status = 'DELIVERED' AND s.delivered_at BETWEEN ? AND ?) AS delivered,
      (SELECT COUNT(*) FROM delivery_attempts d WHERE d.agent_user_id = da.user_id AND d.outcome = 'FAILED' AND d.attempted_at BETWEEN ? AND ?) AS failed_attempts,
      (SELECT COUNT(*) FROM driver_assignments a WHERE a.agent_user_id = da.user_id AND a.status = 'REJECTED' AND a.offered_at BETWEEN ? AND ?) AS rejections
    FROM delivery_agents da JOIN users u ON u.id = da.user_id ORDER BY u.full_name`, [from, to, from, to, from, to]);
  const mapRow = (r) => ({ ...r, total: Number(r.total), delivered: Number(r.delivered || 0), onTimePct: pct(Number(r.on_time || 0), Number(r.delivered || 0)),
    avgDeliveryHours: r.avg_minutes != null ? Math.round(Number(r.avg_minutes) / 6) / 10 : null, insufficient: Number(r.delivered || 0) < MIN_SAMPLE });
  const mode = await db.one("SELECT setting_value FROM app_settings WHERE setting_key = 'data_mode'");
  return {
    range: { from, to }, minSample: MIN_SAMPLE, dataMode: mode ? mode.setting_value : 'DEMO',
    summary, stages: stageRows, couriers: couriers.map(mapRow), pincodes: pincodes.map(mapRow),
    agents: agents.map((a) => ({ ...a, delivered: Number(a.delivered), failed_attempts: Number(a.failed_attempts), rejections: Number(a.rejections), active_now: Number(a.active_now) })),
  };
}

module.exports = { dashboard, performance, range };
