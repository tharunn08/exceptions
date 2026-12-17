'use strict';
/**
 * Ghost-stock reconciliation: physical count → discrepancy → admin approval → ledger adjustment.
 * Approved counts set on_hand to the counted quantity (COUNT_ADJUST) and immediately re-run risk.
 */
const db = require('../db');
const inventory = require('./inventory');
const { notify, audit } = require('./notify');
const { nextNumber, badRequest, conflict, notFound } = require('../lib/util');
const risk = require('./risk');

async function submitCount({ productRef, countedQty, reason = 'CYCLE_COUNT', method = 'MANUAL', note, actor }) {
  return db.tx(async (t) => {
    const p = await t.one('SELECT p.id, p.sku, p.name FROM products p WHERE p.sku = ? OR p.barcode = ? OR p.id = ?', [String(productRef), String(productRef), Number(productRef) || 0]);
    if (!p) throw notFound('No product matches that SKU or barcode');
    const b = await t.one('SELECT on_hand FROM inventory_balances WHERE product_id = ? FOR UPDATE', [p.id]);
    const counted = Number(countedQty);
    if (!Number.isInteger(counted) || counted < 0) throw badRequest('Counted quantity must be a whole number ≥ 0', { countedQty: 'Invalid' });
    const diff = counted - b.on_hand;
    const n = await nextNumber(t, 'CNT');
    const status = diff === 0 ? 'NO_DISCREPANCY' : 'PENDING_APPROVAL';
    await t.query(`INSERT INTO inventory_counts (count_number, product_id, recorded_qty, counted_qty, discrepancy, reason, method, note, status, counted_by) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [n, p.id, b.on_hand, counted, diff, reason, method, note || null, status, actor.id]);
    if (diff === 0) await t.query('UPDATE inventory_balances SET last_counted_at = UTC_TIMESTAMP() WHERE product_id = ?', [p.id]);
    else {
      await risk.raiseAlert(t, { category: 'INVENTORY', type: 'STOCK_DISCREPANCY', ref: p.sku, severity: Math.abs(diff) >= 10 ? 'HIGH' : 'MEDIUM', title: `Stock discrepancy · ${p.name}`,
        message: `Recorded ${b.on_hand}, counted ${counted} (${diff > 0 ? '+' : ''}${diff}). Count ${n} awaits approval.`, action: 'Review and approve or reject the count', link: '/admin/#/reconciliation' });
      await notify(t, { audience: 'ADMIN', type: 'STOCK_DISCREPANCY', title: `Stock discrepancy: ${p.name}`, body: `Recorded ${b.on_hand}, counted ${counted}.`, link: '/admin/#/reconciliation' });
    }
    await audit(t, { actor, action: 'STOCK_COUNTED', entityType: 'INVENTORY_COUNT', entityRef: n, details: { sku: p.sku, recorded: b.on_hand, counted, method } });
    return { countNumber: n, recorded: b.on_hand, counted, discrepancy: diff, status };
  });
}

async function decide({ countNumber, actor, approve, note }) {
  return db.tx(async (t) => {
    const c = await t.one('SELECT c.*, p.sku, p.name FROM inventory_counts c JOIN products p ON p.id = c.product_id WHERE count_number = ? FOR UPDATE', [countNumber]);
    if (!c) throw notFound('Count not found');
    if (c.status !== 'PENDING_APPROVAL') throw conflict('This count has already been decided');
    if (!approve && (!note || note.length < 3)) throw badRequest('Give a reason for rejecting', { note: 'Required' });
    if (approve) {
      const b = await t.one('SELECT on_hand, reserved FROM inventory_balances WHERE product_id = ? FOR UPDATE', [c.product_id]);
      // Apply the discrepancy relative to the CURRENT balance (stock may have moved since the count)
      const delta = c.counted_qty - c.recorded_qty;
      const target = b.on_hand + delta;
      if (target < b.reserved) throw conflict(`Counted stock leaves ${target} unit(s) but ${b.reserved} are reserved for orders. Hold or cancel affected orders first.`);
      const type = delta < 0 ? (c.reason === 'DAMAGED' ? 'DAMAGE' : 'LOSS') : 'COUNT_ADJUST';
      if (type === 'DAMAGE') await inventory.applyDelta(t, c.product_id, { onHand: delta, quarantined: -delta }, 'DAMAGE', { ref: { type: 'COUNT', id: countNumber }, note: `Damaged units found in count${note ? `: ${note}` : ''}`, actorId: actor.id });
      else await inventory.applyDelta(t, c.product_id, { onHand: delta }, type === 'LOSS' ? 'LOSS' : 'COUNT_ADJUST', { ref: { type: 'COUNT', id: countNumber }, note: `Reconciled physical count${note ? `: ${note}` : ''}`, actorId: actor.id, idempotencyKey: `count:${c.id}` });
      await t.query('UPDATE inventory_balances SET last_counted_at = UTC_TIMESTAMP() WHERE product_id = ?', [c.product_id]);
    }
    await t.query('UPDATE inventory_counts SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(), decision_note = ? WHERE id = ?', [approve ? 'APPROVED' : 'REJECTED', actor.id, note || null, c.id]);
    const open = await t.one("SELECT COUNT(*) AS n FROM inventory_counts WHERE product_id = ? AND status = 'PENDING_APPROVAL'", [c.product_id]);
    if (!open.n) await risk.resolveAlert(t, 'STOCK_DISCREPANCY', c.sku);
    await audit(t, { actor, action: approve ? 'COUNT_APPROVED' : 'COUNT_REJECTED', entityType: 'INVENTORY_COUNT', entityRef: countNumber, details: { note } });
    return { status: approve ? 'APPROVED' : 'REJECTED' };
  });
}

/** Record damaged / lost units found outside a full count. */
async function recordLoss({ productId, qty, kind, note, actor }) {
  if (!['DAMAGE', 'LOSS'].includes(kind)) throw badRequest('Choose damaged or lost');
  const q = Number(qty);
  if (!Number.isInteger(q) || q < 1) throw badRequest('Quantity must be ≥ 1');
  if (!note || note.length < 3) throw badRequest('Describe what happened', { note: 'Required' });
  return db.tx(async (t) => {
    if (kind === 'DAMAGE') await inventory.recordDamage(t, productId, q, { note, actorId: actor.id, ref: { type: 'MANUAL', id: String(productId) } });
    else await inventory.applyDelta(t, productId, { onHand: -q }, 'LOSS', { ref: { type: 'MANUAL', id: String(productId) }, note, actorId: actor.id });
    await audit(t, { actor, action: `STOCK_${kind}`, entityType: 'PRODUCT', entityRef: String(productId), details: { qty: q, note } });
    return { ok: true };
  });
}

module.exports = { submitCount, decide, recordLoss };
