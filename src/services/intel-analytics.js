'use strict';
/**
 * Read models for the Checkpoint 2 admin: overview, forecast accuracy, ABC/XYZ, overstock, analytics,
 * CSV reports, and the labelled demo-order load generator. Every number here is computed from stored rows.
 */
const db = require('../db');
const settings = require('./settings');
const { istDate, addDays } = require('./forecasting');
const { audit } = require('./notify');
const { conflict } = require('../lib/util');

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

async function riskRows() {
  const rows = await db.query(`SELECT p.id, p.sku, p.name, p.price_paise, p.unit_cost_paise, c.name AS category, r.risk_level, r.risk_score, r.snapshot
                                 FROM products p JOIN categories c ON c.id = p.category_id LEFT JOIN inventory_risk r ON r.product_id = p.id WHERE p.is_active = 1`);
  return rows.map((r) => ({ ...r, s: parse(r.snapshot) || {} }));
}

async function overview() {
  const [rows, recs, pos, alerts, run, counts, dataSrc] = await Promise.all([
    riskRows(),
    db.one("SELECT COUNT(*) AS n, COALESCE(SUM(est_cost_paise),0) AS v, SUM(urgency = 'CRITICAL') AS critical FROM replenishment_recommendations WHERE status = 'OPEN'"),
    db.query("SELECT status, COUNT(*) AS n, COALESCE(SUM(total_paise),0) AS v FROM purchase_orders WHERE is_demo = 0 AND status NOT IN ('CLOSED','REJECTED','CANCELLED') GROUP BY status"),
    db.query("SELECT category, severity, COUNT(*) AS n FROM ops_alerts WHERE status <> 'RESOLVED' GROUP BY category, severity"),
    db.one("SELECT id, trigger_source, status, started_at, finished_at, duration_ms FROM forecast_runs ORDER BY id DESC LIMIT 1"),
    db.one("SELECT COUNT(*) AS n FROM inventory_counts WHERE status = 'PENDING_APPROVAL'"),
    db.query('SELECT source, COUNT(DISTINCT product_id) AS products, MIN(day) AS first_day, MAX(day) AS last_day, SUM(units) AS units FROM demand_daily GROUP BY source'),
  ]);
  const cost = (r) => r.unit_cost_paise || Math.round(r.price_paise * 0.6);
  const byLevel = {};
  for (const r of rows) byLevel[r.risk_level || 'NOT_SCORED'] = (byLevel[r.risk_level || 'NOT_SCORED'] || 0) + 1;
  return {
    stock: {
      products: rows.length,
      onHandUnits: rows.reduce((a, r) => a + (r.s.onHand || 0), 0),
      availableUnits: rows.reduce((a, r) => a + Math.max(0, r.s.available || 0), 0),
      reservedUnits: rows.reduce((a, r) => a + (r.s.reserved || 0), 0),
      quarantinedUnits: rows.reduce((a, r) => a + (r.s.quarantined || 0), 0),
      valueAtCostPaise: rows.reduce((a, r) => a + (r.s.onHand || 0) * cost(r), 0),
      excessValuePaise: rows.reduce((a, r) => a + (r.s.excessValuePaise || 0), 0),
      lostSalesRiskPaise: rows.reduce((a, r) => a + (r.s.lostSalesPaise || 0), 0),
    },
    risk: byLevel,
    top: rows.filter((r) => ['CRITICAL', 'HIGH'].includes(r.risk_level)).sort((a, b) => b.risk_score - a.risk_score).slice(0, 6)
      .map((r) => ({ id: r.id, name: r.name, level: r.risk_level, available: r.s.available, depletionDate: r.s.depletionDate, reason: (r.s.reasons || [])[0], action: (r.s.actions || [])[0] })),
    recommendations: { open: recs.n, critical: Number(recs.critical || 0), valuePaise: Number(recs.v) },
    purchaseOrders: pos,
    alerts,
    pendingCounts: counts.n,
    lastForecast: run,
    dataSources: dataSrc,
  };
}

async function forecastAccuracy() {
  const run = await db.one("SELECT id, started_at, finished_at FROM forecast_runs WHERE status = 'COMPLETED' ORDER BY id DESC LIMIT 1");
  if (!run) return { run: null, items: [], summary: null };
  const rows = await db.query(`SELECT e.product_id, p.name, e.method, e.mae, e.rmse, e.wape, e.bias, e.points, e.is_selected, e.is_baseline, f.history_source, f.sufficiency
                                 FROM forecast_evaluations e JOIN products p ON p.id = e.product_id LEFT JOIN demand_forecasts f ON f.product_id = e.product_id
                                WHERE e.run_id = ? ORDER BY p.name, e.wape`, [run.id]);
  const byProduct = new Map();
  for (const r of rows) {
    const x = byProduct.get(r.product_id) || { productId: r.product_id, name: r.name, source: r.history_source, sufficiency: r.sufficiency, models: [] };
    x.models.push({ method: r.method, mae: r.mae != null ? Number(r.mae) : null, rmse: r.rmse != null ? Number(r.rmse) : null, wape: r.wape != null ? Number(r.wape) : null, bias: r.bias != null ? Number(r.bias) : null, points: r.points, selected: !!r.is_selected, baseline: !!r.is_baseline });
    byProduct.set(r.product_id, x);
  }
  const items = [...byProduct.values()].map((x) => {
    const sel = x.models.find((m) => m.selected); const base = x.models.find((m) => m.baseline);
    return { ...x, selected: sel || null, baseline: base || null, improvementPts: sel && base && sel.wape != null && base.wape != null ? Math.round((base.wape - sel.wape) * 1000) / 10 : null };
  });
  const comparable = items.filter((i) => i.improvementPts != null);
  const sources = [...new Set(items.map((i) => i.source).filter(Boolean))];
  return {
    run, items,
    summary: comparable.length ? {
      products: comparable.length,
      selectedWapePct: Math.round((comparable.reduce((a, i) => a + i.selected.wape, 0) / comparable.length) * 1000) / 10,
      baselineWapePct: Math.round((comparable.reduce((a, i) => a + i.baseline.wape, 0) / comparable.length) * 1000) / 10,
      beatBaseline: comparable.filter((i) => i.improvementPts > 0).length,
      note: 'Measured by rolling-origin backtests: each model forecasts weeks it has not seen, and its errors are averaged. Baseline = 28-day moving average.',
      dataLabel: sources.includes('ACTUAL') ? (sources.length > 1 ? 'Mixed actual and demonstration data' : 'Actual order data') : 'Demonstration data (not real sales)',
    } : null,
  };
}

async function abcXyz() {
  const rows = await riskRows();
  const cfg = await settings.get('inventory');
  const matrix = {};
  for (const a of ['A', 'B', 'C']) for (const x of ['X', 'Y', 'Z', 'N']) matrix[`${a}${x}`] = [];
  for (const r of rows) if (r.s.abc && r.s.xyz) matrix[`${r.s.abc}${r.s.xyz}`].push({ id: r.id, name: r.name, level: r.risk_level });
  const guidance = {
    AX: 'High value, steady: tight safety stock, frequent small orders, automate.', AY: 'High value, variable: watch weekly, moderate buffer.', AZ: 'High value, erratic: order to confirmed demand, review manually.',
    BX: 'Medium value, steady: standard reorder point.', BY: 'Medium value, variable: standard buffer, monthly review.', BZ: 'Medium value, erratic: larger buffer or make-to-order.',
    CX: 'Low value, steady: bulk orders, low attention.', CY: 'Low value, variable: periodic review.', CZ: 'Low value, erratic: candidates to delist or stock minimally.',
    AN: 'No recent demand.', BN: 'No recent demand.', CN: 'No recent demand: candidate for clearance.',
  };
  return { matrix, guidance, thresholds: { abc: cfg.abcThresholds, xyz: cfg.xyzThresholds }, items: rows.map((r) => ({ id: r.id, name: r.name, abc: r.s.abc, xyz: r.s.xyz, level: r.risk_level })) };
}

async function overstock() {
  const rows = await riskRows();
  const cfg = await settings.get('inventory');
  const last = await db.query('SELECT product_id, MAX(day) AS d FROM demand_daily WHERE units > 0 GROUP BY product_id');
  const lastMap = new Map(last.map((l) => [l.product_id, String(l.d)]));
  const today = istDate();
  const days = (a) => (a ? Math.round((Date.parse(today) - Date.parse(a)) / 86400000) : null);
  const items = rows.map((r) => {
    const lastSale = lastMap.get(r.id) || null; const since = days(lastSale);
    const kind = r.risk_level === 'OVERSTOCKED' ? 'OVERSTOCK' : (since == null || since >= cfg.slowMovingDays * 3 ? 'DEAD' : (since >= cfg.slowMovingDays ? 'SLOW' : null));
    return { id: r.id, name: r.name, category: r.category, kind, available: r.s.available, coverageDays: r.s.coverageDays, lastSale, daysSinceSale: since,
      excessUnits: r.s.excessUnits || 0, excessValuePaise: r.s.excessValuePaise || 0, actions: r.s.actions || [] };
  }).filter((i) => i.kind && i.available > 0);
  return { items, thresholds: { overstockCoverageDays: cfg.overstockCoverageDays, slowMovingDays: cfg.slowMovingDays }, totalExcessPaise: items.reduce((a, i) => a + i.excessValuePaise, 0) };
}

async function analytics(q = {}) {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : addDays(istDate(), -90);
  const [pos, receipts, spend, rec, ledger, dispatch, fa] = await Promise.all([
    db.query(`SELECT po.status, po.is_demo, po.expected_delivery_date, po.actual_delivery_date, po.ordered_at, po.total_paise FROM purchase_orders po WHERE po.created_at >= ?`, [`${from} 00:00:00`]),
    db.one(`SELECT COALESCE(SUM(gi.qty_received),0) AS received, COALESCE(SUM(gi.qty_damaged),0) AS damaged, COALESCE(SUM(gi.qty_rejected),0) AS rejected FROM goods_receipts g JOIN goods_receipt_items gi ON gi.grn_id = g.id WHERE g.received_at >= ?`, [`${from} 00:00:00`]),
    db.query(`SELECT DATE_FORMAT(approved_at, '%Y-%m') AS month, SUM(total_paise) AS v FROM purchase_orders WHERE is_demo = 0 AND approved_at IS NOT NULL AND status NOT IN ('REJECTED','CANCELLED') GROUP BY month ORDER BY month DESC LIMIT 6`),
    db.query('SELECT status, COUNT(*) AS n FROM replenishment_recommendations GROUP BY status'),
    db.query(`SELECT movement_type, COUNT(*) AS n, SUM(qty_on_hand_delta) AS on_hand, SUM(quarantined_delta) AS quarantined FROM inventory_movements WHERE created_at >= ? GROUP BY movement_type`, [`${from} 00:00:00`]),
    require('./dispatch').metrics({ from }),
    forecastAccuracy(),
  ]);
  const real = pos.filter((p) => !p.is_demo);
  const done = real.filter((p) => p.actual_delivery_date);
  const onTime = done.filter((p) => String(p.actual_delivery_date) <= String(p.expected_delivery_date));
  const daily = await db.query(`SELECT day, SUM(units) AS units, source FROM demand_daily WHERE day >= ? GROUP BY day, source ORDER BY day`, [from]);
  return {
    from,
    inventory: { movements: ledger, demandByDay: daily.map((d) => ({ day: String(d.day).slice(0, 10), units: Number(d.units), source: d.source })) },
    procurement: { created: real.length, received: done.length, onTimePct: pct(onTime.length, done.length), receipts, spendByMonth: spend, recommendations: rec, demoHistoryOrders: pos.length - real.length },
    dispatch: { kpis: dispatch.kpis, agents: dispatch.agents },
    forecast: fa.summary,
  };
}

const csvCell = (v) => {
  if (v == null) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (cols, rows) => [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');

async function csvReport(name) {
  const stamp = istDate();
  if (name === 'stock-risk') {
    const rows = (await riskRows()).map((r) => ({ sku: r.sku, product: r.name, risk: r.risk_level, score: r.risk_score, on_hand: r.s.onHand, reserved: r.s.reserved, available: r.s.available, incoming: r.s.incoming,
      forecast_per_day: r.s.forecastDaily, safety_stock: r.s.safetyStock, reorder_point: r.s.reorderPoint, depletion_date: r.s.depletionDate, shortage_units: r.s.shortageQty, recommended_qty: r.s.recommendedQty, abc: r.s.abc, xyz: r.s.xyz }));
    return { filename: `stock-risk-${stamp}.csv`, csv: toCsv(Object.keys(rows[0] || { sku: 1 }), rows) };
  }
  if (name === 'purchase-orders') {
    const rows = await db.query(`SELECT po.po_number, s.name AS supplier, po.status, po.source, po.is_demo, po.total_paise / 100 AS total_rupees, po.ordered_at, po.expected_delivery_date, po.actual_delivery_date
                                   FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id ORDER BY po.id DESC`);
    return { filename: `purchase-orders-${stamp}.csv`, csv: toCsv(['po_number', 'supplier', 'status', 'source', 'is_demo', 'total_rupees', 'ordered_at', 'expected_delivery_date', 'actual_delivery_date'], rows) };
  }
  if (name === 'suppliers') {
    const stats = await require('./risk').supplierStats();
    const rows = stats.map((s) => ({ code: s.code, name: s.name, demo: s.is_demo, reliability: s.reliabilityScore, deliveries: s.metrics.deliveries, on_time_pct: s.metrics.onTimePct, otif_pct: s.metrics.otifPct, fill_rate_pct: s.metrics.fillRatePct, avg_lead_days: s.metrics.avgLeadDays, lead_sd_days: s.metrics.leadSdDays, damage_pct: s.metrics.damageRatePct }));
    return { filename: `suppliers-${stamp}.csv`, csv: toCsv(Object.keys(rows[0] || { code: 1 }), rows) };
  }
  if (name === 'ledger') {
    const rows = await db.query(`SELECT m.created_at, p.sku, m.movement_type, m.qty_on_hand_delta, m.qty_reserved_delta, m.quarantined_delta, m.on_hand_before, m.on_hand_after, m.reserved_before, m.reserved_after, m.reference_type, m.reference_id, m.note, m.actor_type, u.full_name AS actor
                                   FROM inventory_movements m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.actor_user_id ORDER BY m.id DESC LIMIT 5000`);
    return { filename: `inventory-ledger-${stamp}.csv`, csv: toCsv(['created_at', 'sku', 'movement_type', 'qty_on_hand_delta', 'qty_reserved_delta', 'quarantined_delta', 'on_hand_before', 'on_hand_after', 'reserved_before', 'reserved_after', 'reference_type', 'reference_id', 'note', 'actor_type', 'actor'], rows) };
  }
  if (name === 'dispatch-decisions') {
    const rows = await db.query(`SELECT d.created_at, s.shipment_number, d.mode, d.outcome, da.agent_code, d.processing_ms, d.explanation FROM dispatch_decisions d JOIN shipments s ON s.id = d.shipment_id
                                   LEFT JOIN delivery_agents da ON da.user_id = d.chosen_agent_user_id ORDER BY d.id DESC LIMIT 5000`);
    return { filename: `dispatch-decisions-${stamp}.csv`, csv: toCsv(['created_at', 'shipment_number', 'mode', 'outcome', 'agent_code', 'processing_ms', 'explanation'], rows) };
  }
  if (name === 'forecast-accuracy') {
    const fa = await forecastAccuracy();
    const rows = fa.items.flatMap((i) => i.models.map((m) => ({ product: i.name, data: i.source, method: m.method, selected: m.selected, baseline: m.baseline, mae: m.mae, rmse: m.rmse, wape: m.wape, bias: m.bias, points: m.points })));
    return { filename: `forecast-accuracy-${stamp}.csv`, csv: toCsv(['product', 'data', 'method', 'selected', 'baseline', 'mae', 'rmse', 'wape', 'bias', 'points'], rows) };
  }
  const e = new Error('Unknown report'); e.status = 404; throw e;
}

// ---------- Demo order load generator ----------
const LOCALITIES = [
  ['MG Road', '560001', 12.9756, 77.6066], ['Indiranagar', '560038', 12.9719, 77.6412], ['Koramangala', '560034', 12.9352, 77.6245], ['Jayanagar', '560041', 12.9299, 77.5826],
  ['Malleshwaram', '560003', 13.0035, 77.5709], ['Whitefield', '560066', 12.9698, 77.7500], ['HSR Layout', '560102', 12.9116, 77.6474], ['Rajajinagar', '560010', 12.9910, 77.5525],
  ['Hebbal', '560024', 13.0358, 77.5970], ['Banashankari', '560050', 12.9255, 77.5468], ['Yelahanka', '560064', 13.1007, 77.5963], ['Electronic City', '560100', 12.8452, 77.6602],
  ['Devanahalli', '562110', 13.2473, 77.7113],
];
const FIRST = ['Aarav', 'Diya', 'Kabir', 'Ishita', 'Rohan', 'Sneha', 'Varun', 'Meera', 'Nikhil', 'Pooja', 'Rahul', 'Tanvi', 'Siddharth', 'Kavya', 'Manoj', 'Lakshmi'];
const LAST = ['Rao', 'Iyer', 'Reddy', 'Nair', 'Gowda', 'Sharma', 'Menon', 'Hegde', 'Pillai', 'Kulkarni', 'Shetty', 'Bhat'];

const job = { running: false, total: 0, created: 0, failed: 0, startedAt: null, finishedAt: null, errors: [], durationMs: null };

async function demoStatus() {
  const n = await db.one(`SELECT COUNT(*) AS orders, SUM(o.status NOT IN ('CANCELLED')) AS live FROM orders o WHERE o.is_demo = 1`);
  const assigned = await db.one(`SELECT COUNT(DISTINCT a.shipment_id) AS n FROM driver_assignments a JOIN shipments s ON s.id = a.shipment_id JOIN orders o ON o.id = s.order_id WHERE o.is_demo = 1 AND a.assigned_mode = 'AUTO'`);
  return { job: { ...job, errors: job.errors.slice(-5) }, demoOrders: n.orders, liveDemoOrders: Number(n.live || 0), autoAssigned: assigned.n };
}

async function startDemoOrders(count, actor) {
  if (job.running) throw conflict('A demo batch is already being created');
  Object.assign(job, { running: true, total: count, created: 0, failed: 0, startedAt: new Date().toISOString(), finishedAt: null, errors: [], durationMs: null });
  const orders = require('./orders');
  const products = await db.query('SELECT p.id FROM products p JOIN inventory_balances ib ON ib.product_id = p.id WHERE p.is_active = 1 AND ib.on_hand - ib.reserved > 5');
  await db.tx((t) => audit(t, { actor, action: 'DEMO_ORDERS_STARTED', entityType: 'DEMO', entityRef: 'ORDERS', details: { count } }));
  let seed = Date.now() % 100000;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const t0 = Date.now();
  (async () => {
    for (let i = 0; i < count; i++) {
      const loc = LOCALITIES[Math.floor(rnd() * LOCALITIES.length)];
      const name = `${FIRST[Math.floor(rnd() * FIRST.length)]} ${LAST[Math.floor(rnd() * LAST.length)]}`;
      const p = products[Math.floor(rnd() * products.length)];
      const ref = `DEMO-${Date.now().toString(36)}-${i}`;
      try {
        if (!p) throw new Error('No product has spare stock for demo orders');
        await orders.createOrder({
          source: 'API', externalSource: 'DEMO_LOAD', externalReference: ref, isDemo: true,
          priority: rnd() < 0.1 ? 'URGENT' : (rnd() < 0.25 ? 'HIGH' : 'NORMAL'),
          contact: { name, phone: `9${String(Math.floor(rnd() * 1e9)).padStart(9, '0')}`, email: `demo.${ref.toLowerCase()}@example.com` },
          address: { line: `${1 + Math.floor(rnd() * 200)}, ${loc[0]} Main Road (demo address)`, city: 'Bengaluru', state: 'Karnataka', pincode: loc[1],
            lat: loc[2] + (rnd() - 0.5) * 0.02, lng: loc[3] + (rnd() - 0.5) * 0.02, locationSource: 'MAP_PIN', confirmed: true },
          items: [{ productId: p.id, quantity: 1 }], paymentMethod: rnd() < 0.6 ? 'COD' : 'PREPAID_DEMO', actor: { id: actor.id, role: 'DEMO' },
        });
        job.created += 1;
      } catch (e) { job.failed += 1; job.errors.push(e.message); }
    }
    job.running = false; job.finishedAt = new Date().toISOString(); job.durationMs = Date.now() - t0;
    require('./dispatch').kick();
  })().catch((e) => { job.running = false; job.errors.push(e.message); });
  return { started: true, count, note: 'Demo orders reserve real stock until you clean them up. They are excluded from demand forecasts.' };
}

async function cleanupDemoOrders(actor) {
  if (job.running) throw conflict('Wait for the current demo batch to finish');
  const shipments = require('./shipments');
  const S = require('../domain/status');
  const ships = await db.query(`SELECT s.id, s.shipment_number, s.status FROM shipments s JOIN orders o ON o.id = s.order_id
                                 WHERE o.is_demo = 1 AND s.direction = 'FORWARD' AND s.status NOT IN ('CANCELLED','DELIVERED','RETURNED')`);
  let cancelled = 0; let skipped = 0;
  for (const s of ships) {
    try {
      await db.tx(async (t) => {
        const sh = await shipments.lockByNumber(t, s.shipment_number);
        if (!S.canTransition(sh.status, 'CANCELLED')) { skipped += 1; return; }
        await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = 'DEMO_CLEANUP', completed_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')", [sh.id]);
        await shipments.transition(t, sh, 'CANCELLED', { actor, source: 'ADMIN', note: 'Demo load test cleanup', customerVisible: false, skipNotify: true });
        cancelled += 1;
      });
    } catch (e) { skipped += 1; }
  }
  await db.tx((t) => audit(t, { actor, action: 'DEMO_ORDERS_CLEANED', entityType: 'DEMO', entityRef: 'ORDERS', details: { cancelled, skipped } }));
  return { cancelled, skipped, note: 'Reserved stock has been released for every cancelled demo shipment.' };
}

module.exports = { overview, forecastAccuracy, abcXyz, overstock, analytics, csvReport, demoStatus, startDemoOrders, cleanupDemoOrders };
