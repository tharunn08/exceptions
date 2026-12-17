'use strict';
/**
 * Purchase orders: Draft → Pending Approval → Approved → Ordered → In Transit → Partially Received → Received → Closed
 * (+ Rejected / Cancelled). Human approval is required for every financial commitment; nothing is sent
 * to a real supplier (no supplier integration exists). Stock enters on_hand only when usable units are received.
 */
const db = require('../db');
const inventory = require('./inventory');
const { notify, audit } = require('./notify');
const { nextNumber, badRequest, conflict, notFound } = require('../lib/util');
const { istDate, addDays } = require('./forecasting');

const FLOW = {
  DRAFT: ['PENDING_APPROVAL', 'CANCELLED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'DRAFT', 'CANCELLED'],
  APPROVED: ['ORDERED', 'CANCELLED'],
  ORDERED: ['IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  IN_TRANSIT: ['PARTIALLY_RECEIVED', 'RECEIVED'],
  PARTIALLY_RECEIVED: ['PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED'],
  RECEIVED: ['CLOSED'],
};
const LABELS = { DRAFT: 'Draft', PENDING_APPROVAL: 'Pending approval', APPROVED: 'Approved', ORDERED: 'Ordered', IN_TRANSIT: 'In transit', PARTIALLY_RECEIVED: 'Partially received', RECEIVED: 'Received', CLOSED: 'Closed', REJECTED: 'Rejected', CANCELLED: 'Cancelled' };

async function event(t, po, to, note, actor, details) {
  await t.query('INSERT INTO purchase_order_events (po_id, from_status, to_status, note, details, actor_user_id) VALUES (?,?,?,?,?,?)', [po.id, po.status, to, note || null, details ? JSON.stringify(details) : null, actor ? actor.id : null]);
}
async function lock(t, poNumber) {
  const po = await t.one('SELECT * FROM purchase_orders WHERE po_number = ? FOR UPDATE', [poNumber]);
  if (!po) throw notFound('Purchase order not found');
  return po;
}
async function recalcTotal(t, poId) {
  await t.query('UPDATE purchase_orders SET total_paise = (SELECT COALESCE(SUM(qty_ordered * unit_cost_paise),0) FROM purchase_order_items WHERE po_id = ?) WHERE id = ?', [poId, poId]);
}

/** Create a draft PO. From a recommendation: copies recommended qty/supplier and links them (idempotent per recommendation). */
async function createDraft({ supplierId, lines, actor, source = 'MANUAL', recommendationId, notes, idempotencyKey, expedite }) {
  return db.tx(async (t) => {
    if (idempotencyKey) {
      const prev = await t.one('SELECT po_number FROM purchase_orders WHERE idempotency_key = ?', [idempotencyKey]);
      if (prev) return { poNumber: prev.po_number, idempotent: true };
    }
    let rec = null;
    if (recommendationId) {
      rec = await t.one('SELECT * FROM replenishment_recommendations WHERE id = ? FOR UPDATE', [recommendationId]);
      if (!rec) throw notFound('Recommendation not found');
      if (rec.status !== 'OPEN') throw conflict(`Recommendation is already ${rec.status.toLowerCase()}`);
      supplierId = supplierId || rec.supplier_id;
      lines = lines && lines.length ? lines : [{ productId: rec.product_id, qty: rec.qty }];
      expedite = expedite ?? !!rec.expedite;
    }
    const sup = await t.one('SELECT * FROM suppliers WHERE id = ? AND is_active = 1', [supplierId || 0]);
    if (!sup) throw badRequest('Choose an active supplier');
    if (!Array.isArray(lines) || !lines.length) throw badRequest('Add at least one product');
    // Duplicate prevention: one open PO line per product per supplier
    for (const l of lines) {
      const dup = await t.one(`SELECT po.po_number FROM purchase_orders po JOIN purchase_order_items i ON i.po_id = po.id
                                WHERE i.product_id = ? AND po.supplier_id = ? AND po.status IN ('DRAFT','PENDING_APPROVAL','APPROVED') LIMIT 1`, [l.productId, sup.id]);
      if (dup) throw conflict(`An open purchase order (${dup.po_number}) already covers this product with ${sup.name}. Edit that order instead.`);
    }
    const poNumber = await nextNumber(t, 'PO');
    const sp = new Map((await t.query('SELECT * FROM supplier_products WHERE supplier_id = ?', [sup.id])).map((r) => [r.product_id, r]));
    const lead = Math.max(...lines.map((l) => (sp.get(Number(l.productId)) || {}).lead_time_days || 7));
    const r = await t.query(`INSERT INTO purchase_orders (po_number, supplier_id, status, source, expedite, expected_delivery_date, notes, idempotency_key, created_by)
                             VALUES (?,?, 'DRAFT', ?,?,?,?,?,?)`, [poNumber, sup.id, source, expedite ? 1 : 0, addDays(istDate(), lead), notes || null, idempotencyKey || null, actor ? actor.id : null]);
    for (const l of lines) {
      const s = sp.get(Number(l.productId));
      if (!s) throw badRequest(`${sup.name} does not supply product ${l.productId}`);
      const qty = Number(l.qty);
      if (!Number.isInteger(qty) || qty < 1) throw badRequest('Quantities must be whole numbers ≥ 1');
      if (qty < s.moq) throw badRequest(`Minimum order for this product from ${sup.name} is ${s.moq}`);
      await t.query('INSERT INTO purchase_order_items (po_id, product_id, qty_ordered, unit_cost_paise, recommended_qty) VALUES (?,?,?,?,?)',
        [r.insertId, l.productId, qty, s.unit_cost_paise, rec && rec.product_id === Number(l.productId) ? rec.qty : null]);
    }
    await recalcTotal(t, r.insertId);
    const po = await t.one('SELECT * FROM purchase_orders WHERE id = ?', [r.insertId]);
    await t.query('INSERT INTO purchase_order_events (po_id, from_status, to_status, note, actor_user_id) VALUES (?, NULL, ?, ?, ?)', [po.id, 'DRAFT', rec ? `Created from recommendation #${rec.id}` : 'Created manually', actor ? actor.id : null]);
    if (rec) {
      await t.query("UPDATE replenishment_recommendations SET status = 'CONVERTED', po_id = ? WHERE id = ?", [po.id, rec.id]);
      if (supplierId && rec.supplier_id && Number(supplierId) !== rec.supplier_id) {
        await t.query('INSERT INTO recommendation_overrides (entity_type, entity_ref, original, modified, reason, actor_user_id) VALUES (?,?,?,?,?,?)',
          ['RECOMMENDATION', String(rec.id), JSON.stringify({ supplierId: rec.supplier_id, qty: rec.qty }), JSON.stringify({ supplierId: Number(supplierId), qty: lines[0].qty }), 'Supplier changed when creating the draft', actor ? actor.id : null]);
      }
    }
    await audit(t, { actor, action: 'PO_CREATED', entityType: 'PURCHASE_ORDER', entityRef: poNumber, details: { supplier: sup.code, lines, source } });
    return { poNumber };
  });
}

/** Edit quantities / supplier while Draft or Pending Approval; changes vs recommendation require a reason and are recorded. */
async function edit({ poNumber, actor, lines, supplierId, reason }) {
  return db.tx(async (t) => {
    const po = await lock(t, poNumber);
    if (!['DRAFT', 'PENDING_APPROVAL'].includes(po.status)) throw conflict('Only draft or pending orders can be edited');
    if (!reason || reason.trim().length < 3) throw badRequest('Give a reason for changing the order', { reason: 'Required' });
    const items = await t.query('SELECT * FROM purchase_order_items WHERE po_id = ?', [po.id]);
    const original = { supplierId: po.supplier_id, lines: items.map((i) => ({ productId: i.product_id, qty: i.qty_ordered, recommended: i.recommended_qty })) };
    let sid = po.supplier_id;
    if (supplierId && Number(supplierId) !== po.supplier_id) {
      const sup = await t.one('SELECT id FROM suppliers WHERE id = ? AND is_active = 1', [supplierId]);
      if (!sup) throw badRequest('Unknown supplier');
      sid = sup.id;
    }
    const sp = new Map((await t.query('SELECT * FROM supplier_products WHERE supplier_id = ?', [sid])).map((r) => [r.product_id, r]));
    for (const it of items) {
      const s = sp.get(it.product_id);
      if (!s) throw badRequest('The selected supplier does not supply every product on this order');
      const l = (lines || []).find((x) => Number(x.productId) === it.product_id);
      const qty = l ? Number(l.qty) : it.qty_ordered;
      if (!Number.isInteger(qty) || qty < 1) throw badRequest('Quantities must be whole numbers ≥ 1');
      if (qty < s.moq) throw badRequest(`Minimum order quantity is ${s.moq}`);
      await t.query('UPDATE purchase_order_items SET qty_ordered = ?, unit_cost_paise = ? WHERE id = ?', [qty, s.unit_cost_paise, it.id]);
    }
    const lead = Math.max(...items.map((i) => (sp.get(i.product_id) || {}).lead_time_days || 7));
    await t.query('UPDATE purchase_orders SET supplier_id = ?, expected_delivery_date = ? WHERE id = ?', [sid, addDays(istDate(), lead), po.id]);
    await recalcTotal(t, po.id);
    const modified = { supplierId: sid, lines: (await t.query('SELECT product_id, qty_ordered FROM purchase_order_items WHERE po_id = ?', [po.id])).map((i) => ({ productId: i.product_id, qty: i.qty_ordered })) };
    await t.query('INSERT INTO recommendation_overrides (entity_type, entity_ref, original, modified, reason, actor_user_id) VALUES (?,?,?,?,?,?)', ['PURCHASE_ORDER', poNumber, JSON.stringify(original), JSON.stringify(modified), reason, actor.id]);
    await event(t, po, po.status, `Edited: ${reason}`, actor, { original, modified });
    await audit(t, { actor, action: 'PO_EDITED', entityType: 'PURCHASE_ORDER', entityRef: poNumber, details: { original, modified, reason } });
    return { ok: true };
  });
}

async function transition({ poNumber, actor, to, note, supplierReference }) {
  return db.tx(async (t) => {
    const po = await lock(t, poNumber);
    if (!(FLOW[po.status] || []).includes(to)) throw conflict(`Cannot move a ${LABELS[po.status].toLowerCase()} order to ${(LABELS[to] || to).toLowerCase()}`);
    if (['REJECTED', 'CANCELLED'].includes(to) && (!note || note.trim().length < 3)) throw badRequest('A reason is required', { note: 'Required' });
    if (['APPROVED', 'REJECTED'].includes(to) && actor.role !== 'ADMIN') throw conflict('Only an admin can approve or reject purchase orders');
    if (['RECEIVED', 'PARTIALLY_RECEIVED'].includes(to)) throw badRequest('Record a goods receipt to receive stock');
    const sets = ['status = ?']; const vals = [to];
    if (to === 'APPROVED') { sets.push('approved_by = ?', 'approved_at = UTC_TIMESTAMP()'); vals.push(actor.id); }
    if (to === 'ORDERED') {
      sets.push('ordered_at = UTC_TIMESTAMP()', 'supplier_reference = ?'); vals.push(supplierReference || null);
      const lead = await t.one('SELECT MAX(sp.lead_time_days) AS l FROM purchase_order_items i JOIN supplier_products sp ON sp.product_id = i.product_id AND sp.supplier_id = ? WHERE i.po_id = ?', [po.supplier_id, po.id]);
      sets.push('expected_delivery_date = ?'); vals.push(addDays(istDate(), lead && lead.l ? lead.l : 7));
    }
    if (to === 'CANCELLED') { sets.push('cancel_reason = ?'); vals.push(note); }
    await t.query(`UPDATE purchase_orders SET ${sets.join(', ')} WHERE id = ?`, [...vals, po.id]);
    await event(t, po, to, note || (to === 'ORDERED' && supplierReference ? `Supplier confirmation ${supplierReference}` : null), actor);
    if (to === 'PENDING_APPROVAL') await notify(t, { audience: 'ADMIN', type: 'PO_APPROVAL', title: `Purchase order ${poNumber} needs approval`, body: `Total ₹${(po.total_paise / 100).toLocaleString('en-IN')}`, link: `/admin/#/purchase-orders/${poNumber}` });
    await audit(t, { actor, action: `PO_${to}`, entityType: 'PURCHASE_ORDER', entityRef: poNumber, details: { note, supplierReference } });
    t.after(() => require('./risk').recomputeAll('PO_STATUS').catch(() => {}));
    return { status: to };
  });
}

/** Goods receipt: usable units → on_hand, damaged → quarantine, rejected → not stocked. Idempotent by key. */
async function receive({ poNumber, actor, lines, note, idempotencyKey }) {
  return db.tx(async (t) => {
    if (idempotencyKey) {
      const prev = await t.one('SELECT grn_number FROM goods_receipts WHERE idempotency_key = ?', [idempotencyKey]);
      if (prev) return { grnNumber: prev.grn_number, idempotent: true };
    }
    const po = await lock(t, poNumber);
    if (!['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'].includes(po.status)) throw conflict('Stock can only be received for ordered purchase orders');
    const items = await t.query('SELECT * FROM purchase_order_items WHERE po_id = ? FOR UPDATE', [po.id]);
    const grnNumber = await nextNumber(t, 'GRN');
    const g = await t.query('INSERT INTO goods_receipts (grn_number, po_id, received_by, note, idempotency_key) VALUES (?,?,?,?,?)', [grnNumber, po.id, actor.id, note || null, idempotencyKey || null]);
    let any = false;
    for (const l of lines || []) {
      const it = items.find((i) => i.id === Number(l.poItemId));
      if (!it) throw badRequest('Line is not on this purchase order');
      const rec = Number(l.received || 0); const dmg = Number(l.damaged || 0); const rej = Number(l.rejected || 0);
      if (![rec, dmg, rej].every((v) => Number.isInteger(v) && v >= 0)) throw badRequest('Quantities must be whole numbers');
      const remaining = it.qty_ordered - it.qty_received - it.qty_damaged - it.qty_rejected;
      if (rec + dmg + rej > remaining) throw badRequest(`Only ${remaining} unit(s) remain outstanding on this line`);
      if (rec + dmg + rej === 0) continue;
      any = true;
      await t.query('INSERT INTO goods_receipt_items (grn_id, po_item_id, qty_received, qty_damaged, qty_rejected) VALUES (?,?,?,?,?)', [g.insertId, it.id, rec, dmg, rej]);
      await t.query('UPDATE purchase_order_items SET qty_received = qty_received + ?, qty_damaged = qty_damaged + ?, qty_rejected = qty_rejected + ? WHERE id = ?', [rec, dmg, rej, it.id]);
      if (rec) await inventory.applyDelta(t, it.product_id, { onHand: rec }, 'RECEIPT', { ref: { type: 'GRN', id: grnNumber }, note: `Received on ${poNumber}`, actorId: actor.id, idempotencyKey: `grn:${g.insertId}:${it.id}` });
      if (dmg) await inventory.applyDelta(t, it.product_id, { quarantined: dmg }, 'DAMAGE', { ref: { type: 'GRN', id: grnNumber }, note: `Damaged on arrival (${poNumber})`, actorId: actor.id });
    }
    if (!any) throw badRequest('Enter at least one received, damaged or rejected quantity');
    const after = await t.query('SELECT qty_ordered - qty_received - qty_damaged - qty_rejected AS rem FROM purchase_order_items WHERE po_id = ?', [po.id]);
    const to = after.every((a) => a.rem <= 0) ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
    await t.query('UPDATE purchase_orders SET status = ?, actual_delivery_date = COALESCE(actual_delivery_date, ?) WHERE id = ?', [to, istDate(), po.id]);
    if (to === 'RECEIVED') await t.query('UPDATE purchase_orders SET actual_delivery_date = ? WHERE id = ?', [istDate(), po.id]);
    await event(t, po, to, `Goods receipt ${grnNumber}${note ? ` — ${note}` : ''}`, actor, { lines });
    await notify(t, { audience: 'ADMIN', type: 'STOCK_RECEIVED', title: `Stock received · ${poNumber}`, body: `${grnNumber}: ${to === 'RECEIVED' ? 'order complete' : 'partial delivery'}.`, link: `/admin/#/purchase-orders/${poNumber}` });
    await audit(t, { actor, action: 'GOODS_RECEIVED', entityType: 'PURCHASE_ORDER', entityRef: poNumber, details: { grnNumber, lines } });
    return { grnNumber, status: to };
  });
}

async function detail(poNumber) {
  const po = await db.one('SELECT po.*, s.name AS supplier_name, s.code AS supplier_code, s.is_demo AS supplier_demo FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id WHERE po.po_number = ?', [poNumber]);
  if (!po) throw notFound('Purchase order not found');
  const [items, events, receipts, overrides] = await Promise.all([
    db.query('SELECT i.*, p.name, p.sku FROM purchase_order_items i JOIN products p ON p.id = i.product_id WHERE i.po_id = ?', [po.id]),
    db.query('SELECT e.*, u.full_name AS actor FROM purchase_order_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.po_id = ? ORDER BY e.id', [po.id]),
    db.query(`SELECT g.grn_number, g.received_at, g.note, u.full_name AS receiver, gi.po_item_id, gi.qty_received, gi.qty_damaged, gi.qty_rejected
                FROM goods_receipts g JOIN goods_receipt_items gi ON gi.grn_id = g.id LEFT JOIN users u ON u.id = g.received_by WHERE g.po_id = ? ORDER BY g.id`, [po.id]),
    db.query("SELECT * FROM recommendation_overrides WHERE entity_type = 'PURCHASE_ORDER' AND entity_ref = ? ORDER BY id", [poNumber]),
  ]);
  return { ...po, label: LABELS[po.status], next: FLOW[po.status] || [], items, events, receipts, overrides };
}

module.exports = { createDraft, edit, transition, receive, detail, FLOW, LABELS };
