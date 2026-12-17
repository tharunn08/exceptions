'use strict';
/**
 * Demand forecasting service: builds daily demand history (actual orders + labelled demo history),
 * runs the forecaster for every product, persists results and evaluation metrics, then triggers
 * risk/replenishment recalculation. Runs on a schedule / on demand — never inside checkout.
 */
const db = require('../db');
const settings = require('./settings');
const { forecastProduct } = require('../analytics/forecaster');
const M = require('../analytics/models');

const IST = 330; // minutes
const istDate = (d = new Date()) => new Date(d.getTime() + IST * 60000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** Rebuild ACTUAL demand rows from real (non-demo) orders. Cancelled units are tracked but not counted as sales. */
async function refreshActualDemand(days) {
  const from = addDays(istDate(), -days);
  const rows = await db.query(
    `SELECT oi.product_id, DATE(o.created_at + INTERVAL ${IST} MINUTE) AS d,
            SUM(CASE WHEN s.status <> 'CANCELLED' THEN pi.quantity ELSE 0 END) AS units,
            SUM(CASE WHEN s.status = 'CANCELLED' THEN pi.quantity ELSE 0 END) AS cancelled,
            COUNT(DISTINCT o.id) AS orders, MAX(oi.unit_price_paise) AS price
       FROM orders o JOIN shipments s ON s.order_id = o.id AND s.direction = 'FORWARD'
       JOIN shipment_packages sp ON sp.shipment_id = s.id JOIN package_items pi ON pi.package_id = sp.id
       JOIN order_items oi ON oi.id = pi.order_item_id
      WHERE o.is_demo = 0 AND o.created_at >= ? GROUP BY oi.product_id, d`, [`${from} 00:00:00`]);
  const returns = await db.query(
    `SELECT oi.product_id, DATE(r.created_at + INTERVAL ${IST} MINUTE) AS d, SUM(ri.quantity) AS q
       FROM returns r JOIN return_items ri ON ri.return_id = r.id JOIN order_items oi ON oi.id = ri.order_item_id
      WHERE r.status NOT IN ('RETURN_REJECTED') AND r.created_at >= ? GROUP BY oi.product_id, d`, [`${from} 00:00:00`]);
  const stockouts = await db.query(
    `SELECT product_id, DATE(created_at + INTERVAL ${IST} MINUTE) AS d FROM inventory_movements
      WHERE created_at >= ? AND on_hand_after IS NOT NULL AND on_hand_after - reserved_after <= 0 GROUP BY product_id, d`, [`${from} 00:00:00`]);
  const key = (p, d) => `${p}|${d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)}`;
  const map = new Map();
  const get = (p, d) => { const k = key(p, d); if (!map.has(k)) map.set(k, { p, d: k.split('|')[1], units: 0, cancelled: 0, orders: 0, returned: 0, stockout: 0, price: null }); return map.get(k); };
  rows.forEach((r) => Object.assign(get(r.product_id, r.d), { units: Number(r.units), cancelled: Number(r.cancelled), orders: Number(r.orders), price: r.price }));
  returns.forEach((r) => { get(r.product_id, r.d).returned = Number(r.q); });
  stockouts.forEach((r) => { get(r.product_id, r.d).stockout = 1; });
  await db.tx(async (t) => {
    await t.query("DELETE FROM demand_daily WHERE source = 'ACTUAL' AND day >= ?", [from]);
    for (const v of map.values()) {
      await t.query(`INSERT INTO demand_daily (product_id, day, source, units, orders, cancelled_units, returned_units, stockout, price_paise) VALUES (?,?, 'ACTUAL', ?,?,?,?,?,?)`,
        [v.p, v.d, v.units, v.orders, v.cancelled, v.returned, v.stockout, v.price]);
    }
  });
  return map.size;
}

async function upliftFor(product, from, h) {
  const promos = await db.query(`SELECT starts_on, ends_on, uplift_pct FROM promotion_events
     WHERE (product_id = ? OR category_id = ? OR (product_id IS NULL AND category_id IS NULL)) AND ends_on >= ? AND starts_on <= ?`,
  [product.id, product.category_id, from, addDays(from, h)]);
  return Array.from({ length: h }, (_, i) => {
    const d = addDays(from, i);
    return 1 + promos.filter((p) => String(p.starts_on) <= d && String(p.ends_on) >= d).reduce((s, p) => s + p.uplift_pct, 0) / 100;
  });
}

/** Daily series for one product: sum of sources, stock-out days imputed from neighbouring days. */
function buildSeries(rows, from, to) {
  const byDay = new Map();
  for (const r of rows) {
    const d = String(r.day).slice(0, 10);
    const cur = byDay.get(d) || { units: 0, promo: 0, stockout: 0, sources: new Set() };
    cur.units += r.units; cur.promo = cur.promo || r.promo; cur.stockout = cur.stockout || r.stockout;
    if (r.units > 0) cur.sources.add(r.source);
    byDay.set(d, cur);
  }
  const y = []; const dow = []; const promo = []; const dates = []; const stock = []; const sources = new Set();
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const v = byDay.get(d) || { units: 0, promo: 0, stockout: 0, sources: new Set() };
    v.sources.forEach((s) => sources.add(s));
    y.push(v.units); promo.push(v.promo ? 1 : 0); stock.push(v.stockout); dates.push(d); dow.push(new Date(`${d}T00:00:00Z`).getUTCDay());
  }
  let imputed = 0;
  for (let i = 0; i < y.length; i++) {
    if (!stock[i]) continue;
    const nb = y.slice(Math.max(0, i - 7), i + 8).filter((_, j) => !stock[Math.max(0, i - 7) + j]);
    if (nb.length) { y[i] = Math.max(y[i], M.mean(nb)); imputed++; }
  }
  const firstNonZero = y.findIndex((v) => v > 0);
  return { y, dow, promo, dates, imputed, sources, historyDays: firstNonZero < 0 ? 0 : y.length - firstNonZero };
}

let running = null;

async function run(trigger = 'MANUAL') {
  if (running) return running;
  running = (async () => {
    const started = Date.now();
    const runRow = await db.query("INSERT INTO forecast_runs (trigger_source, status) VALUES (?, 'RUNNING')", [trigger]);
    const runId = runRow.insertId;
    try {
      const cfg = await settings.get('inventory');
      await refreshActualDemand(cfg.historyDays);
      const to = addDays(istDate(), -1); // last complete day
      const from = addDays(to, -(cfg.historyDays - 1));
      const products = await db.query('SELECT id, name, category_id, launched_on FROM products WHERE is_active = 1');
      const history = await db.query('SELECT product_id, day, source, units, promo, stockout FROM demand_daily WHERE day BETWEEN ? AND ?', [from, to]);
      const results = new Map();
      // Pass 1: products with own history
      for (const p of products) {
        const series = buildSeries(history.filter((h) => h.product_id === p.id), from, to);
        if (p.launched_on) series.historyDays = Math.min(series.historyDays, Math.max(0, Math.round((Date.parse(to) - Date.parse(p.launched_on)) / 86400000) + 1));
        results.set(p.id, { p, series });
      }
      const fcFrom = addDays(to, 1);
      for (const [, r] of results) {
        if (r.series.historyDays >= 35) r.fc = forecastProduct(r.series, { historyDays: r.series.historyDays, upliftByDay: await upliftFor(r.p, fcFrom, 90), imputedDays: r.series.imputed });
      }
      // Pass 2: new / limited-history products borrow the category median of products with enough history
      for (const [, r] of results) {
        if (r.fc) continue;
        const peers = [...results.values()].filter((o) => o.fc && o.p.category_id === r.p.category_id).map((o) => o.fc.avgDaily).sort((a, b) => a - b);
        const all = [...results.values()].filter((o) => o.fc).map((o) => o.fc.avgDaily).sort((a, b) => a - b);
        const med = (a) => (a.length ? a[Math.floor(a.length / 2)] : null);
        const categoryEstimate = peers.length ? med(peers) : (all.length ? med(all) * 0.5 : null);
        r.fc = forecastProduct(r.series, { historyDays: r.series.historyDays, upliftByDay: await upliftFor(r.p, fcFrom, 90), categoryEstimate, imputedDays: r.series.imputed });
        if (!peers.length && categoryEstimate != null && r.fc.sufficiency !== 'SUFFICIENT') r.fc.drivers.push('No same-category peers with history: used half the catalogue median as a conservative estimate.');
      }
      await db.tx(async (t) => {
        for (const [pid, r] of results) {
          const f = r.fc; const src = r.series.sources;
          const historySource = f.sufficiency === 'NONE' ? (f.method === 'CATEGORY_ESTIMATE' && f.avgDaily >= 0 ? 'CATEGORY' : 'NONE') : (src.has('ACTUAL') && src.has('DEMO') ? 'MIXED' : (src.has('ACTUAL') ? 'ACTUAL' : 'DEMO'));
          const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
          await t.query(`REPLACE INTO demand_forecasts (product_id, run_id, generated_at, method, history_source, sufficiency, history_days, avg_daily, forecast_daily, sd_daily, trend_per_week, cv,
              h7, h14, h30, h60, h90, h7_low, h7_high, h30_low, h30_high, daily_json, drivers) VALUES (?,?, UTC_TIMESTAMP(), ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [pid, runId, f.method, historySource, f.sufficiency, r.series.historyDays, r2(f.avgDaily), r2(f.forecastDaily), r2(f.sdDaily), r2(f.trendPerWeek), f.cv == null ? null : Math.round(f.cv * 1000) / 1000,
            r2(f.h7), r2(f.h14), r2(f.h30), r2(f.h60), r2(f.h90), r2(f.h7Low), r2(f.h7High), r2(f.h30Low), r2(f.h30High),
            JSON.stringify(f.daily.map((v) => Math.round(v * 100) / 100)), JSON.stringify({ label: f.label, notes: f.drivers, historyFrom: from, historyTo: to })]);
          for (const e of f.evaluations) {
            await t.query('INSERT INTO forecast_evaluations (run_id, product_id, method, mae, rmse, wape, bias, points, is_selected, is_baseline) VALUES (?,?,?,?,?,?,?,?,?,?)',
              [runId, pid, e.method, r2(e.mae), r2(e.rmse), e.wape == null ? null : Math.round(e.wape * 10000) / 10000, r2(e.bias), e.points, e.selected ? 1 : 0, e.baseline ? 1 : 0]);
          }
        }
        await t.query("UPDATE forecast_runs SET status = 'COMPLETED', products = ?, duration_ms = ?, finished_at = UTC_TIMESTAMP() WHERE id = ?", [results.size, Date.now() - started, runId]);
      });
      await require('./risk').recomputeAll('FORECAST_RUN');
      return { runId, products: results.size, durationMs: Date.now() - started };
    } catch (e) {
      await db.query("UPDATE forecast_runs SET status = 'FAILED', error = ?, finished_at = UTC_TIMESTAMP() WHERE id = ?", [String(e.message).slice(0, 500), runId]);
      throw e;
    }
  })().finally(() => { running = null; });
  return running;
}

/** Detail for charts: last 90 days of history (by source) + 90-day forecast + model comparison. */
async function productDetail(productId) {
  const f = await db.one('SELECT * FROM demand_forecasts WHERE product_id = ?', [productId]);
  if (!f) return null;
  const to = addDays(istDate(), -1); const from = addDays(to, -89);
  const hist = await db.query('SELECT day, source, units, stockout, promo FROM demand_daily WHERE product_id = ? AND day BETWEEN ? AND ? ORDER BY day', [productId, from, to]);
  const evals = await db.query('SELECT method, mae, rmse, wape, bias, points, is_selected, is_baseline FROM forecast_evaluations WHERE run_id = ? AND product_id = ? ORDER BY (wape IS NULL), wape, mae', [f.run_id, productId]);
  const days = []; for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const pick = (src) => days.map((d) => hist.filter((h) => String(h.day).slice(0, 10) === d && h.source === src).reduce((s, h) => s + h.units, 0));
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const daily = parse(f.daily_json);
  return {
    forecast: { ...f, daily_json: undefined, daily, drivers: (parse(f.drivers) || {}).notes || [], driverInfo: parse(f.drivers) },
    history: { days, actual: pick('ACTUAL'), demo: pick('DEMO'), stockoutDays: days.filter((d) => hist.some((h) => String(h.day).slice(0, 10) === d && h.stockout)) },
    forecastDays: daily.map((_, i) => addDays(to, i + 1)),
    evaluations: evals,
  };
}

let timer = null;
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      const cfg = await settings.get('inventory');
      const last = await db.one("SELECT started_at FROM forecast_runs WHERE status = 'COMPLETED' ORDER BY id DESC LIMIT 1");
      if (!last || Date.now() - new Date(last.started_at).getTime() > cfg.forecastRefreshMinutes * 60000) await run(last ? 'SCHEDULE' : 'STARTUP');
    } catch (e) { console.error('[forecast]', e.message); }
  };
  setTimeout(tick, 8000).unref();
  timer = setInterval(tick, 10 * 60000); timer.unref();
}

function stopScheduler() { if (timer) clearInterval(timer); timer = null; }

module.exports = { run, refreshActualDemand, productDetail, startScheduler, stopScheduler, istDate, addDays, buildSeries };
