'use strict';
/**
 * Checkpoint 2: inventory ledger, forecasting, risk, replenishment, purchase orders, reconciliation,
 * automated dispatch (incl. 100-order load, timeouts, rejection, no-agent, restart recovery), simulator, copilot.
 * Runs the real server against a real MariaDB/MySQL test database. Background workers are driven explicitly.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, Client } = require('./helpers');

let server; let base; let db; let dispatch; let risk; let forecasting; let orders; let settings;
const S = {};
const login = async (email, pw, portal) => { const c = new Client(base); await c.login(email, pw, portal); return c; };
const uid = () => Math.random().toString(36).slice(2, 8);
const ADDR = { line: '12, 4th Cross, Indiranagar', city: 'Bengaluru', state: 'Karnataka', pincode: '560038', lat: 12.9719, lng: 77.6412, locationSource: 'MAP_PIN', confirmed: true };

async function placeOrder(productSku, qty = 1, extra = {}) {
  const r = await orders.createOrder({ source: 'API', externalSource: 'TEST', externalReference: `T-${uid()}${uid()}`, contact: { name: 'Test Buyer', phone: '9876512345', email: 'buyer@example.com' },
    address: { ...ADDR, ...(extra.address || {}) }, items: [{ sku: productSku, quantity: qty }], paymentMethod: 'COD', actor: { id: null, role: 'TEST' }, isDemo: extra.isDemo, priority: extra.priority });
  return db.one("SELECT * FROM shipments WHERE order_id = ? AND direction = 'FORWARD'", [r.order.id]);
}
const liveAssignment = (shipmentId) => db.one("SELECT * FROM driver_assignments WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')", [shipmentId]);
const balance = (sku) => db.one('SELECT ib.* FROM inventory_balances ib JOIN products p ON p.id = ib.product_id WHERE p.sku = ?', [sku]);

before(async () => {
  await resetDb();
  server = await require('../server').start();
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  base = `http://127.0.0.1:${server.address().port}`;
  db = require('../src/db');
  dispatch = require('../src/services/dispatch');
  risk = require('../src/services/risk');
  forecasting = require('../src/services/forecasting');
  orders = require('../src/services/orders');
  settings = require('../src/services/settings');
  S.admin = await login('admin@shiptrack.demo', 'Admin@Test2026', 'ADMIN');
  S.support = await login('support@shiptrack.demo', 'Support@Test2026', 'ADMIN');
});

after(async () => {
  await new Promise((r) => server.close(r));
  require('../src/realtime').getIo().close();
  await db.pool.end();
});

test('01 migration 003 + labelled demo data seeded once', async () => {
  const sup = await db.query('SELECT code, is_demo FROM suppliers');
  assert.equal(sup.length, 4);
  assert.ok(sup.every((s) => s.is_demo === 1), 'demo suppliers are labelled');
  const dd = await db.one("SELECT COUNT(DISTINCT product_id) AS p, COUNT(*) AS n FROM demand_daily WHERE source = 'DEMO'");
  assert.equal(dd.p, 10);
  assert.ok(dd.n >= 1700);
  const actual = await db.one("SELECT COUNT(*) AS n FROM demand_daily WHERE source = 'ACTUAL'");
  assert.equal(actual.n, 0, 'demo data never recorded as actual');
  await require('../db/seed').seed({ log: () => {} });
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM suppliers')).n, 4, 'seed is idempotent');
  const demoMoves = await db.query("SELECT on_hand_before, on_hand_after, qty_on_hand_delta FROM inventory_movements WHERE reference_type = 'DEMO'");
  assert.ok(demoMoves.length > 0 && demoMoves.every((m) => m.on_hand_after - m.on_hand_before === m.qty_on_hand_delta), 'demo stock changes are ledgered');
});

test('02 forecast run: model selection by backtest, baseline kept, intervals, sufficiency', async () => {
  const out = await forecasting.run('MANUAL');
  assert.equal(out.status || 'COMPLETED', 'COMPLETED');
  const fcs = await db.query('SELECT f.*, p.sku FROM demand_forecasts f JOIN products p ON p.id = f.product_id');
  assert.equal(fcs.length, 10);
  for (const f of fcs) {
    assert.ok(Number(f.h30) >= 0 && Number(f.h7) >= 0);
    assert.ok(['DEMO', 'MIXED', 'ACTUAL', 'CATEGORY', 'NONE'].includes(f.history_source));
  }
  const charger = fcs.find((f) => f.sku === 'MOB-CH-001');
  assert.equal(charger.sufficiency, 'LIMITED', 'new product flagged as limited history');
  const evals = await db.query('SELECT product_id, SUM(is_selected) AS sel, SUM(is_baseline) AS base, COUNT(*) AS n FROM forecast_evaluations WHERE run_id = (SELECT MAX(id) FROM forecast_runs) GROUP BY product_id');
  const full = evals.filter((e) => e.n > 1);
  assert.ok(full.length >= 8);
  assert.ok(full.every((e) => Number(e.sel) === 1 && Number(e.base) === 1), 'one selected model and a baseline per product');
  const acc = await S.admin.get('/api/admin/intel/forecast-accuracy');
  assert.equal(acc.status, 200);
  assert.match(acc.body.summary.dataLabel, /Demonstration/);
  const sel = acc.body.items.filter((i) => i.selected && i.baseline && i.selected.wape != null);
  assert.ok(sel.every((i) => i.selected.wape <= i.baseline.wape + 1e-9), 'selected model never worse than baseline on backtest');
});

test('03 stock-out maths: depletion, shortfall, safety stock, MOQ / pack rounding', () => {
  const x = {
    product: { name: 'P', price_paise: 10000, unit_cost_paise: 6000 }, balance: { on_hand: 25, reserved: 5, quarantined: 0 },
    forecast: { daily: Array(90).fill(5), avg_daily: 5, sd_daily: 1.5, sufficiency: 'SUFFICIENT', method: 'SMA_28' },
    supplierOptions: [{ supplier_id: 1, name: 'S1', lead_time_days: 7, moq: 30, pack_size: 12, is_preferred: 1, unit_cost_paise: 6000, avgLead: null, leadSd: null, extraDelayDays: 0, reliabilityScore: 90 }],
    openPos: [], cls: { abc: 'A', xyz: 'X' }, lastSaleDaysAgo: 1,
  };
  const cfg = settings.DEFAULTS.inventory;
  const e = risk.evaluate(x, cfg, '2026-12-01');
  assert.equal(e.available, 20);
  assert.equal(e.daysToDepletion, 4, '20 units at 5/day: zero after day 3, short on day 4');
  assert.equal(e.depletionDate, '2026-12-05');
  assert.equal(e.shortageQty, 15, 'unmet demand before a 7-day replenishment = 35 − 20');
  assert.equal(e.level, 'CRITICAL');
  assert.equal(e.safetyStock, Math.ceil(risk.Z(0.98) * Math.sqrt(7 * 1.5 ** 2)));
  assert.equal(e.reorderPoint, 35 + e.safetyStock);
  assert.ok(e.recommendedQty >= 30 && e.recommendedQty % 12 === 0, 'rounded to MOQ and pack size');
  assert.ok(e.reasons.length && e.actions.length);
  // Incoming PO before stock-out removes the shortage
  const withPo = risk.evaluate({ ...x, openPos: [{ remaining: 60, status: 'ORDERED', arrival: '2026-12-02' }] }, cfg, '2026-12-01');
  assert.equal(withPo.shortageQty, 0);
  assert.notEqual(withPo.level, 'CRITICAL');
  // No history at all → insufficient data, never a fabricated prediction
  const none = risk.evaluate({ ...x, forecast: null }, cfg, '2026-12-01');
  assert.equal(none.level, 'INSUFFICIENT_DATA');
});

test('04 risk recompute keeps a single open recommendation per product', async () => {
  await risk.recomputeAll('TEST');
  await risk.recomputeAll('TEST');
  const dup = await db.query("SELECT product_id, COUNT(*) AS n FROM replenishment_recommendations WHERE status = 'OPEN' GROUP BY product_id HAVING n > 1");
  assert.equal(dup.length, 0);
  const levels = await db.query('SELECT p.sku, r.risk_level FROM inventory_risk r JOIN products p ON p.id = r.product_id');
  const by = Object.fromEntries(levels.map((l) => [l.sku, l.risk_level]));
  assert.equal(by['AUD-SP-001'], 'CRITICAL', 'speaker scenario: 9 units vs ~3.5/day with 6-day lead');
  assert.equal(by['HOM-DL-001'], 'OVERSTOCKED');
  const alert = await db.one("SELECT * FROM ops_alerts WHERE alert_type = 'STOCKOUT_RISK' AND entity_ref = 'AUD-SP-001' AND status = 'OPEN'");
  assert.ok(alert && alert.occurrences >= 2, 'repeat detections are grouped into one alert');
  const list = await S.support.get('/api/admin/intel/risk');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 10);
});

test('05 purchase order lifecycle: approval, partial + full receipt, idempotent GRN, ledger', async () => {
  const pid = (await db.one("SELECT id FROM products WHERE sku = 'AUD-SP-001'")).id;
  const rec = await db.one("SELECT * FROM replenishment_recommendations WHERE product_id = ? AND status = 'OPEN'", [pid]);
  assert.ok(rec);
  const sup = await S.support.post(`/api/admin/intel/recommendations/${rec.id}/convert`, {});
  assert.equal(sup.status, 403, 'support cannot commit purchasing');
  const changed = await S.admin.post(`/api/admin/intel/recommendations/${rec.id}/convert`, { qty: rec.qty + 10 });
  assert.equal(changed.status, 400, 'changing the recommended quantity needs a reason');
  const c = await S.admin.post(`/api/admin/intel/recommendations/${rec.id}/convert`, { qty: rec.qty + 10, reason: 'Festival buffer' });
  assert.equal(c.status, 201, c.text);
  const again = await S.admin.post(`/api/admin/intel/recommendations/${rec.id}/convert`, {});
  assert.equal(again.body.poNumber, c.body.poNumber, 'converting twice returns the same PO');
  const po = c.body.poNumber;
  const ov = await db.one("SELECT * FROM recommendation_overrides WHERE entity_type = 'RECOMMENDATION' AND entity_ref = ?", [String(rec.id)]);
  assert.ok(ov && ov.reason === 'Festival buffer');
  const before = await balance('AUD-SP-001');
  assert.equal((await S.admin.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'ORDERED' })).status, 409, 'cannot skip approval');
  assert.equal((await S.admin.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'PENDING_APPROVAL' })).status, 200);
  assert.equal((await S.support.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'APPROVED' })).status, 403);
  assert.equal((await S.admin.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'APPROVED' })).status, 200);
  assert.equal((await S.admin.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'ORDERED', supplierReference: 'SUP-CONF-1' })).status, 200);
  assert.deepEqual(await balance('AUD-SP-001'), before, 'approval and ordering do not change stock');
  const d = await S.admin.get(`/api/admin/intel/purchase-orders/${po}`);
  const line = d.body.items[0];
  const total = line.qty_ordered;
  const r1 = await S.admin.post(`/api/admin/intel/purchase-orders/${po}/receive`, { lines: [{ poItemId: line.id, received: 10, damaged: 2 }], idempotencyKey: 'grn-test-1' });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.body.status, 'PARTIALLY_RECEIVED');
  const replay = await S.admin.post(`/api/admin/intel/purchase-orders/${po}/receive`, { lines: [{ poItemId: line.id, received: 10, damaged: 2 }], idempotencyKey: 'grn-test-1' });
  assert.equal(replay.body.idempotent, true);
  const mid = await balance('AUD-SP-001');
  assert.equal(mid.on_hand, before.on_hand + 10, 'usable units added once');
  assert.equal(mid.quarantined, before.quarantined + 2, 'damaged units quarantined, not sellable');
  const over = await S.admin.post(`/api/admin/intel/purchase-orders/${po}/receive`, { lines: [{ poItemId: line.id, received: total }] });
  assert.equal(over.status, 400, 'cannot receive more than outstanding');
  const r2 = await S.admin.post(`/api/admin/intel/purchase-orders/${po}/receive`, { lines: [{ poItemId: line.id, received: total - 12 }] });
  assert.equal(r2.body.status, 'RECEIVED');
  const receipt = await db.one("SELECT * FROM inventory_movements WHERE movement_type = 'RECEIPT' AND reference_type = 'GRN' ORDER BY id LIMIT 1");
  assert.equal(receipt.on_hand_after - receipt.on_hand_before, 10);
  assert.equal(receipt.actor_type, 'USER');
  assert.equal((await S.admin.post(`/api/admin/intel/purchase-orders/${po}/status`, { to: 'CLOSED' })).status, 200);
  const rej = await S.admin.post('/api/admin/intel/purchase-orders', { supplierId: (await db.one("SELECT id FROM suppliers WHERE code = 'SUP-HOME'")).id, lines: [{ productId: (await db.one("SELECT id FROM products WHERE sku = 'HOM-DL-001'")).id, qty: 2 }] });
  assert.equal(rej.status, 400, 'MOQ enforced');
});

test('06 reconciliation: discrepancy needs approval, cannot drop below reserved', async () => {
  const b = await balance('CMP-MS-001');
  const c = await S.support.post('/api/admin/intel/counts', { productRef: 'CMP-MS-001', countedQty: b.on_hand - 3, reason: 'MISSING', note: 'Shelf B2' });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.body.status, 'PENDING_APPROVAL');
  assert.deepEqual(await balance('CMP-MS-001'), b, 'stock unchanged until approved');
  assert.equal((await S.support.post(`/api/admin/intel/counts/${c.body.countNumber}/decision`, { approve: true })).status, 403);
  const ok = await S.admin.post(`/api/admin/intel/counts/${c.body.countNumber}/decision`, { approve: true });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await balance('CMP-MS-001')).on_hand, b.on_hand - 3);
  const loss = await db.one("SELECT * FROM inventory_movements WHERE movement_type = 'LOSS' ORDER BY id DESC LIMIT 1");
  assert.equal(loss.qty_on_hand_delta, -3);
  const same = await S.support.post('/api/admin/intel/counts', { productRef: 'CMP-MS-001', countedQty: b.on_hand - 3 });
  assert.equal(same.body.status, 'NO_DISCREPANCY');
  const lookup = await S.support.get(`/api/admin/intel/products/lookup?code=${(await db.one("SELECT barcode FROM products WHERE sku = 'CMP-MS-001'")).barcode}`);
  assert.equal(lookup.body.sku, 'CMP-MS-001', 'barcode lookup');
  await placeOrder('CMP-MS-001', 2);
  const nb = await balance('CMP-MS-001');
  const tooLow = await S.support.post('/api/admin/intel/counts', { productRef: 'CMP-MS-001', countedQty: 0, reason: 'MISSING' });
  const dec = await S.admin.post(`/api/admin/intel/counts/${tooLow.body.countNumber}/decision`, { approve: true });
  assert.equal(dec.status, 409, 'count below reserved quantity is blocked');
  assert.deepEqual(await balance('CMP-MS-001'), nb);
});

test('07 auto-dispatch: confirmed order → scored offer with explanation; rejection re-routes', async () => {
  const sh = await placeOrder('HOM-WB-001');
  const job = await db.one('SELECT * FROM dispatch_jobs WHERE shipment_id = ?', [sh.id]);
  assert.equal(job.status, 'QUEUED');
  await dispatch.tick();
  const a = await liveAssignment(sh.id);
  assert.ok(a, 'assigned automatically');
  assert.equal(a.assigned_mode, 'AUTO');
  assert.ok(a.expires_at);
  const dec = await db.one('SELECT * FROM dispatch_decisions WHERE id = ?', [a.decision_id]);
  const cands = typeof dec.candidates === 'string' ? JSON.parse(dec.candidates) : dec.candidates;
  assert.ok(cands.length >= 3 && cands[0].eligible && cands[0].components, 'candidate scores stored');
  assert.match(dec.explanation, /score/i);
  const agent = await db.one('SELECT u.email FROM users u WHERE u.id = ?', [a.agent_user_id]);
  const ag = await login(agent.email, 'Agent@Test2026', 'AGENT');
  const rj = await ag.post(`/api/agent/assignments/${a.id}/reject`, { reason: 'Vehicle breakdown' });
  assert.equal(rj.status, 200, rj.text);
  const j2 = await db.one("SELECT * FROM dispatch_jobs WHERE shipment_id = ? AND reason = 'REJECTED'", [sh.id]);
  assert.ok(j2, 're-queued after rejection');
  await dispatch.tick();
  const a2 = await liveAssignment(sh.id);
  assert.ok(a2 && a2.agent_user_id !== a.agent_user_id, 'goes to a different agent');
  S.autoShipment = sh; S.autoAssignment = a2;
});

test('08 offer timeout re-dispatches; manual override needs a reason', async () => {
  const a = S.autoAssignment;
  await db.query('UPDATE driver_assignments SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [a.id]);
  await dispatch.tick();
  const old = await db.one('SELECT * FROM driver_assignments WHERE id = ?', [a.id]);
  assert.equal(old.status, 'CANCELLED');
  assert.match(old.cancel_reason, /^TIMEOUT/);
  const a3 = await liveAssignment(S.autoShipment.id);
  assert.ok(a3 && a3.agent_user_id !== a.agent_user_id);
  const noReason = await S.admin.post(`/api/admin/shipments/${S.autoShipment.shipment_number}/assign`, { agentCode: 'AG-101', replace: true });
  assert.equal(noReason.status, 400, 'override without reason refused');
  const ok = await S.admin.post(`/api/admin/shipments/${S.autoShipment.shipment_number}/assign`, { agentCode: 'AG-101', replace: true, reason: 'Customer asked for Ravi' });
  assert.equal(ok.status, 201, ok.text);
  const now = await liveAssignment(S.autoShipment.id);
  assert.equal(now.assigned_mode, 'MANUAL');
  const manualDec = await db.one("SELECT * FROM dispatch_decisions WHERE shipment_id = ? AND mode = 'MANUAL'", [S.autoShipment.id]);
  assert.match(manualDec.explanation, /Customer asked for Ravi/);
});

test('09 no eligible agent → waits (never lost), alert raised, assigned once capacity appears', async () => {
  await db.query("UPDATE delivery_agents SET availability = 'OFF_DUTY'");
  const sh = await placeOrder('HOM-WB-001');
  await dispatch.tick();
  const job = await db.one('SELECT * FROM dispatch_jobs WHERE shipment_id = ? ORDER BY id DESC LIMIT 1', [sh.id]);
  assert.equal(job.status, 'WAITING_CAPACITY');
  assert.ok(!(await liveAssignment(sh.id)));
  const alert = await db.one("SELECT * FROM ops_alerts WHERE alert_type = 'UNASSIGNABLE' AND entity_ref = ?", [sh.shipment_number]);
  assert.ok(alert, 'operations alerted');
  const p = await S.admin.patch('/api/admin/intel/agents/AG-105', { availability: 'AVAILABLE' });
  assert.equal(p.status, 200, p.text);
  const r = await S.admin.post('/api/admin/intel/dispatch/retry-waiting', {});
  assert.ok(r.body.requeued >= 1);
  await dispatch.tick();
  const a = await liveAssignment(sh.id);
  assert.ok(a, 'assigned after capacity freed');
  assert.equal((await db.one('SELECT agent_code FROM delivery_agents WHERE user_id = ?', [a.agent_user_id])).agent_code, 'AG-105');
  assert.equal((await db.one('SELECT status FROM ops_alerts WHERE id = ?', [alert.id])).status, 'RESOLVED');
  await db.query("UPDATE delivery_agents SET availability = 'AVAILABLE'");
});

test('10 restart recovery: stuck PROCESSING job is reclaimed and completed', async () => {
  const sh = await placeOrder('FIT-RB-001');
  await db.query("UPDATE dispatch_jobs SET status = 'PROCESSING', locked_by = 'w-dead-process', locked_at = UTC_TIMESTAMP() - INTERVAL 10 MINUTE WHERE shipment_id = ?", [sh.id]);
  await dispatch.tick();
  assert.ok(await liveAssignment(sh.id), 'job recovered after simulated crash');
  const again = await db.one('SELECT COUNT(*) AS n FROM driver_assignments WHERE shipment_id = ?', [sh.id]);
  assert.equal(again.n, 1, 'no duplicate assignment');
});

test('11 load: 100+ orders dispatched without duplicates or over-capacity', async () => {
  await settings.update('dispatch', { batchSize: 50 });
  const skus = ['AUD-HP-001', 'HOM-WB-001', 'CMP-MS-001', 'FIT-RB-001', 'BAG-BP-001', 'MOB-CH-001', 'HOM-DL-001', 'BAG-TO-001'];
  for (const sku of skus) await db.query('UPDATE inventory_balances ib JOIN products p ON p.id = ib.product_id SET ib.on_hand = ib.on_hand + 200 WHERE p.sku = ?', [sku]);
  const pins = ['560001', '560038', '560034', '560041', '560066', '560102', '562110', '560003'];
  const t0 = Date.now();
  const made = [];
  for (let i = 0; i < 110; i += 10) {
    made.push(...await Promise.all(Array.from({ length: 10 }, (_, k) => placeOrder(skus[(i + k) % skus.length], 1, { isDemo: true, address: { pincode: pins[(i + k) % pins.length] }, priority: (i + k) % 9 === 0 ? 'URGENT' : 'NORMAL' }))));
  }
  const placedMs = Date.now() - t0;
  await Promise.all([dispatch.tick(), dispatch.tick()]);
  await dispatch.tick();
  const ids = made.map((s) => s.id);
  const dupe = await db.query(`SELECT shipment_id, COUNT(*) AS n FROM driver_assignments WHERE shipment_id IN (${ids.join(',')}) AND status IN ('OFFERED','ACCEPTED') GROUP BY shipment_id HAVING n > 1`);
  assert.equal(dupe.length, 0, 'never two live assignments for one shipment');
  const over = await db.query(`SELECT da.agent_code, da.max_active_shipments AS cap, COUNT(a.id) AS n FROM delivery_agents da JOIN driver_assignments a ON a.agent_user_id = da.user_id AND a.status IN ('OFFERED','ACCEPTED')
                                GROUP BY da.user_id HAVING n > cap`);
  assert.equal(over.length, 0, 'no agent above capacity');
  const lost = await db.query(`SELECT s.id FROM shipments s WHERE s.id IN (${ids.join(',')})
                                 AND NOT EXISTS (SELECT 1 FROM driver_assignments a WHERE a.shipment_id = s.id AND a.status IN ('OFFERED','ACCEPTED'))
                                 AND NOT EXISTS (SELECT 1 FROM dispatch_jobs j WHERE j.shipment_id = s.id AND j.status IN ('QUEUED','PROCESSING','WAITING_CAPACITY'))`);
  assert.equal(lost.length, 0, 'every shipment is either assigned or still queued');
  const assigned = await db.one(`SELECT COUNT(DISTINCT shipment_id) AS n FROM driver_assignments WHERE shipment_id IN (${ids.join(',')}) AND status IN ('OFFERED','ACCEPTED')`);
  assert.ok(assigned.n >= 30, `assigned ${assigned.n} with available capacity`);
  const urgent = made.filter((_, i) => i % 9 === 0).map((s) => s.id);
  const urgentAssigned = await db.one(`SELECT COUNT(DISTINCT shipment_id) AS n FROM driver_assignments WHERE shipment_id IN (${urgent.join(',')}) AND status IN ('OFFERED','ACCEPTED')`);
  assert.equal(urgentAssigned.n, urgent.length, 'urgent shipments are served first');
  const m = await S.admin.get('/api/admin/intel/dispatch');
  assert.equal(m.status, 200);
  assert.ok(m.body.kpis.autoAssigned >= assigned.n);
  console.log(`# load: 110 orders placed in ${placedMs} ms; ${assigned.n} auto-assigned, rest waiting for capacity; avg decision ${m.body.kpis.avgAssignMs} ms`);
});

test('12 off-duty agent releases offers; cleanup cancels demo orders and restores stock', async () => {
  const ag = await db.one("SELECT da.user_id, u.email FROM delivery_agents da JOIN users u ON u.id = da.user_id JOIN driver_assignments a ON a.agent_user_id = da.user_id AND a.status = 'OFFERED' LIMIT 1");
  const c = await login(ag.email, 'Agent@Test2026', 'AGENT');
  const r = await c.patch('/api/agent/availability', { availability: 'OFF_DUTY' });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.released >= 1);
  assert.equal((await db.one("SELECT COUNT(*) AS n FROM driver_assignments WHERE agent_user_id = ? AND status = 'OFFERED'", [ag.user_id])).n, 0);
  const reservedBefore = await db.one('SELECT SUM(reserved) AS r FROM inventory_balances');
  const cl = await S.admin.post('/api/admin/intel/demo/orders/cleanup', {});
  assert.equal(cl.status, 200, cl.text);
  assert.ok(cl.body.cancelled >= 100);
  const reservedAfter = await db.one('SELECT SUM(reserved) AS r FROM inventory_balances');
  assert.equal(Number(reservedBefore.r) - Number(reservedAfter.r), cl.body.cancelled, 'one reserved unit released per cancelled demo shipment');
  const live = await db.one("SELECT COUNT(*) AS n FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id JOIN orders o ON o.id = s.order_id WHERE o.is_demo = 1 AND j.status IN ('QUEUED','PROCESSING','WAITING_CAPACITY')");
  assert.equal(live.n, 0, 'cancelled shipments leave the dispatch queue');
});

test('13 crisis simulator is isolated from production data', async () => {
  const snap = async () => JSON.stringify(await Promise.all([
    db.query('SELECT product_id, on_hand, reserved, quarantined FROM inventory_balances ORDER BY product_id'),
    db.one('SELECT COUNT(*) AS n FROM purchase_orders'), db.one('SELECT COUNT(*) AS n FROM driver_assignments'), db.one('SELECT COUNT(*) AS n FROM inventory_movements'),
    db.query('SELECT product_id, risk_level FROM inventory_risk ORDER BY product_id'),
  ]));
  const before = await snap();
  const r = await S.support.post('/api/admin/intel/simulate', { demandPct: 100, supplierDelayDays: 10, agentsOffDuty: 3, orderSurgePct: 50 });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.isolated, true);
  assert.ok(r.body.scenario.atRisk >= r.body.baseline.atRisk);
  assert.ok(r.body.dispatch.scenario.dailyCapacity <= r.body.dispatch.baseline.dailyCapacity);
  assert.ok(r.body.actions.length);
  assert.equal(await snap(), before, 'no production writes');
  const saved = await S.support.post('/api/admin/intel/simulations', { name: 'Diwali surge', inputs: { demandPct: 80 } });
  assert.equal(saved.status, 201);
});

test('14 rule-based copilot answers from records and proposes, never commits', async () => {
  const q1 = await S.support.post('/api/admin/intel/copilot', { question: 'Which products will run out soon?' });
  assert.equal(q1.status, 200);
  assert.match(q1.body.engine, /no AI model/);
  assert.ok(q1.body.table && q1.body.table.rows.length >= 1);
  const pos = await db.one('SELECT COUNT(*) AS n FROM purchase_orders');
  const q2 = await S.support.post('/api/admin/intel/copilot', { question: 'what should I reorder this week?' });
  assert.ok(Array.isArray(q2.body.proposals));
  assert.ok(q2.body.proposals.every((p) => p.requiresApproval));
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM purchase_orders')).n, pos.n, 'asking creates nothing');
  const q3 = await S.support.post('/api/admin/intel/copilot', { question: 'why is the desk lamp overstocked' });
  assert.match(q3.body.answer.join(' '), /Desk Lamp/);
  const q4 = await S.support.post('/api/admin/intel/copilot', { question: 'tell me a joke' });
  assert.ok(q4.body.suggestions.length);
});

test('15 settings are validated and admin-only; reports export', async () => {
  assert.equal((await S.support.patch('/api/admin/intel/settings/dispatch', { acceptanceTimeoutMinutes: 10 })).status, 403);
  const bad = await S.admin.patch('/api/admin/intel/settings/dispatch', { weights: { distance: 500 } });
  assert.equal(bad.status, 400);
  const unknown = await S.admin.patch('/api/admin/intel/settings/inventory', { secretFlag: true });
  assert.equal(unknown.status, 400);
  const ok = await S.admin.patch('/api/admin/intel/settings/dispatch', { weights: { distance: 40 }, acceptanceTimeoutMinutes: 10 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.settings.weights.distance, 40);
  assert.equal(ok.body.settings.weights.capacity, 25, 'other weights kept');
  for (const name of ['stock-risk', 'purchase-orders', 'suppliers', 'ledger', 'dispatch-decisions', 'forecast-accuracy']) {
    const r = await S.support.get(`/api/admin/intel/reports/${name}.csv`, { raw: true });
    assert.equal(r.status, 200, name);
    assert.match(r.headers.get('content-type'), /text\/csv/);
  }
  const ov = await S.support.get('/api/admin/intel/overview');
  assert.equal(ov.status, 200);
  const an = await S.support.get('/api/admin/intel/analytics');
  assert.equal(an.status, 200);
  assert.ok(an.body.dispatch.kpis);
  const ab = await S.support.get('/api/admin/intel/abc-xyz');
  assert.ok(Object.keys(ab.body.matrix).length === 12);
});

test('16 post-pickup handover needs authorisation and a reason', async () => {
  const sh = await placeOrder('AUD-HP-001');
  await S.admin.post(`/api/admin/shipments/${sh.shipment_number}/assign`, { agentCode: 'AG-102' });
  const a = await liveAssignment(sh.id);
  const meena = await login('meena.agent@shiptrack.demo', 'Agent@Test2026', 'AGENT');
  await meena.post(`/api/agent/assignments/${a.id}/accept`, {});
  const pre = await S.admin.post('/api/admin/intel/dispatch/handover', { shipmentNumber: sh.shipment_number, toAgentCode: 'AG-103', reason: 'Bike puncture at Indiranagar' });
  assert.equal(pre.status, 409, 'not yet picked up');
  for (const to of ['PROCESSING', 'PACKED', 'READY_FOR_DISPATCH']) await S.admin.post(`/api/admin/shipments/${sh.shipment_number}/status`, { status: to });
  const pk = await meena.post(`/api/agent/shipments/${sh.shipment_number}/pickup`, {});
  assert.equal(pk.status, 200, pk.text);
  const noReason = await S.admin.post('/api/admin/intel/dispatch/handover', { shipmentNumber: sh.shipment_number, toAgentCode: 'AG-103', reason: 'x' });
  assert.equal(noReason.status, 400);
  const ok = await S.admin.post('/api/admin/intel/dispatch/handover', { shipmentNumber: sh.shipment_number, toAgentCode: 'AG-103', reason: 'Bike puncture at Indiranagar' });
  assert.equal(ok.status, 200, ok.text);
  const cur = await db.one('SELECT da.agent_code FROM shipments s JOIN delivery_agents da ON da.user_id = s.current_agent_user_id WHERE s.id = ?', [sh.id]);
  assert.equal(cur.agent_code, 'AG-103');
});
