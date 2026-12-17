'use strict';
/**
 * Checkpoint 2 admin APIs: inventory intelligence, forecasting, replenishment, suppliers, purchase orders,
 * reconciliation, dispatch intelligence, alerts, simulator, copilot, analytics and reports.
 * Mounted at /api/admin/intel. Reads are open to ADMIN and SUPPORT; anything that changes stock,
 * money or dispatch rules is ADMIN only.
 */
const express = require('express');
const db = require('../db');
const { requireRole } = require('../middleware/auth');
const { validate } = require('../lib/validate');
const { asyncH, notFound, badRequest, conflict, paginate } = require('../lib/util');
const settings = require('../services/settings');
const inventory = require('../services/inventory');
const forecasting = require('../services/forecasting');
const risk = require('../services/risk');
const procurement = require('../services/procurement');
const reconciliation = require('../services/reconciliation');
const dispatch = require('../services/dispatch');
const simulator = require('../services/simulator');
const copilot = require('../services/copilot');
const intelReports = require('../services/intel-analytics');
const { audit } = require('../services/notify');

const router = express.Router();
const adminOnly = requireRole('ADMIN');
router.use(requireRole('ADMIN', 'SUPPORT'));

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
const intParam = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw notFound('Not found'); return n; };
const iso = /^\d{4}-\d{2}-\d{2}$/;

// ---------- Overview & risk ----------
router.get('/overview', asyncH(async (_req, res) => res.json(await intelReports.overview())));

router.get('/risk', asyncH(async (_req, res) => {
  const rows = await db.query(`SELECT p.id, p.sku, p.name, p.image_path, c.name AS category, r.risk_level, r.risk_score, r.computed_at, r.snapshot
                                 FROM products p JOIN categories c ON c.id = p.category_id LEFT JOIN inventory_risk r ON r.product_id = p.id
                                WHERE p.is_active = 1 ORDER BY r.risk_score DESC, p.name`);
  res.json({ items: rows.map((r) => { const s = parse(r.snapshot) || {}; delete s.projection; delete s.alternatives; return { ...r, snapshot: undefined, ...s }; }) });
}));
router.get('/risk/:productId', asyncH(async (req, res) => {
  const id = intParam(req.params.productId);
  const p = await db.one(`SELECT p.id, p.sku, p.name, p.price_paise, p.unit_cost_paise, p.barcode, p.launched_on, c.name AS category, ib.on_hand, ib.reserved, ib.quarantined, ib.last_counted_at
                            FROM products p JOIN categories c ON c.id = p.category_id JOIN inventory_balances ib ON ib.product_id = p.id WHERE p.id = ?`, [id]);
  if (!p) throw notFound('Product not found');
  const [r, fc, ledger, rec, counts, pos] = await Promise.all([
    db.one('SELECT risk_level, risk_score, computed_at, snapshot FROM inventory_risk WHERE product_id = ?', [id]),
    forecasting.productDetail(id),
    db.query(`SELECT m.id, m.movement_type, m.qty_on_hand_delta, m.qty_reserved_delta, m.quarantined_delta, m.on_hand_before, m.on_hand_after, m.reserved_before, m.reserved_after,
                     m.reference_type, m.reference_id, m.note, m.actor_type, m.created_at, u.full_name AS actor
                FROM inventory_movements m LEFT JOIN users u ON u.id = m.actor_user_id WHERE m.product_id = ? ORDER BY m.id DESC LIMIT 60`, [id]),
    db.one("SELECT r.*, s.name AS supplier FROM replenishment_recommendations r LEFT JOIN suppliers s ON s.id = r.supplier_id WHERE r.product_id = ? AND r.status = 'OPEN'", [id]),
    db.query('SELECT count_number, recorded_qty, counted_qty, discrepancy, reason, status, created_at FROM inventory_counts WHERE product_id = ? ORDER BY id DESC LIMIT 10', [id]),
    db.query(`SELECT po.po_number, po.status, po.expected_delivery_date, i.qty_ordered, i.qty_received, s.name AS supplier FROM purchase_orders po
                JOIN purchase_order_items i ON i.po_id = po.id JOIN suppliers s ON s.id = po.supplier_id
               WHERE i.product_id = ? AND po.is_demo = 0 ORDER BY po.id DESC LIMIT 10`, [id]),
  ]);
  res.json({ product: p, risk: r ? { level: r.risk_level, score: r.risk_score, computedAt: r.computed_at, ...parse(r.snapshot) } : null, forecast: fc, ledger,
    recommendation: rec ? { ...rec, reasons: parse(rec.reasons), alternatives: parse(rec.alternatives) } : null, counts, purchaseOrders: pos });
}));
router.post('/risk/recompute', adminOnly, asyncH(async (_req, res) => {
  const out = await risk.recomputeAll('MANUAL');
  res.json({ ok: true, products: out ? out.length : null });
}));

// ---------- Ledger & stock actions ----------
router.get('/ledger', asyncH(async (req, res) => {
  const { limit, offset, page, pageSize } = paginate(req.query);
  const where = ['1=1']; const params = [];
  if (req.query.productId) { where.push('m.product_id = ?'); params.push(Number(req.query.productId)); }
  if (typeof req.query.type === 'string' && /^[A-Z_]{3,20}$/.test(req.query.type)) { where.push('m.movement_type = ?'); params.push(req.query.type); }
  if (iso.test(req.query.from || '')) { where.push('m.created_at >= ?'); params.push(`${req.query.from} 00:00:00`); }
  const [rows, total] = await Promise.all([
    db.query(`SELECT m.*, p.name, p.sku, u.full_name AS actor FROM inventory_movements m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.actor_user_id
               WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ${limit} OFFSET ${offset}`, params),
    db.one(`SELECT COUNT(*) AS n FROM inventory_movements m WHERE ${where.join(' AND ')}`, params),
  ]);
  res.json({ items: rows, page, pageSize, total: total.n });
}));
router.post('/inventory/:productId/loss', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { kind: { type: 'enum', required: true, enum: ['DAMAGE', 'LOSS'] }, qty: { type: 'int', required: true, min: 1, max: 10000 }, note: { type: 'string', required: true, min: 3, max: 300, label: 'Reason' } });
  res.json(await reconciliation.recordLoss({ productId: intParam(req.params.productId), ...v, actor: req.user }));
}));
router.post('/inventory/:productId/quarantine', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { action: { type: 'enum', required: true, enum: ['RESTOCK', 'WRITE_OFF'] }, qty: { type: 'int', required: true, min: 1, max: 10000 }, note: { type: 'string', required: true, min: 3, max: 300, label: 'Reason' } });
  const id = intParam(req.params.productId);
  await db.tx(async (t) => {
    const b = await t.one('SELECT quarantined FROM inventory_balances WHERE product_id = ? FOR UPDATE', [id]);
    if (!b) throw notFound('Product not found');
    if (b.quarantined < v.qty) throw conflict(`Only ${b.quarantined} unit(s) are in quarantine`);
    if (v.action === 'RESTOCK') await inventory.applyDelta(t, id, { onHand: v.qty, quarantined: -v.qty }, 'QUARANTINE_RELEASE', { note: v.note, actorId: req.user.id, ref: { type: 'QUARANTINE', id: String(id) } });
    else await inventory.applyDelta(t, id, { quarantined: -v.qty }, 'WRITE_OFF', { note: v.note, actorId: req.user.id, ref: { type: 'QUARANTINE', id: String(id) } });
    await audit(t, { actor: req.user, action: `QUARANTINE_${v.action}`, entityType: 'PRODUCT', entityRef: String(id), details: v });
  });
  res.json({ ok: true });
}));

// ---------- Forecasting ----------
router.get('/forecasts', asyncH(async (_req, res) => {
  const [items, runs] = await Promise.all([
    db.query(`SELECT f.product_id, p.name, p.sku, f.method, f.history_source, f.sufficiency, f.history_days, f.avg_daily, f.forecast_daily, f.trend_per_week, f.cv,
                     f.h7, f.h14, f.h30, f.h60, f.h90, f.h7_low, f.h7_high, f.h30_low, f.h30_high, f.generated_at
                FROM demand_forecasts f JOIN products p ON p.id = f.product_id ORDER BY p.name`),
    db.query('SELECT id, trigger_source, status, products, duration_ms, error, started_at, finished_at FROM forecast_runs ORDER BY id DESC LIMIT 10'),
  ]);
  res.json({ items, runs });
}));
router.get('/forecasts/:productId', asyncH(async (req, res) => {
  const d = await forecasting.productDetail(intParam(req.params.productId));
  if (!d) throw notFound('No forecast yet for this product');
  res.json(d);
}));
router.post('/forecasts/run', adminOnly, asyncH(async (_req, res) => res.json(await forecasting.run('MANUAL'))));
router.get('/forecast-accuracy', asyncH(async (_req, res) => res.json(await intelReports.forecastAccuracy())));

// ---------- Promotions / events (feed the forecast) ----------
router.get('/promotions', asyncH(async (_req, res) => {
  res.json({ items: await db.query(`SELECT e.*, p.name AS product, c.name AS category FROM promotion_events e LEFT JOIN products p ON p.id = e.product_id
                                      LEFT JOIN categories c ON c.id = e.category_id ORDER BY e.starts_on DESC LIMIT 100`) });
}));
router.post('/promotions', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { name: { type: 'string', required: true, min: 3, max: 140 }, kind: { type: 'enum', required: true, enum: ['PROMOTION', 'FESTIVAL', 'PRICE_CHANGE'] },
    productId: { type: 'int', min: 1 }, categoryId: { type: 'int', min: 1 }, startsOn: { type: 'date', required: true }, endsOn: { type: 'date', required: true }, upliftPct: { type: 'int', required: true, min: -90, max: 500, label: 'Expected change %' } });
  if (v.endsOn < v.startsOn) throw badRequest('End date is before the start date', { endsOn: 'Invalid' });
  const r = await db.query('INSERT INTO promotion_events (name, kind, product_id, category_id, starts_on, ends_on, uplift_pct, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [v.name, v.kind, v.productId || null, v.productId ? null : (v.categoryId || null), v.startsOn, v.endsOn, v.upliftPct, req.user.id]);
  await db.tx((t) => audit(t, { actor: req.user, action: 'PROMOTION_CREATED', entityType: 'PROMOTION', entityRef: String(r.insertId), details: v }));
  res.status(201).json({ id: r.insertId, note: 'Included in the next forecast run.' });
}));
router.post('/promotions/:id/delete', adminOnly, asyncH(async (req, res) => {
  const r = await db.query('DELETE FROM promotion_events WHERE id = ?', [intParam(req.params.id)]);
  if (!r.affectedRows) throw notFound('Promotion not found');
  await db.tx((t) => audit(t, { actor: req.user, action: 'PROMOTION_DELETED', entityType: 'PROMOTION', entityRef: req.params.id }));
  res.json({ ok: true });
}));

// ---------- Replenishment recommendations ----------
router.get('/recommendations', asyncH(async (req, res) => {
  const status = ['OPEN', 'CONVERTED', 'DISMISSED', 'SUPERSEDED'].includes(req.query.status) ? req.query.status : 'OPEN';
  const rows = await db.query(`SELECT r.*, p.name, p.sku, s.name AS supplier, s.is_demo AS supplier_demo, po.po_number
                                 FROM replenishment_recommendations r JOIN products p ON p.id = r.product_id LEFT JOIN suppliers s ON s.id = r.supplier_id
                                 LEFT JOIN purchase_orders po ON po.id = r.po_id WHERE r.status = ? ORDER BY FIELD(r.urgency,'CRITICAL','HIGH','MEDIUM','LOW'), r.order_by LIMIT 200`, [status]);
  const budget = (await settings.get('inventory')).monthlyBudgetPaise;
  const committed = await db.one(`SELECT COALESCE(SUM(total_paise),0) AS v FROM purchase_orders WHERE is_demo = 0 AND status IN ('APPROVED','ORDERED','IN_TRANSIT','PARTIALLY_RECEIVED','RECEIVED','CLOSED')
                                   AND approved_at >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01')`);
  res.json({ items: rows.map((r) => ({ ...r, reasons: parse(r.reasons), alternatives: parse(r.alternatives) })), budget: { monthlyPaise: budget, committedPaise: Number(committed.v), remainingPaise: budget - Number(committed.v) } });
}));
router.post('/recommendations/:id/convert', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { supplierId: { type: 'int', min: 1 }, qty: { type: 'int', min: 1, max: 100000 }, reason: { type: 'string', max: 300 }, submit: { type: 'bool' } });
  const id = intParam(req.params.id);
  const rec = await db.one('SELECT * FROM replenishment_recommendations WHERE id = ?', [id]);
  if (!rec) throw notFound('Recommendation not found');
  const changed = (v.qty && v.qty !== rec.qty) || (v.supplierId && v.supplierId !== rec.supplier_id);
  if (changed && (!v.reason || v.reason.length < 3)) throw badRequest('Say why you are changing the recommended quantity or supplier', { reason: 'Required' });
  const out = await procurement.createDraft({ recommendationId: id, supplierId: v.supplierId, lines: v.qty ? [{ productId: rec.product_id, qty: v.qty }] : null, actor: req.user, source: req.body.source === 'COPILOT' ? 'COPILOT' : 'RECOMMENDATION', idempotencyKey: `rec:${id}` });
  if (changed && !out.idempotent) {
    await db.query('INSERT INTO recommendation_overrides (entity_type, entity_ref, original, modified, reason, actor_user_id) VALUES (?,?,?,?,?,?)',
      ['RECOMMENDATION', String(id), JSON.stringify({ qty: rec.qty, supplierId: rec.supplier_id }), JSON.stringify({ qty: v.qty || rec.qty, supplierId: v.supplierId || rec.supplier_id }), v.reason, req.user.id]);
  }
  if (v.submit && !out.idempotent) await procurement.transition({ poNumber: out.poNumber, actor: req.user, to: 'PENDING_APPROVAL', note: 'Submitted from recommendation' });
  res.status(out.idempotent ? 200 : 201).json(out);
}));
router.post('/recommendations/:id/dismiss', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { reason: { type: 'string', required: true, min: 3, max: 300, label: 'Reason' } });
  const id = intParam(req.params.id);
  await db.tx(async (t) => {
    const rec = await t.one("SELECT * FROM replenishment_recommendations WHERE id = ? AND status = 'OPEN' FOR UPDATE", [id]);
    if (!rec) throw conflict('Recommendation is no longer open');
    await t.query("UPDATE replenishment_recommendations SET status = 'DISMISSED' WHERE id = ?", [id]);
    await t.query('INSERT INTO recommendation_overrides (entity_type, entity_ref, original, modified, reason, actor_user_id) VALUES (?,?,?,?,?,?)',
      ['RECOMMENDATION', String(id), JSON.stringify({ qty: rec.qty, supplierId: rec.supplier_id }), JSON.stringify({ dismissed: true }), v.reason, req.user.id]);
    await audit(t, { actor: req.user, action: 'RECOMMENDATION_DISMISSED', entityType: 'RECOMMENDATION', entityRef: String(id), details: v });
  });
  res.json({ ok: true });
}));

// ---------- Suppliers ----------
router.get('/suppliers', asyncH(async (_req, res) => {
  const [stats, sp] = await Promise.all([risk.supplierStats(), db.query('SELECT sp.*, p.name AS product, p.sku FROM supplier_products sp JOIN products p ON p.id = sp.product_id ORDER BY p.name')]);
  res.json({ items: stats.map((s) => ({ ...s, products: sp.filter((x) => x.supplier_id === s.id) })) });
}));
router.get('/suppliers/:id', asyncH(async (req, res) => {
  const id = intParam(req.params.id);
  const s = (await risk.supplierStats()).find((x) => x.id === id);
  if (!s) throw notFound('Supplier not found');
  const [products, pos, disruptions] = await Promise.all([
    db.query('SELECT sp.*, p.name AS product, p.sku FROM supplier_products sp JOIN products p ON p.id = sp.product_id WHERE sp.supplier_id = ? ORDER BY p.name', [id]),
    db.query('SELECT po_number, status, source, ordered_at, expected_delivery_date, actual_delivery_date, total_paise, is_demo FROM purchase_orders WHERE supplier_id = ? ORDER BY id DESC LIMIT 50', [id]),
    db.query('SELECT * FROM supplier_disruptions WHERE supplier_id = ? ORDER BY id DESC LIMIT 20', [id]),
  ]);
  res.json({ ...s, products, purchaseOrders: pos, disruptionHistory: disruptions });
}));
router.patch('/suppliers/:id/products/:productId', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { leadTimeDays: { type: 'int', min: 1, max: 120 }, moq: { type: 'int', min: 1, max: 100000 }, packSize: { type: 'int', min: 1, max: 10000 },
    unitCostPaise: { type: 'int', min: 1, max: 100000000 }, maxUnitsPerOrder: { type: 'int', min: 1, max: 1000000 }, isPreferred: { type: 'bool' } });
  const sid = intParam(req.params.id); const pid = intParam(req.params.productId);
  await db.tx(async (t) => {
    const row = await t.one('SELECT * FROM supplier_products WHERE supplier_id = ? AND product_id = ? FOR UPDATE', [sid, pid]);
    if (!row) throw notFound('This supplier does not list that product');
    const map = { leadTimeDays: 'lead_time_days', moq: 'moq', packSize: 'pack_size', unitCostPaise: 'unit_cost_paise', maxUnitsPerOrder: 'max_units_per_order', isPreferred: 'is_preferred' };
    const sets = []; const vals = [];
    for (const [k, col] of Object.entries(map)) if (v[k] !== undefined) { sets.push(`${col} = ?`); vals.push(k === 'isPreferred' ? (v[k] ? 1 : 0) : v[k]); }
    if (!sets.length) throw badRequest('Nothing to change');
    if (v.isPreferred) await t.query('UPDATE supplier_products SET is_preferred = 0 WHERE product_id = ?', [pid]);
    await t.query(`UPDATE supplier_products SET ${sets.join(', ')} WHERE supplier_id = ? AND product_id = ?`, [...vals, sid, pid]);
    await audit(t, { actor: req.user, action: 'SUPPLIER_TERMS_CHANGED', entityType: 'SUPPLIER', entityRef: String(sid), details: { productId: pid, before: row, change: v } });
  });
  risk.recomputeAll('SUPPLIER_TERMS').catch(() => {});
  res.json({ ok: true });
}));
router.post('/suppliers/:id/disruptions', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { extraDelayDays: { type: 'int', required: true, min: 1, max: 90, label: 'Extra delay' }, reason: { type: 'string', required: true, min: 3, max: 500 }, endsOn: { type: 'date' } });
  const sid = intParam(req.params.id);
  const r = await db.query('INSERT INTO supplier_disruptions (supplier_id, extra_delay_days, starts_on, ends_on, reason, created_by) VALUES (?,?,?,?,?,?)', [sid, v.extraDelayDays, forecasting.istDate(), v.endsOn || null, v.reason, req.user.id]);
  await db.tx(async (t) => {
    await risk.raiseAlert(t, { category: 'SUPPLIER', type: 'SUPPLIER_DISRUPTION', ref: String(sid), severity: 'HIGH', title: 'Supplier disruption recorded', message: `${v.extraDelayDays} extra day(s): ${v.reason}`, action: 'Review products that depend on this supplier.', link: `/admin/#/suppliers/${sid}` });
    await audit(t, { actor: req.user, action: 'SUPPLIER_DISRUPTION', entityType: 'SUPPLIER', entityRef: String(sid), details: v });
  });
  risk.recomputeAll('SUPPLIER_DISRUPTION').catch(() => {});
  res.status(201).json({ id: r.insertId });
}));
router.post('/disruptions/:id/end', adminOnly, asyncH(async (req, res) => {
  const id = intParam(req.params.id);
  const d = await db.one('SELECT * FROM supplier_disruptions WHERE id = ? AND is_active = 1', [id]);
  if (!d) throw notFound('Active disruption not found');
  await db.tx(async (t) => {
    await t.query('UPDATE supplier_disruptions SET is_active = 0, ends_on = ? WHERE id = ?', [forecasting.istDate(), id]);
    const still = await t.one('SELECT COUNT(*) AS n FROM supplier_disruptions WHERE supplier_id = ? AND is_active = 1', [d.supplier_id]);
    if (!still.n) await risk.resolveAlert(t, 'SUPPLIER_DISRUPTION', String(d.supplier_id));
    await audit(t, { actor: req.user, action: 'SUPPLIER_DISRUPTION_ENDED', entityType: 'SUPPLIER', entityRef: String(d.supplier_id) });
  });
  risk.recomputeAll('SUPPLIER_DISRUPTION').catch(() => {});
  res.json({ ok: true });
}));

// ---------- Purchase orders ----------
router.get('/purchase-orders', asyncH(async (req, res) => {
  const where = ['1=1']; const params = [];
  if (procurement.LABELS[req.query.status]) { where.push('po.status = ?'); params.push(req.query.status); }
  if (req.query.demo !== '1') where.push('po.is_demo = 0');
  const rows = await db.query(`SELECT po.po_number, po.status, po.source, po.expedite, po.expected_delivery_date, po.actual_delivery_date, po.total_paise, po.is_demo, po.created_at,
                                      s.name AS supplier, (SELECT COUNT(*) FROM purchase_order_items i WHERE i.po_id = po.id) AS line_count
                                 FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id WHERE ${where.join(' AND ')} ORDER BY po.id DESC LIMIT 200`, params);
  res.json({ items: rows.map((r) => ({ ...r, label: procurement.LABELS[r.status] })), labels: procurement.LABELS });
}));
router.get('/purchase-orders/:number', asyncH(async (req, res) => res.json(await procurement.detail(req.params.number))));
router.post('/purchase-orders', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { supplierId: { type: 'int', required: true, min: 1, label: 'Supplier' }, lines: { type: 'array', required: true, min: 1, max: 30 }, notes: { type: 'string', max: 500 }, idempotencyKey: { type: 'string', max: 100 } });
  res.status(201).json(await procurement.createDraft({ ...v, lines: v.lines.map((l) => ({ productId: Number(l.productId), qty: Number(l.qty) })), actor: req.user }));
}));
router.post('/purchase-orders/:number/edit', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { supplierId: { type: 'int', min: 1 }, lines: { type: 'array', max: 30 }, reason: { type: 'string', required: true, min: 3, max: 300, label: 'Reason' } });
  res.json(await procurement.edit({ poNumber: req.params.number, ...v, actor: req.user }));
}));
router.post('/purchase-orders/:number/status', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { to: { type: 'enum', required: true, enum: Object.keys(procurement.LABELS) }, note: { type: 'string', max: 500 }, supplierReference: { type: 'string', max: 80 } });
  res.json(await procurement.transition({ poNumber: req.params.number, ...v, actor: req.user }));
}));
router.post('/purchase-orders/:number/receive', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { lines: { type: 'array', required: true, min: 1, max: 30 }, note: { type: 'string', max: 500 }, idempotencyKey: { type: 'string', max: 100 } });
  res.json(await procurement.receive({ poNumber: req.params.number, ...v, actor: req.user }));
}));

// ---------- Reconciliation ----------
router.get('/counts', asyncH(async (req, res) => {
  const where = req.query.status === 'PENDING_APPROVAL' ? "WHERE c.status = 'PENDING_APPROVAL'" : '';
  const rows = await db.query(`SELECT c.*, p.name, p.sku, u.full_name AS counted_by_name, d.full_name AS decided_by_name FROM inventory_counts c JOIN products p ON p.id = c.product_id
                                 LEFT JOIN users u ON u.id = c.counted_by LEFT JOIN users d ON d.id = c.decided_by ${where} ORDER BY c.id DESC LIMIT 200`);
  res.json({ items: rows, plan: await risk.cycleCountPlan() });
}));
router.get('/products/lookup', asyncH(async (req, res) => {
  const code = String(req.query.code || '').trim().slice(0, 40);
  if (!code) throw badRequest('Scan or type a barcode or SKU');
  const p = await db.one('SELECT p.id, p.sku, p.name, p.barcode, ib.on_hand, ib.reserved, ib.quarantined FROM products p JOIN inventory_balances ib ON ib.product_id = p.id WHERE p.barcode = ? OR p.sku = ?', [code, code]);
  if (!p) throw notFound('No product has that barcode or SKU');
  res.json(p);
}));
router.post('/counts', asyncH(async (req, res) => {
  const v = validate(req.body, { productRef: { type: 'string', required: true, max: 40, label: 'Product' }, countedQty: { type: 'int', required: true, min: 0, max: 1000000, label: 'Counted quantity' },
    reason: { type: 'enum', enum: ['CYCLE_COUNT', 'DAMAGED', 'MISSING', 'FOUND', 'OTHER'], default: 'CYCLE_COUNT' }, method: { type: 'enum', enum: ['MANUAL', 'BARCODE'], default: 'MANUAL' }, note: { type: 'string', max: 500 } });
  res.status(201).json(await reconciliation.submitCount({ ...v, actor: req.user }));
}));
router.post('/counts/:number/decision', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { approve: { type: 'bool', required: true }, note: { type: 'string', max: 500 } });
  res.json(await reconciliation.decide({ countNumber: req.params.number, actor: req.user, ...v }));
}));

// ---------- ABC/XYZ & overstock ----------
router.get('/abc-xyz', asyncH(async (_req, res) => res.json(await intelReports.abcXyz())));
router.get('/overstock', asyncH(async (_req, res) => res.json(await intelReports.overstock())));

// ---------- Alerts ----------
router.get('/alerts', asyncH(async (req, res) => {
  const where = []; const params = [];
  if (['OPEN', 'ACKNOWLEDGED', 'RESOLVED'].includes(req.query.status)) { where.push('a.status = ?'); params.push(req.query.status); } else where.push("a.status <> 'RESOLVED'");
  if (['INVENTORY', 'PROCUREMENT', 'SUPPLIER', 'DISPATCH', 'FORECAST'].includes(req.query.category)) { where.push('a.category = ?'); params.push(req.query.category); }
  const rows = await db.query(`SELECT a.*, u.full_name AS acknowledged_by_name FROM ops_alerts a LEFT JOIN users u ON u.id = a.acknowledged_by WHERE ${where.join(' AND ')}
                                ORDER BY FIELD(a.severity,'CRITICAL','HIGH','MEDIUM','LOW'), a.last_seen DESC LIMIT 200`, params);
  res.json({ items: rows });
}));
router.post('/alerts/:id/:action(ack|resolve)', asyncH(async (req, res) => {
  const status = req.params.action === 'ack' ? 'ACKNOWLEDGED' : 'RESOLVED';
  const r = await db.query(`UPDATE ops_alerts SET status = ?, acknowledged_by = COALESCE(acknowledged_by, ?), resolved_at = IF(? = 'RESOLVED', UTC_TIMESTAMP(), resolved_at) WHERE id = ? AND status <> 'RESOLVED'`,
    [status, req.user.id, status, intParam(req.params.id)]);
  if (!r.affectedRows) throw notFound('Alert not found or already resolved');
  await db.tx((t) => audit(t, { actor: req.user, action: `OPS_ALERT_${status}`, entityType: 'OPS_ALERT', entityRef: req.params.id }));
  res.json({ status });
}));

// ---------- Dispatch intelligence ----------
router.get('/dispatch', asyncH(async (req, res) => {
  const [m, cfg] = await Promise.all([dispatch.metrics(req.query), settings.get('dispatch')]);
  res.json({ ...m, settings: cfg });
}));
router.get('/dispatch/queue', asyncH(async (_req, res) => {
  const rows = await db.query(`SELECT j.id, j.reason, j.status, j.priority, j.attempts, j.max_attempts, j.next_run_at, j.last_error, j.created_at, j.updated_at,
                                      s.shipment_number, s.status AS shipment_status, s.priority AS shipment_priority, s.dest_pincode, s.dest_city, o.order_number, o.is_demo
                                 FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id JOIN orders o ON o.id = s.order_id
                                WHERE j.status IN ('QUEUED','PROCESSING','WAITING_CAPACITY','FAILED') ORDER BY FIELD(j.status,'FAILED','WAITING_CAPACITY','PROCESSING','QUEUED'), j.priority DESC, j.id LIMIT 300`);
  res.json({ items: rows });
}));
router.get('/dispatch/decisions/:shipmentNumber', asyncH(async (req, res) => {
  const sh = await db.one('SELECT id FROM shipments WHERE shipment_number = ?', [req.params.shipmentNumber]);
  if (!sh) throw notFound('Shipment not found');
  const rows = await db.query(`SELECT d.*, u.full_name AS agent, a.full_name AS actor FROM dispatch_decisions d LEFT JOIN users u ON u.id = d.chosen_agent_user_id
                                 LEFT JOIN users a ON a.id = d.actor_user_id WHERE d.shipment_id = ? ORDER BY d.id DESC LIMIT 30`, [sh.id]);
  res.json({ items: rows.map((r) => ({ ...r, candidates: parse(r.candidates), weights: parse(r.weights) })) });
}));
router.get('/dispatch/preview/:shipmentNumber', asyncH(async (req, res) => res.json(await dispatch.preview(req.params.shipmentNumber))));
router.post('/dispatch/:action(pause|resume|enable|disable)', adminOnly, asyncH(async (req, res) => {
  const patch = { pause: { paused: true }, resume: { paused: false }, enable: { autoAssignEnabled: true }, disable: { autoAssignEnabled: false } }[req.params.action];
  const next = await settings.update('dispatch', patch);
  await db.tx((t) => audit(t, { actor: req.user, action: `AUTO_DISPATCH_${req.params.action.toUpperCase()}`, entityType: 'SETTINGS', entityRef: 'dispatch', details: patch }));
  if (!next.paused && next.autoAssignEnabled) dispatch.kick();
  res.json({ settings: next });
}));
router.post('/dispatch/jobs/:id/retry', adminOnly, asyncH(async (req, res) => res.json(await dispatch.retry(intParam(req.params.id), req.user))));
router.post('/dispatch/retry-waiting', adminOnly, asyncH(async (req, res) => res.json(await dispatch.retryAllWaiting(req.user))));
router.post('/dispatch/run-now', adminOnly, asyncH(async (_req, res) => res.json(await dispatch.tick())));
router.post('/dispatch/handover', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { shipmentNumber: { type: 'string', required: true, max: 30 }, toAgentCode: { type: 'string', required: true, max: 20, label: 'Agent' }, reason: { type: 'string', required: true, min: 5, max: 300 } });
  res.json(await dispatch.handover({ ...v, actor: req.user }));
}));
router.post('/shipments/:number/priority', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { priority: { type: 'enum', enum: ['NORMAL', 'HIGH', 'URGENT'] }, hold: { type: 'bool' }, note: { type: 'string', max: 300 } });
  await db.tx(async (t) => {
    const sh = await t.one('SELECT * FROM shipments WHERE shipment_number = ? FOR UPDATE', [req.params.number]);
    if (!sh) throw notFound('Shipment not found');
    if (v.priority) await t.query('UPDATE shipments SET priority = ? WHERE id = ?', [v.priority, sh.id]);
    if (v.hold !== undefined) await t.query('UPDATE shipments SET dispatch_hold = ? WHERE id = ?', [v.hold ? 1 : 0, sh.id]);
    if (v.priority) await t.query("UPDATE dispatch_jobs SET priority = ? WHERE shipment_id = ? AND status IN ('QUEUED','WAITING_CAPACITY')", [{ NORMAL: 5, HIGH: 7, URGENT: 9 }[v.priority], sh.id]);
    if (v.hold === false && dispatch.PRE_PICKUP.includes(sh.status)) {
      const live = await t.one("SELECT id FROM driver_assignments WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')", [sh.id]);
      if (!live) await dispatch.enqueue(t, sh.id, 'MANUAL_RETRY');
    }
    await audit(t, { actor: req.user, action: 'DISPATCH_PRIORITY', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: v });
  });
  dispatch.kick();
  res.json({ ok: true });
}));
router.patch('/agents/:code', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { maxActive: { type: 'int', min: 0, max: 50, label: 'Capacity' }, autoDispatch: { type: 'bool' }, areas: { type: 'array', max: 30 },
    availability: { type: 'enum', enum: ['AVAILABLE', 'BUSY', 'OFF_DUTY'] }, maxWeightGrams: { type: 'int', min: 0, max: 1000000 }, reason: { type: 'string', max: 300 } });
  const out = await db.tx(async (t) => {
    const a = await t.one('SELECT da.*, u.full_name FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.agent_code = ? FOR UPDATE', [req.params.code]);
    if (!a) throw notFound('Agent not found');
    if (v.maxActive !== undefined) await t.query('UPDATE delivery_agents SET max_active_shipments = ? WHERE user_id = ?', [v.maxActive, a.user_id]);
    if (v.autoDispatch !== undefined) await t.query('UPDATE delivery_agents SET auto_dispatch_enabled = ? WHERE user_id = ?', [v.autoDispatch ? 1 : 0, a.user_id]);
    if (v.maxWeightGrams !== undefined) await t.query('UPDATE delivery_agents SET max_weight_grams = ? WHERE user_id = ?', [v.maxWeightGrams || null, a.user_id]);
    if (v.availability) await t.query('UPDATE delivery_agents SET availability = ? WHERE user_id = ?', [v.availability, a.user_id]);
    if (v.areas) {
      const clean = [...new Set(v.areas.map((x) => String(x).trim()).filter((x) => /^\d{2,6}$/.test(x)))];
      if (clean.length !== v.areas.length) throw badRequest('Service areas must be 2–6 digit PIN code prefixes', { areas: 'Invalid' });
      await t.query('DELETE FROM agent_service_areas WHERE agent_user_id = ?', [a.user_id]);
      for (const x of clean) await t.query('INSERT INTO agent_service_areas (agent_user_id, pincode_prefix) VALUES (?,?)', [a.user_id, x]);
    }
    let released = 0;
    if (v.availability === 'OFF_DUTY' || v.autoDispatch === false || v.maxActive === 0) released = v.availability === 'OFF_DUTY' ? await dispatch.releaseAgent(t, a.user_id, v.reason || 'set off duty by operations') : 0;
    await audit(t, { actor: req.user, action: 'AGENT_DISPATCH_SETTINGS', entityType: 'AGENT', entityRef: a.agent_code, details: v });
    return { released };
  });
  dispatch.kick();
  res.json({ ok: true, ...out });
}));

// ---------- Settings ----------
const SETTING_RULES = {
  dispatch: {
    autoAssignEnabled: 'bool', paused: 'bool', acceptanceTimeoutMinutes: [1, 240], maxAttempts: [1, 20], batchSize: [1, 100], retryBackoffSeconds: [5, 3600],
    'weights.distance': [0, 100], 'weights.capacity': [0, 100], 'weights.urgency': [0, 100], 'weights.performance': [0, 100], 'weights.cost': [0, 100],
  },
  inventory: {
    reviewPeriodDays: [1, 60], fallbackSafetyDays: [0, 60], overstockCoverageDays: [15, 365], slowMovingDays: [7, 180], forecastRefreshMinutes: [30, 1440], monthlyBudgetPaise: [0, 1e12],
    'serviceLevel.A': [0.5, 0.999], 'serviceLevel.B': [0.5, 0.999], 'serviceLevel.C': [0.5, 0.999], 'serviceLevel.DEFAULT': [0.5, 0.999],
  },
};
router.get('/settings', asyncH(async (_req, res) => res.json(await settings.all(true))));
router.patch('/settings/:key(dispatch|inventory)', adminOnly, asyncH(async (req, res) => {
  const rules = SETTING_RULES[req.params.key]; const patch = {}; const errors = {};
  const flat = (o, pre = '') => Object.entries(o || {}).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? flat(v, `${pre}${k}.`) : [[`${pre}${k}`, v]]));
  for (const [path, val] of flat(req.body)) {
    const rule = rules[path];
    if (!rule) { errors[path] = 'Not an editable setting'; continue; }
    if (rule === 'bool') { if (typeof val !== 'boolean') { errors[path] = 'Must be true or false'; continue; } } else {
      const n = Number(val);
      if (!Number.isFinite(n) || n < rule[0] || n > rule[1]) { errors[path] = `Must be between ${rule[0]} and ${rule[1]}`; continue; }
    }
    const keys = path.split('.'); let cur = patch;
    keys.slice(0, -1).forEach((k) => { cur[k] = cur[k] || {}; cur = cur[k]; });
    cur[keys[keys.length - 1]] = rule === 'bool' ? val : Number(val);
  }
  if (Object.keys(errors).length) throw badRequest('Some settings are invalid', errors);
  if (!Object.keys(patch).length) throw badRequest('Nothing to change');
  const next = await settings.update(req.params.key, patch);
  if (req.params.key === 'dispatch' && Object.values(next.weights).reduce((a, b) => a + b, 0) === 0) {
    await settings.update('dispatch', { weights: settings.DEFAULTS.dispatch.weights });
    throw badRequest('At least one scoring weight must be above zero');
  }
  await db.tx((t) => audit(t, { actor: req.user, action: 'SETTINGS_CHANGED', entityType: 'SETTINGS', entityRef: req.params.key, details: patch }));
  if (req.params.key === 'inventory') risk.recomputeAll('SETTINGS').catch(() => {});
  res.json({ settings: next });
}));

// ---------- Demo load generator (labelled DEMO, reversible) ----------
router.get('/demo/orders', asyncH(async (_req, res) => res.json(await intelReports.demoStatus())));
router.post('/demo/orders', adminOnly, asyncH(async (req, res) => {
  const v = validate(req.body, { count: { type: 'int', required: true, min: 1, max: 500 } });
  res.status(202).json(await intelReports.startDemoOrders(v.count, req.user));
}));
router.post('/demo/orders/cleanup', adminOnly, asyncH(async (req, res) => res.json(await intelReports.cleanupDemoOrders(req.user))));

// ---------- Simulator ----------
router.post('/simulate', asyncH(async (req, res) => res.json(await simulator.run(req.body || {}))));
router.get('/simulations', asyncH(async (_req, res) => res.json({ items: await simulator.list() })));
router.get('/simulations/:id', asyncH(async (req, res) => {
  const s = await db.one('SELECT * FROM simulation_scenarios WHERE id = ?', [intParam(req.params.id)]);
  if (!s) throw notFound('Scenario not found');
  res.json({ ...s, inputs: parse(s.inputs), results: parse(s.results) });
}));
router.post('/simulations', asyncH(async (req, res) => {
  const v = validate(req.body, { name: { type: 'string', required: true, min: 3, max: 140 } });
  res.status(201).json(await simulator.save({ name: v.name, inputs: req.body.inputs || {}, actor: req.user }));
}));

// ---------- Copilot ----------
router.post('/copilot', asyncH(async (req, res) => {
  const v = validate(req.body, { question: { type: 'string', required: true, max: 300 } });
  res.json(await copilot.ask(v.question));
}));

// ---------- Analytics & reports ----------
router.get('/analytics', asyncH(async (req, res) => res.json(await intelReports.analytics(req.query))));
router.get('/reports/:name.csv', asyncH(async (req, res) => {
  const { filename, csv } = await intelReports.csvReport(req.params.name);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));

module.exports = router;
