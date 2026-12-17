'use strict';
/**
 * Inventory Copilot — rule-based, no language model.
 * Questions are matched to a fixed set of intents; every answer is built from database rows
 * (inventory_risk, demand_forecasts, replenishment_recommendations, supplier stats, dispatch queue).
 * Anything that would commit money comes back as a proposal: a person must approve it.
 */
const db = require('../db');
const risk = require('./risk');

const ENGINE = 'Rule-based assistant (no AI model). Answers come straight from your inventory, forecast, supplier and dispatch records.';
const rupees = (p) => `₹${(Number(p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

const INTENTS = [
  { id: 'reorder', test: /\b(re-?order|replenish|buy|purchase|what should i order|po)\b/ },
  { id: 'stockout', test: /\b(stock ?-?out|run(ning)? out|shortage|at risk|critical|low stock)\b/ },
  { id: 'overstock', test: /\b(overstock|dead stock|slow|excess|not selling)\b/ },
  { id: 'supplier', test: /\b(supplier|vendor|lead time|on[- ]time|reliab)/ },
  { id: 'forecast', test: /\b(forecast|demand|predict|expect|next (week|month)|sell)\b/ },
  { id: 'why', test: /\b(why|explain|reason)\b/ },
  { id: 'dispatch', test: /\b(dispatch|unassigned|agent|driver|deliver(y|ies)|capacity|queue)\b/ },
  { id: 'abc', test: /\b(abc|xyz|class(ification)?)\b/ },
];
const HELP = ['Which products will run out soon?', 'What should I reorder this week?', 'Which supplier is most reliable?', 'Forecast for Wireless Mouse', 'Why is the speaker critical?', 'Any overstock or dead stock?', 'How is dispatch doing?'];

async function products() {
  return db.query(`SELECT p.id, p.sku, p.name, r.risk_level, r.snapshot FROM products p LEFT JOIN inventory_risk r ON r.product_id = p.id WHERE p.is_active = 1`);
}

/** Find a product mentioned in the question by SKU or by overlapping name words. */
function matchProduct(q, list) {
  const lower = q.toLowerCase();
  const bySku = list.find((p) => lower.includes(p.sku.toLowerCase()));
  if (bySku) return bySku;
  const words = lower.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
  let best = null; let bestScore = 0;
  for (const p of list) {
    const pw = p.name.toLowerCase().split(/\s+/);
    const score = pw.filter((w) => words.some((x) => x === w || (x.length > 3 && w.startsWith(x.slice(0, -1))))).length;
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return bestScore > 0 ? best : null;
}

async function ask(question) {
  const q = String(question || '').trim().slice(0, 300);
  if (!q) return { engine: ENGINE, answer: ['Ask about stock-outs, reorders, suppliers, forecasts, overstock or dispatch.'], suggestions: HELP };
  const list = await products();
  const product = matchProduct(q, list);
  const lower = q.toLowerCase();
  let intent = (INTENTS.find((i) => i.test.test(lower)) || {}).id;
  if (product && (!intent || intent === 'stockout') && /\bwhy|explain|reason/.test(lower)) intent = 'why';
  if (product && !intent) intent = 'why';
  if (!intent) return { engine: ENGINE, answer: [`I can't match "${q}" to a question I know how to answer from your data.`, 'Try one of these:'], suggestions: HELP };

  const out = { engine: ENGINE, intent, answer: [], table: null, sources: [], proposals: [] };
  const snap = (p) => (p && p.snapshot ? parse(p.snapshot) : null);

  if (intent === 'stockout') {
    const rows = list.filter((p) => ['CRITICAL', 'HIGH', 'MEDIUM'].includes(p.risk_level)).map((p) => ({ p, s: snap(p) }))
      .sort((a, b) => b.s.score - a.s.score);
    out.sources.push('inventory_risk', 'demand_forecasts', 'purchase_orders');
    if (!rows.length) out.answer.push('No product is projected to run short within its lead time plus review period.');
    else {
      out.answer.push(`${rows.length} product(s) need attention:`);
      out.table = { columns: ['Product', 'Risk', 'Available', 'Runs out', 'Shortfall'], rows: rows.map(({ p, s }) => [p.name, p.risk_level, s.available, s.depletionDate || '—', s.shortageQty || 0]) };
      const top = rows[0];
      out.answer.push(`Most urgent: ${top.p.name} — ${top.s.reasons[0]}`);
    }
  } else if (intent === 'reorder') {
    const recs = await db.query(`SELECT r.id, r.qty, r.order_by, r.est_cost_paise, r.urgency, r.expedite, p.name, p.sku, s.name AS supplier, s.id AS supplier_id, p.id AS product_id
                                   FROM replenishment_recommendations r JOIN products p ON p.id = r.product_id LEFT JOIN suppliers s ON s.id = r.supplier_id
                                  WHERE r.status = 'OPEN' ${product ? 'AND r.product_id = ?' : ''} ORDER BY FIELD(r.urgency,'CRITICAL','HIGH','MEDIUM','LOW'), r.order_by`, product ? [product.id] : []);
    out.sources.push('replenishment_recommendations', 'supplier_products');
    if (!recs.length) out.answer.push(product ? `No open reorder recommendation for ${product.name}: current stock and open orders cover its target level.` : 'No open reorder recommendations. Stock and open purchase orders cover current targets.');
    else {
      const total = recs.reduce((a, r) => a + Number(r.est_cost_paise), 0);
      out.answer.push(`${recs.length} recommended order(s), about ${rupees(total)} in total. Each becomes a draft purchase order only if you approve it.`);
      out.table = { columns: ['Product', 'Qty', 'Supplier', 'Order by', 'Est. cost', 'Urgency'], rows: recs.map((r) => [r.name, r.qty, r.supplier || '—', r.order_by, rupees(r.est_cost_paise), r.urgency + (r.expedite ? ' · expedite' : '')]) };
      out.proposals = recs.filter((r) => r.supplier_id).map((r) => ({ kind: 'CREATE_DRAFT_PO', recommendationId: r.id, label: `Draft PO: ${r.qty} × ${r.name} from ${r.supplier}`, requiresApproval: true }));
    }
  } else if (intent === 'overstock') {
    const rows = list.filter((p) => p.risk_level === 'OVERSTOCKED').map((p) => ({ p, s: snap(p) }));
    out.sources.push('inventory_risk', 'demand_daily');
    if (!rows.length) out.answer.push('No product is above the overstock threshold.');
    else {
      const value = rows.reduce((a, r) => a + r.s.excessValuePaise, 0);
      out.answer.push(`${rows.length} overstocked product(s), roughly ${rupees(value)} of stock above target (valued at cost).`);
      out.table = { columns: ['Product', 'Available', 'Days of cover', 'Excess units', 'Suggested action'], rows: rows.map(({ p, s }) => [p.name, s.available, s.coverageDays ?? 'no sales', s.excessUnits, s.actions[1] || s.actions[0] || '—']) };
    }
  } else if (intent === 'supplier') {
    const stats = (await risk.supplierStats()).filter((s) => s.is_active);
    out.sources.push('purchase_orders', 'purchase_order_items', 'supplier_disruptions');
    const scored = stats.filter((s) => s.reliabilityScore != null).sort((a, b) => b.reliabilityScore - a.reliabilityScore);
    if (!scored.length) out.answer.push('Not enough completed deliveries to score any supplier yet (3 needed).');
    else {
      out.answer.push(`Most reliable: ${scored[0].name} (score ${scored[0].reliabilityScore}/100 from ${scored[0].scoreBasis}).`);
      const worst = scored[scored.length - 1];
      if (scored.length > 1) out.answer.push(`Least reliable: ${worst.name} — on time ${worst.metrics.onTimePct}% of the time, fill rate ${worst.metrics.fillRatePct}%.`);
      out.table = { columns: ['Supplier', 'Score', 'On time', 'OTIF', 'Fill rate', 'Avg lead'], rows: stats.map((s) => [s.name, s.reliabilityScore ?? 'n/a', s.metrics.onTimePct != null ? `${s.metrics.onTimePct}%` : '—', s.metrics.otifPct != null ? `${s.metrics.otifPct}%` : '—', s.metrics.fillRatePct != null ? `${s.metrics.fillRatePct}%` : '—', s.metrics.avgLeadDays != null ? `${s.metrics.avgLeadDays} d` : '—']) };
    }
    if (stats.some((s) => s.is_demo)) out.answer.push('Supplier history shown is demonstration data.');
  } else if (intent === 'forecast') {
    out.sources.push('demand_forecasts', 'forecast_evaluations');
    const fcs = await db.query(`SELECT f.*, p.name FROM demand_forecasts f JOIN products p ON p.id = f.product_id ${product ? 'WHERE f.product_id = ?' : ''} ORDER BY f.h30 DESC`, product ? [product.id] : []);
    if (!fcs.length) out.answer.push('No forecast has been generated yet. Run the forecast from Demand Forecasting.');
    else if (product) {
      const f = fcs[0];
      out.answer.push(`${f.name}: about ${Math.round(f.h7)} units in the next 7 days and ${Math.round(f.h30)} in 30 days${f.h30_low != null ? ` (80% range ${Math.round(f.h30_low)}–${Math.round(f.h30_high)})` : ''}.`);
      out.answer.push(`Method: ${f.method}, chosen because it had the lowest error when tested on past weeks. History: ${f.history_days} days (${f.history_source.toLowerCase()} data), sufficiency ${f.sufficiency.toLowerCase()}.`);
      for (const d of ((parse(f.drivers) || {}).notes || []).slice(0, 3)) out.answer.push(`• ${d}`);
    } else {
      out.answer.push('Expected demand for the next 30 days:');
      out.table = { columns: ['Product', 'Next 7 d', 'Next 30 d', 'Method', 'Data'], rows: fcs.map((f) => [f.name, Math.round(f.h7), Math.round(f.h30), f.method, `${f.history_source.toLowerCase()} · ${f.sufficiency.toLowerCase()}`]) };
    }
  } else if (intent === 'why') {
    if (!product) out.answer.push('Name the product, for example "Why is the Desk Lamp overstocked?"');
    else {
      const s = snap(product);
      out.sources.push('inventory_risk');
      if (!s) out.answer.push(`${product.name} has not been scored yet.`);
      else {
        out.answer.push(`${product.name} is ${product.risk_level.replace('_', ' ').toLowerCase()} (score ${s.score}/100).`);
        for (const r of s.reasons) out.answer.push(`• ${r}`);
        out.answer.push(`Safety stock ${s.safetyStock} · reorder point ${s.reorderPoint} · target ${s.targetLevel}. ${s.safetyMethod}.`);
        for (const a of s.actions) out.answer.push(`→ ${a}`);
      }
    }
  } else if (intent === 'abc') {
    out.sources.push('inventory_risk', 'demand_daily');
    out.table = { columns: ['Product', 'ABC', 'XYZ', 'Risk'], rows: list.map((p) => { const s = snap(p) || {}; return [p.name, s.abc || '—', s.xyz || '—', p.risk_level || '—']; }) };
    out.answer.push('A = top 80% of consumption value, B = next 15%, C = rest. X = steady demand (CV < 0.5), Y = variable, Z = erratic, N = no demand.');
  } else if (intent === 'dispatch') {
    const m = await require('./dispatch').metrics();
    out.sources.push('dispatch_jobs', 'dispatch_decisions', 'driver_assignments');
    const k = m.kpis;
    out.answer.push(`${k.pending} shipment(s) queued, ${k.waitingCapacity} waiting for agent capacity, ${k.failed} failed.`);
    out.answer.push(`${k.activeAgents} agent(s) on duty with ${k.availableCapacity} free slot(s); ${k.overloaded} at full capacity.`);
    if (k.approachingDeadline) out.answer.push(`${k.approachingDeadline} shipment(s) are due within 24 hours.`);
    if (k.waitingCapacity) out.answer.push('→ Bring another agent on duty or raise capacity limits in Dispatch Intelligence.');
  }
  return out;
}

module.exports = { ask, matchProduct, ENGINE, HELP };
