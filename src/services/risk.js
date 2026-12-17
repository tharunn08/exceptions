'use strict';
/**
 * Stock-out prediction, dynamic safety stock, reorder recommendations, supplier intelligence,
 * ABC/XYZ classification and overstock detection. Deterministic and explainable: every number
 * carries the inputs and rule that produced it. evaluate() is pure so the crisis simulator can
 * reuse it on an isolated copy of the inputs.
 */
const db = require('../db');
const settings = require('./settings');
const inventory = require('./inventory');
const { rt } = require('../realtime');
const { istDate, addDays } = require('./forecasting');

const Z = (p) => { // inverse standard normal for common service levels
  const table = [[0.8, 0.8416], [0.85, 1.0364], [0.9, 1.2816], [0.95, 1.6449], [0.97, 1.8808], [0.98, 2.0537], [0.99, 2.3263]];
  let best = table[0]; for (const t of table) if (Math.abs(t[0] - p) < Math.abs(best[0] - p)) best = t; return best[1];
};
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// ---------------- Supplier intelligence ----------------
async function supplierStats() {
  const suppliers = await db.query('SELECT * FROM suppliers ORDER BY name');
  const pos = await db.query(`SELECT po.id, po.supplier_id, po.status, po.ordered_at, po.expected_delivery_date, po.actual_delivery_date, po.total_paise,
      SUM(i.qty_ordered) AS ordered, SUM(i.qty_received) AS received, SUM(i.qty_damaged) AS damaged, SUM(i.qty_rejected) AS rejected
    FROM purchase_orders po JOIN purchase_order_items i ON i.po_id = po.id GROUP BY po.id`);
  const disruptions = await db.query(`SELECT * FROM supplier_disruptions WHERE is_active = 1 AND starts_on <= ? AND (ends_on IS NULL OR ends_on >= ?)`, [istDate(), istDate()]);
  return suppliers.map((s) => {
    const mine = pos.filter((p) => p.supplier_id === s.id);
    const done = mine.filter((p) => ['RECEIVED', 'CLOSED', 'PARTIALLY_RECEIVED'].includes(p.status) && p.ordered_at && p.actual_delivery_date);
    const leads = done.map((p) => days(new Date(p.ordered_at).toISOString().slice(0, 10), String(p.actual_delivery_date)));
    const mean = leads.length ? leads.reduce((a, b) => a + b, 0) / leads.length : null;
    const sd = leads.length > 1 ? Math.sqrt(leads.reduce((a, b) => a + (b - mean) ** 2, 0) / (leads.length - 1)) : null;
    const onTime = done.filter((p) => String(p.actual_delivery_date) <= String(p.expected_delivery_date));
    const inFull = (p) => Number(p.received) >= Number(p.ordered);
    const otif = done.filter((p) => String(p.actual_delivery_date) <= String(p.expected_delivery_date) && inFull(p));
    const ordered = done.reduce((a, p) => a + Number(p.ordered), 0);
    const received = done.reduce((a, p) => a + Number(p.received), 0);
    const damaged = done.reduce((a, p) => a + Number(p.damaged), 0);
    const n = done.length;
    const rate = (x) => (n ? x / n : null);
    const metrics = {
      deliveries: n, cancelled: mine.filter((p) => p.status === 'CANCELLED').length, partial: done.filter((p) => !inFull(p)).length,
      late: n - onTime.length, avgLeadDays: r1(mean), leadSdDays: r1(sd),
      onTimePct: n ? Math.round(rate(onTime.length) * 100) : null, otifPct: n ? Math.round(rate(otif.length) * 100) : null,
      fillRatePct: ordered ? Math.round((received / ordered) * 100) : null, damageRatePct: received + damaged ? Math.round((damaged / (received + damaged)) * 1000) / 10 : null,
      avgPoValuePaise: n ? Math.round(done.reduce((a, p) => a + Number(p.total_paise), 0) / n) : null,
    };
    // Reliability: 40% OTIF + 30% on-time + 20% fill rate + 10% (1 − damage rate). Needs ≥ 3 completed deliveries.
    const score = n >= 3 ? Math.round(0.4 * metrics.otifPct + 0.3 * metrics.onTimePct + 0.2 * Math.min(100, metrics.fillRatePct) + 0.1 * (100 - (metrics.damageRatePct || 0))) : null;
    const active = disruptions.filter((d) => d.supplier_id === s.id);
    const extraDelay = active.reduce((a, d) => Math.max(a, d.extra_delay_days), 0);
    const delayRisk = active.length ? 'HIGH' : (n >= 3 && metrics.onTimePct < 70 ? 'MEDIUM' : (n >= 3 ? 'LOW' : 'UNKNOWN'));
    return { ...s, metrics, reliabilityScore: score, scoreBasis: n >= 3 ? `${n} completed deliveries` : 'Fewer than 3 completed deliveries — not scored', disruptions: active, extraDelayDays: extraDelay, delayRisk };
  });
}

// ---------------- Classification ----------------
function classify(products, cfg) {
  const vals = products.map((p) => ({ id: p.id, value: p.consumptionValue90 || 0, cv: p.cv, demand: p.units90 || 0 }));
  const total = vals.reduce((a, v) => a + v.value, 0);
  const sorted = [...vals].sort((a, b) => b.value - a.value);
  let cum = 0; const out = new Map();
  for (const v of sorted) {
    let abc = null;
    if (total > 0 && v.value > 0) {
      const before = cum / total; // share of value held by higher-ranked items
      cum += v.value;
      abc = before < cfg.abcThresholds.A ? 'A' : (before < cfg.abcThresholds.B ? 'B' : 'C');
    }
    let xyz = null;
    if (v.demand === 0) xyz = 'N'; else if (v.cv != null) xyz = v.cv <= cfg.xyzThresholds.X ? 'X' : (v.cv <= cfg.xyzThresholds.Y ? 'Y' : 'Z');
    out.set(v.id, { abc, xyz, share: total > 0 ? v.value / total : null });
  }
  return out;
}

// ---------------- Core evaluation (pure) ----------------
/**
 * @param x { product, balance{on_hand,reserved,quarantined}, forecast{daily[],avg_daily,sd_daily,sufficiency,method,history_days},
 *            supplierOptions[{supplier_id,name,unit_cost_paise,moq,pack_size,lead_time_days,max_units_per_order,is_preferred,reliabilityScore,leadSd,avgLead,extraDelayDays,is_demo}],
 *            openPos[{remaining, arrival (YYYY-MM-DD) | null, status}], cls{abc,xyz}, lastSaleDaysAgo }
 * @param cfg inventory settings; today ISO date
 */
function evaluate(x, cfg, today) {
  const reasons = []; const actions = [];
  const daily = x.forecast ? x.forecast.daily : [];
  const d = daily.length ? daily.slice(0, 28).reduce((a, b) => a + b, 0) / Math.min(28, daily.length) : 0;
  const available = x.balance.on_hand - x.balance.reserved;
  const incoming = x.openPos.reduce((a, p) => a + p.remaining, 0);
  const ip = available + incoming;

  // Supplier choice for normal replenishment: preferred, else best scored
  const opts = x.supplierOptions.map((o) => {
    const lt = Math.max(o.lead_time_days, o.avgLead != null ? Math.round(o.avgLead) : 0) + (o.extraDelayDays || 0);
    return { ...o, effectiveLead: lt };
  });
  const primary = opts.find((o) => o.is_preferred) || opts[0] || null;
  const L = primary ? primary.effectiveLead : 7;
  const sdL = primary && primary.leadSd != null ? primary.leadSd : 0;

  // Safety stock
  const z = Z(cfg.serviceLevel[x.cls.abc || 'DEFAULT'] || cfg.serviceLevel.DEFAULT);
  let safety; let safetyMethod;
  const sdD = x.forecast && x.forecast.sd_daily != null ? Number(x.forecast.sd_daily) : null;
  if (x.forecast && x.forecast.sufficiency === 'SUFFICIENT' && sdD != null) {
    safety = z * Math.sqrt(L * sdD ** 2 + d ** 2 * sdL ** 2);
    safetyMethod = `Statistical: z=${z.toFixed(2)} (${Math.round((cfg.serviceLevel[x.cls.abc || 'DEFAULT'] || cfg.serviceLevel.DEFAULT) * 100)}% service level${x.cls.abc ? `, class ${x.cls.abc}` : ''}) × √(lead time ${L}d × demand σ² ${sdD.toFixed(2)}² + demand² × lead-time σ² ${sdL.toFixed(1)}²)`;
  } else {
    safety = cfg.fallbackSafetyDays * d;
    safetyMethod = `Fallback buffer: ${cfg.fallbackSafetyDays} days of average demand (not enough history to estimate variability)`;
  }
  safety = Math.ceil(safety);
  const leadDemand = daily.slice(0, L).reduce((a, b) => a + b, 0) || d * L;
  const reviewDemand = daily.slice(L, L + cfg.reviewPeriodDays).reduce((a, b) => a + b, 0) || d * cfg.reviewPeriodDays;
  const rop = Math.ceil(leadDemand + safety);
  const target = Math.ceil(leadDemand + reviewDemand + safety);

  // Day-by-day projection with confirmed receipts on their expected dates
  const H = Math.min(90, daily.length || 90);
  const receipts = Array(H + 1).fill(0);
  for (const p of x.openPos) if (p.arrival) { const k = days(today, p.arrival); if (k >= 0 && k < H) receipts[k] += p.remaining; }
  let stock = available; let depletion = null; let unmetBeforeNewOrder = 0;
  const projection = [];
  for (let i = 0; i < H; i++) {
    stock += receipts[i];
    stock -= daily[i] || 0;
    projection.push(Math.round(stock * 10) / 10);
    if (depletion === null && stock < 0) depletion = i;
    if (i < L && stock < 0) unmetBeforeNewOrder = Math.max(unmetBeforeNewOrder, -stock);
  }
  if (depletion === null && available <= 0 && d > 0) depletion = 0;
  const depletionDate = depletion != null ? addDays(today, depletion) : null;
  const shortage = Math.ceil(unmetBeforeNewOrder);
  const replenishmentDate = addDays(today, L);
  const coverageDays = d > 0 ? available / d : null;

  // Recommended quantity (order-up-to), rounded to MOQ / pack size
  let qty = Math.max(0, target - ip);
  let rounding = null;
  if (qty > 0 && primary) {
    const raw = qty;
    qty = Math.max(qty, primary.moq);
    qty = Math.ceil(qty / primary.pack_size) * primary.pack_size;
    if (qty !== raw) rounding = `rounded from ${raw} to ${qty} (MOQ ${primary.moq}, pack of ${primary.pack_size})`;
    if (primary.max_units_per_order && qty > primary.max_units_per_order) { reasons.push(`Supplier capacity caps a single order at ${primary.max_units_per_order} units.`); qty = primary.max_units_per_order; }
  }

  // Classification
  let level; let score;
  const sufficiency = x.forecast ? x.forecast.sufficiency : 'NONE';
  const noSalesRecently = x.lastSaleDaysAgo == null || x.lastSaleDaysAgo >= cfg.slowMovingDays;
  if (!x.forecast || (sufficiency === 'NONE' && d === 0)) {
    level = 'INSUFFICIENT_DATA'; score = 0;
    reasons.push('No sales history and no comparable products — shortage risk cannot be estimated.');
  } else if ((available <= 0 && d > 0) || shortage > 0) {
    level = 'CRITICAL';
    score = Math.min(100, 85 + Math.round(15 * (1 - Math.min(1, (depletion || 0) / Math.max(1, L)))));
    reasons.push(available <= 0 ? 'No stock available to promise.' : `Stock runs out in ${depletion} day(s) (${depletionDate}) but a new order from ${primary ? primary.name : 'the supplier'} takes ${L} day(s).`);
    if (shortage > 0) reasons.push(`Expected shortfall before replenishment: ${shortage} unit(s), assuming forecast demand and no other receipts.`);
  } else if (ip <= rop && d > 0) {
    level = 'HIGH'; score = 70 + Math.round(14 * (1 - Math.min(1, ip / Math.max(1, rop))));
    reasons.push(`Inventory position ${ip} is at or below the reorder point ${rop} (lead-time demand ${Math.round(leadDemand)} + safety stock ${safety}).`);
  } else if ((depletion != null && depletion <= L + cfg.reviewPeriodDays) || ip <= rop * 1.2) {
    level = 'MEDIUM'; score = 45 + Math.round(20 * (1 - Math.min(1, (ip - rop) / Math.max(1, rop * 0.2))));
    reasons.push(depletion != null ? `Projected to run out on ${depletionDate}, within lead time plus one review period.` : `Inventory position ${ip} is within 20% of the reorder point ${rop}.`);
  } else if ((coverageDays != null && coverageDays > cfg.overstockCoverageDays) || (d < 0.05 && available > 0 && noSalesRecently)) {
    level = 'OVERSTOCKED'; score = 30;
    reasons.push(coverageDays != null ? `${Math.round(coverageDays)} days of cover — above the ${cfg.overstockCoverageDays}-day overstock threshold.` : `No sales in the last ${cfg.slowMovingDays}+ days while ${available} units sit in stock.`);
  } else {
    level = 'HEALTHY'; score = 10 + Math.round(20 * Math.min(1, rop / Math.max(1, ip)));
    reasons.push(`Inventory position ${ip} covers the reorder point ${rop}${coverageDays != null ? ` (${Math.round(coverageDays)} days of cover)` : ''}.`);
  }
  if (sufficiency === 'LIMITED') reasons.push('Forecast based on limited history — treat with caution.');
  if (incoming > 0) reasons.push(`${incoming} unit(s) already on order are included.`);
  if (primary && primary.extraDelayDays) reasons.push(`${primary.name} has an active disruption adding ${primary.extraDelayDays} day(s) to lead time.`);

  // Alternative suppliers for urgent cases: anyone who can deliver before stock-out
  const scored = opts.map((o) => {
    const leadScore = 1 - Math.min(1, o.effectiveLead / 21);
    const rel = o.reliabilityScore != null ? o.reliabilityScore / 100 : 0.5;
    const cheapest = Math.min(...opts.map((q) => q.unit_cost_paise));
    const costScore = cheapest / o.unit_cost_paise;
    const urgent = level === 'CRITICAL' || level === 'HIGH';
    const s = urgent ? 0.5 * leadScore + 0.3 * rel + 0.2 * costScore : 0.25 * leadScore + 0.35 * rel + 0.4 * costScore;
    return { supplierId: o.supplier_id, name: o.name, isDemo: !!o.is_demo, leadDays: o.effectiveLead, unitCostPaise: o.unit_cost_paise, moq: o.moq, packSize: o.pack_size,
      reliability: o.reliabilityScore, score: Math.round(s * 100), arrivesBeforeStockout: depletion == null ? true : o.effectiveLead <= depletion };
  }).sort((a, b) => b.score - a.score);
  const chosen = (level === 'CRITICAL' ? scored.find((s) => s.arrivesBeforeStockout) : null) || (primary ? scored.find((s) => s.supplierId === primary.supplier_id) : scored[0]) || null;
  const expedite = level === 'CRITICAL' && depletion != null && depletion < L;

  const orderBy = d > 0 ? addDays(today, Math.max(0, Math.floor((ip - rop) / d))) : today;
  if (['CRITICAL', 'HIGH', 'MEDIUM'].includes(level) && qty > 0) {
    actions.push(`Order ${qty} unit(s)${chosen ? ` from ${chosen.name}` : ''} by ${orderBy}${rounding ? ` — ${rounding}` : ''}.`);
    if (expedite) {
      const faster = scored.filter((s) => s.arrivesBeforeStockout && (!primary || s.supplierId !== primary.supplier_id));
      actions.push(faster.length ? `Normal replenishment arrives too late: use ${faster[0].name} (${faster[0].leadDays}-day lead time) or ask ${primary ? primary.name : 'the supplier'} to expedite.` : `Normal replenishment arrives too late and no listed supplier can deliver before ${depletionDate}: request expedited shipping and consider holding promotions.`);
    }
  } else if (['CRITICAL', 'HIGH', 'MEDIUM'].includes(level) && qty === 0) {
    actions.push('Open purchase orders already cover the target level — track their delivery dates.');
  }
  let excessUnits = 0; let excessValue = 0;
  if (level === 'OVERSTOCKED') {
    excessUnits = Math.max(0, available - target);
    excessValue = excessUnits * (x.product.unit_cost_paise || Math.round(x.product.price_paise * 0.6));
    actions.push('Pause reorders until cover returns below target.');
    if (noSalesRecently) actions.push('No recent sales: consider a promotion, bundling with a fast seller, or a discount.');
    else actions.push('Consider a limited-time discount or bundle to release working capital.');
  }

  return {
    level, score: Math.max(0, Math.min(100, score)),
    available, reserved: x.balance.reserved, onHand: x.balance.on_hand, quarantined: x.balance.quarantined, incoming, inventoryPosition: ip,
    avgDaily: r1(x.forecast ? Number(x.forecast.avg_daily) : 0), forecastDaily: r1(d), leadTimeDays: L, leadTimeSd: r1(sdL),
    safetyStock: safety, safetyMethod, reorderPoint: rop, targetLevel: target, depletionDate, daysToDepletion: depletion,
    replenishmentDate, shortageQty: shortage, lostSalesPaise: shortage * x.product.price_paise, coverageDays: r1(coverageDays),
    recommendedQty: ['CRITICAL', 'HIGH', 'MEDIUM'].includes(level) ? qty : 0, orderBy, expedite,
    supplier: chosen, alternatives: scored, estCostPaise: chosen ? qty * chosen.unitCostPaise : 0,
    excessUnits, excessValuePaise: excessValue, reasons, actions, projection: projection.slice(0, 60),
    abc: x.cls.abc, xyz: x.cls.xyz, forecastMethod: x.forecast ? x.forecast.method : null, sufficiency,
  };
}

// ---------------- Data loading ----------------
async function loadContext() {
  const today = istDate();
  const cfg = await settings.get('inventory');
  const products = await db.query(`SELECT p.id, p.sku, p.name, p.price_paise, p.unit_cost_paise, p.category_id, c.name AS category, ib.on_hand, ib.reserved, ib.quarantined, ib.last_counted_at
                                     FROM products p JOIN categories c ON c.id = p.category_id JOIN inventory_balances ib ON ib.product_id = p.id WHERE p.is_active = 1 ORDER BY p.name`);
  const fcs = await db.query('SELECT product_id, method, sufficiency, history_days, avg_daily, sd_daily, cv, daily_json, history_source FROM demand_forecasts');
  const fcMap = new Map(fcs.map((f) => [f.product_id, { ...f, daily: parse(f.daily_json).map(Number) }]));
  const sp = await db.query('SELECT sp.*, s.name, s.is_demo, s.is_active FROM supplier_products sp JOIN suppliers s ON s.id = sp.supplier_id WHERE s.is_active = 1');
  const stats = await supplierStats();
  const statMap = new Map(stats.map((s) => [s.id, s]));
  const openPos = await db.query(`SELECT i.product_id, po.status, po.supplier_id, po.expected_delivery_date, GREATEST(0, i.qty_ordered - i.qty_received - i.qty_damaged - i.qty_rejected) AS remaining
                                    FROM purchase_orders po JOIN purchase_order_items i ON i.po_id = po.id
                                   WHERE po.status IN ('APPROVED','ORDERED','IN_TRANSIT','PARTIALLY_RECEIVED')`);
  const usage = await db.query(`SELECT product_id, SUM(units) AS units90, MAX(CASE WHEN units > 0 THEN day END) AS last_sale FROM demand_daily WHERE day >= ? GROUP BY product_id`, [addDays(today, -90)]);
  const useMap = new Map(usage.map((u) => [u.product_id, u]));
  const enriched = products.map((p) => {
    const u = useMap.get(p.id);
    const f = fcMap.get(p.id);
    return { ...p, units90: u ? Number(u.units90) : 0, consumptionValue90: u ? Number(u.units90) * (p.unit_cost_paise || p.price_paise) : 0, cv: f && f.cv != null ? Number(f.cv) : null, lastSale: u && u.last_sale ? String(u.last_sale) : null };
  });
  const cls = classify(enriched, cfg);
  return {
    today, cfg, stats,
    items: enriched.map((p) => ({
      product: p,
      balance: { on_hand: p.on_hand, reserved: p.reserved, quarantined: p.quarantined },
      forecast: fcMap.get(p.id) || null,
      supplierOptions: sp.filter((o) => o.product_id === p.id).map((o) => {
        const st = statMap.get(o.supplier_id);
        return { ...o, reliabilityScore: st ? st.reliabilityScore : null, avgLead: st ? st.metrics.avgLeadDays : null, leadSd: st ? st.metrics.leadSdDays : null, extraDelayDays: st ? st.extraDelayDays : 0 };
      }),
      openPos: openPos.filter((o) => o.product_id === p.id).map((o) => {
        const st = statMap.get(o.supplier_id);
        const base = o.expected_delivery_date ? String(o.expected_delivery_date) : addDays(today, 7);
        return { remaining: Number(o.remaining), status: o.status, arrival: addDays(base < today ? today : base, st ? st.extraDelayDays : 0) };
      }),
      cls: cls.get(p.id) || { abc: null, xyz: null },
      lastSaleDaysAgo: p.lastSale ? days(p.lastSale, today) : null,
    })),
  };
}

// ---------------- Persist + alerts ----------------
async function raiseAlert(t, a) {
  const r = await t.query(`INSERT INTO ops_alerts (category, alert_type, entity_ref, severity, title, message, recommended_action, link) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE occurrences = occurrences + 1, last_seen = UTC_TIMESTAMP(), severity = VALUES(severity), message = VALUES(message), recommended_action = VALUES(recommended_action)`,
  [a.category, a.type, a.ref, a.severity, a.title.slice(0, 160), a.message.slice(0, 600), (a.action || '').slice(0, 300) || null, a.link || null]);
  return r.affectedRows === 1; // 1 = newly inserted, 2 = grouped into existing open alert
}
async function resolveAlert(t, type, ref) {
  await t.query("UPDATE ops_alerts SET status = 'RESOLVED', resolved_at = UTC_TIMESTAMP() WHERE alert_type = ? AND entity_ref = ? AND status <> 'RESOLVED'", [type, ref]);
}

let busy = false; let again = false;
async function recomputeAll(reason = 'EVENT') {
  if (busy) { again = true; return null; }
  busy = true;
  try {
    const ctx = await loadContext();
    const { notify } = require('./notify');
    const out = [];
    await db.tx(async (t) => {
      for (const item of ctx.items) {
        const e = evaluate(item, ctx.cfg, ctx.today);
        out.push({ productId: item.product.id, ...e });
        const sku = item.product.sku;
        await t.query('REPLACE INTO inventory_risk (product_id, computed_at, risk_level, risk_score, snapshot) VALUES (?, UTC_TIMESTAMP(), ?, ?, ?)', [item.product.id, e.level, e.score, JSON.stringify(e)]);
        // Recommendation: one OPEN per product, updated in place (prevents duplicate replenishment requests)
        if (e.recommendedQty > 0) {
          const urgency = e.level === 'CRITICAL' ? 'CRITICAL' : (e.level === 'HIGH' ? 'HIGH' : 'MEDIUM');
          const vals = [e.supplier ? e.supplier.supplierId : null, e.recommendedQty, e.orderBy, e.supplier ? addDays(ctx.today, e.supplier.leadDays) : null, e.estCostPaise, urgency, e.expedite ? 1 : 0, JSON.stringify({ reasons: e.reasons, actions: e.actions, safetyMethod: e.safetyMethod }), JSON.stringify(e.alternatives)];
          const open = await t.one("SELECT id FROM replenishment_recommendations WHERE product_id = ? AND status = 'OPEN' FOR UPDATE", [item.product.id]);
          if (open) await t.query('UPDATE replenishment_recommendations SET supplier_id=?, qty=?, order_by=?, expected_arrival=?, est_cost_paise=?, urgency=?, expedite=?, reasons=?, alternatives=? WHERE id = ?', [...vals, open.id]);
          else await t.query('INSERT INTO replenishment_recommendations (supplier_id, qty, order_by, expected_arrival, est_cost_paise, urgency, expedite, reasons, alternatives, product_id) VALUES (?,?,?,?,?,?,?,?,?,?)', [...vals, item.product.id]);
        } else {
          await t.query("UPDATE replenishment_recommendations SET status = 'SUPERSEDED' WHERE product_id = ? AND status = 'OPEN'", [item.product.id]);
        }
        if (e.level === 'CRITICAL' || e.level === 'HIGH') {
          const isNew = await raiseAlert(t, { category: 'INVENTORY', type: 'STOCKOUT_RISK', ref: sku, severity: e.level === 'CRITICAL' ? 'CRITICAL' : 'HIGH', title: `${e.level === 'CRITICAL' ? 'Critical' : 'High'} stock-out risk · ${item.product.name}`,
            message: e.reasons.join(' '), action: e.actions[0] || null, link: `/admin/#/inventory-intel/${item.product.id}` });
          if (isNew) await notify(t, { audience: 'ADMIN', type: 'STOCKOUT_RISK', title: `${e.level === 'CRITICAL' ? 'Critical' : 'High'} stock-out risk: ${item.product.name}`, body: e.reasons[0], link: `/admin/#/inventory-intel/${item.product.id}` });
        } else await resolveAlert(t, 'STOCKOUT_RISK', sku);
        if (e.level === 'OVERSTOCKED') await raiseAlert(t, { category: 'INVENTORY', type: 'OVERSTOCK', ref: sku, severity: 'LOW', title: `Overstock · ${item.product.name}`, message: e.reasons.join(' '), action: e.actions[0], link: `/admin/#/inventory-intel/${item.product.id}` });
        else await resolveAlert(t, 'OVERSTOCK', sku);
      }
      t.after(() => rt.toOps('inventory:risk', { reason, at: new Date().toISOString() }));
    });
    return out;
  } finally {
    busy = false;
    if (again) { again = false; setTimeout(() => recomputeAll('EVENT').catch((e) => console.error('[risk]', e.message)), 500); }
  }
}

// Event-driven refresh after any stock movement (debounced, off the request path)
let debounce = null;
inventory.onChange(() => {
  if (process.env.NODE_ENV === 'test') return; // tests call recomputeAll() explicitly
  clearTimeout(debounce);
  debounce = setTimeout(() => recomputeAll('STOCK_CHANGE').catch((e) => console.error('[risk]', e.message)), 1500);
  if (debounce.unref) debounce.unref();
});

/** Risk-based cycle-count priorities. */
async function cycleCountPlan() {
  const rows = await db.query(`SELECT p.id, p.sku, p.name, p.price_paise, ib.on_hand, ib.last_counted_at, r.risk_level, r.snapshot,
      (SELECT COUNT(*) FROM inventory_counts c WHERE c.product_id = p.id AND c.discrepancy <> 0) AS discrepancies
    FROM products p JOIN inventory_balances ib ON ib.product_id = p.id LEFT JOIN inventory_risk r ON r.product_id = p.id WHERE p.is_active = 1`);
  const maxV = Math.max(1, ...rows.map((r) => r.price_paise * r.on_hand));
  return rows.map((r) => {
    const s = r.snapshot ? parse(r.snapshot) : {};
    const why = []; let score = 0;
    if (s.abc === 'A') { score += 30; why.push('class A (high value)'); }
    const value = r.price_paise * r.on_hand; score += Math.round((value / maxV) * 15); if (value / maxV > 0.5) why.push('high stock value');
    if ((s.forecastDaily || 0) >= 3) { score += 15; why.push('fast moving'); }
    if (r.discrepancies > 0) { score += Math.min(25, r.discrepancies * 12); why.push(`${r.discrepancies} past discrepancy(ies)`); }
    if (['CRITICAL', 'HIGH'].includes(r.risk_level)) { score += 20; why.push(`${r.risk_level.toLowerCase()} shortage risk`); }
    const since = r.last_counted_at ? Math.round((Date.now() - new Date(r.last_counted_at)) / 86400000) : null;
    if (since == null || since > 30) { score += 10; why.push(since == null ? 'never counted' : `last counted ${since} days ago`); }
    return { productId: r.id, sku: r.sku, name: r.name, onHand: r.on_hand, lastCountedAt: r.last_counted_at, score: Math.min(100, score), why };
  }).sort((a, b) => b.score - a.score);
}

module.exports = { evaluate, loadContext, recomputeAll, supplierStats, classify, cycleCountPlan, raiseAlert, resolveAlert, Z };
