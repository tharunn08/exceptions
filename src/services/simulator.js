'use strict';
/**
 * Crisis simulator — "what happens if…" on a copy of the current state.
 * Reads live data once, applies the scenario to an in-memory clone and runs the same risk engine.
 * Nothing here writes to inventory, orders, POs or assignments; only saved scenarios are stored.
 */
const db = require('../db');
const risk = require('./risk');
const { badRequest } = require('../lib/util');

const clone = (o) => JSON.parse(JSON.stringify(o));
const LEVELS = ['CRITICAL', 'HIGH', 'MEDIUM', 'HEALTHY', 'OVERSTOCKED', 'INSUFFICIENT_DATA'];

function normalise(raw = {}) {
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const ids = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50) : []);
  return {
    demandPct: num(raw.demandPct, 0, -90, 500), // +50 = demand 1.5×
    categoryId: raw.categoryId ? Number(raw.categoryId) : null, // limit demand change to one category
    supplierDelayDays: num(raw.supplierDelayDays, 0, 0, 60),
    delayedSupplierIds: ids(raw.delayedSupplierIds), // empty = all suppliers
    unavailableSupplierIds: ids(raw.unavailableSupplierIds),
    agentsOffDuty: num(raw.agentsOffDuty, 0, 0, 100),
    orderSurgePct: num(raw.orderSurgePct, 0, 0, 1000),
    turnsPerDay: num(raw.turnsPerDay, 3, 1, 12), // assumption: deliveries per capacity slot per day
    horizonDays: num(raw.horizonDays, 30, 7, 60),
  };
}

function summarise(results) {
  const by = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  let shortage = 0; let lost = 0; let spend = 0;
  for (const r of results) { by[r.level] += 1; shortage += r.shortageQty; lost += r.lostSalesPaise; spend += r.estCostPaise; }
  return { byLevel: by, shortageUnits: shortage, lostSalesPaise: lost, reorderSpendPaise: spend, atRisk: by.CRITICAL + by.HIGH };
}

async function dispatchCapacity(s, dailyDemandUnits) {
  const agents = await db.query(`SELECT da.max_active_shipments AS cap FROM delivery_agents da JOIN users u ON u.id = da.user_id
                                  WHERE u.is_active = 1 AND da.availability <> 'OFF_DUTY' AND da.auto_dispatch_enabled = 1 ORDER BY da.max_active_shipments DESC`);
  const ipo = await db.one(`SELECT AVG(n) AS a FROM (SELECT SUM(oi.quantity) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.is_demo = 0 GROUP BY oi.order_id) x`);
  const unitsPerOrder = ipo && ipo.a ? Number(ipo.a) : 1;
  const ordersPerDay = (n) => Math.round((n / unitsPerOrder) * 10) / 10;
  const remaining = agents.slice(Math.min(agents.length, s.agentsOffDuty)); // assume the largest-capacity agents drop out first (worst case)
  const capBase = agents.reduce((a, x) => a + x.cap, 0) * s.turnsPerDay;
  const capScen = remaining.reduce((a, x) => a + x.cap, 0) * s.turnsPerDay;
  const baseOrders = ordersPerDay(dailyDemandUnits.base);
  const scenOrders = ordersPerDay(dailyDemandUnits.scenario) * (1 + s.orderSurgePct / 100);
  return {
    assumptions: { unitsPerOrder: Math.round(unitsPerOrder * 100) / 100, turnsPerDay: s.turnsPerDay, agentsRemoved: Math.min(agents.length, s.agentsOffDuty), note: 'Largest-capacity agents removed first (worst case).' },
    baseline: { agents: agents.length, dailyCapacity: capBase, ordersPerDay: baseOrders, backlogPerDay: Math.max(0, Math.round(baseOrders - capBase)) },
    scenario: { agents: remaining.length, dailyCapacity: capScen, ordersPerDay: Math.round(scenOrders * 10) / 10, backlogPerDay: Math.max(0, Math.round(scenOrders - capScen)),
      utilisationPct: capScen ? Math.round((scenOrders / capScen) * 100) : null },
  };
}

async function run(rawInputs) {
  const s = normalise(rawInputs);
  const ctx = await risk.loadContext(); // read-only snapshot of live data
  const factor = 1 + s.demandPct / 100;
  const base = []; const scen = [];
  let dBase = 0; let dScen = 0;
  for (const item of ctx.items) {
    const b = risk.evaluate(item, ctx.cfg, ctx.today);
    const x = clone(item);
    const affected = !s.categoryId || x.product.category_id === s.categoryId;
    if (x.forecast && affected && factor !== 1) {
      x.forecast.daily = x.forecast.daily.map((v) => v * factor);
      x.forecast.avg_daily = Number(x.forecast.avg_daily) * factor;
      if (x.forecast.sd_daily != null) x.forecast.sd_daily = Number(x.forecast.sd_daily) * factor;
    }
    const hit = (sid) => !s.delayedSupplierIds.length || s.delayedSupplierIds.includes(sid);
    x.supplierOptions = x.supplierOptions.filter((o) => !s.unavailableSupplierIds.includes(o.supplier_id))
      .map((o) => (hit(o.supplier_id) ? { ...o, extraDelayDays: (o.extraDelayDays || 0) + s.supplierDelayDays } : o));
    if (s.supplierDelayDays) {
      x.openPos = x.openPos.map((p) => ({ ...p, arrival: new Date(Date.parse(`${p.arrival}T00:00:00Z`) + s.supplierDelayDays * 86400000).toISOString().slice(0, 10) }));
    }
    const e = risk.evaluate(x, ctx.cfg, ctx.today);
    const strip = (r) => ({ level: r.level, score: r.score, depletionDate: r.depletionDate, shortageQty: r.shortageQty, lostSalesPaise: r.lostSalesPaise, recommendedQty: r.recommendedQty, estCostPaise: r.estCostPaise, supplier: r.supplier ? r.supplier.name : null, expedite: r.expedite, forecastDaily: r.forecastDaily });
    base.push(strip(b)); scen.push(strip(e));
    dBase += b.forecastDaily; dScen += e.forecastDaily;
    if (!x.supplierOptions.length && item.supplierOptions.length) scen[scen.length - 1].noSupplier = true;
  }
  const products = ctx.items.map((it, i) => ({ productId: it.product.id, sku: it.product.sku, name: it.product.name, baseline: base[i], scenario: scen[i], changed: base[i].level !== scen[i].level }));
  const dispatch = await dispatchCapacity(s, { base: dBase, scenario: dScen });
  const actions = [];
  const worse = products.filter((p) => LEVELS.indexOf(p.scenario.level) < LEVELS.indexOf(p.baseline.level) && ['CRITICAL', 'HIGH'].includes(p.scenario.level));
  if (worse.length) actions.push(`Place orders early for ${worse.slice(0, 5).map((p) => p.name).join(', ')}${worse.length > 5 ? ` and ${worse.length - 5} more` : ''}.`);
  const noSup = products.filter((p) => p.scenario.noSupplier);
  if (noSup.length) actions.push(`${noSup.length} product(s) lose every listed supplier — add an alternative supplier before this happens.`);
  if (dispatch.scenario.backlogPerDay > 0) actions.push(`Delivery capacity falls short by about ${dispatch.scenario.backlogPerDay} orders/day — bring agents on duty, raise capacity limits or hand overflow to a courier partner.`);
  if (!actions.length) actions.push('Current stock, open purchase orders and agent capacity absorb this scenario.');
  return { inputs: s, generatedAt: new Date().toISOString(), isolated: true, baseline: summarise(base), scenario: summarise(scen), products, dispatch, actions };
}

async function save({ name, inputs, actor }) {
  if (!name || name.trim().length < 3) throw badRequest('Name the scenario', { name: 'At least 3 characters' });
  const results = await run(inputs);
  const r = await db.query('INSERT INTO simulation_scenarios (name, inputs, results, created_by) VALUES (?,?,?,?)', [name.trim().slice(0, 140), JSON.stringify(results.inputs), JSON.stringify(results), actor.id]);
  return { id: r.insertId, ...results };
}

async function list() {
  return db.query(`SELECT s.id, s.name, s.inputs, s.created_at, u.full_name AS created_by,
                          JSON_EXTRACT(s.results, '$.scenario.atRisk') AS at_risk, JSON_EXTRACT(s.results, '$.scenario.lostSalesPaise') AS lost_sales
                     FROM simulation_scenarios s LEFT JOIN users u ON u.id = s.created_by ORDER BY s.id DESC LIMIT 30`);
}

module.exports = { run, save, list, normalise };
