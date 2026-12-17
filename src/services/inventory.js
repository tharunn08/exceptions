'use strict';
/**
 * Inventory ledger — single source of truth for stock.
 *   on_hand      physical, usable stock in the warehouse
 *   reserved     promised to confirmed orders, not yet picked up
 *   available    on_hand − reserved (available-to-promise)
 *   quarantined  damaged / held stock, never sellable
 *   incoming     derived from open purchase orders (never added to on_hand until received)
 *
 * Every change goes through applyDelta(): row lock → validation → update → ledger row with
 * before/after quantities, reference, reason, actor and optional idempotency key.
 * Stock is reserved once (confirmation) and deducted once (pickup); shipments carry an
 * inventory_fulfilled flag so a deduction can never run twice.
 */
const { conflict, badRequest } = require('../lib/util');

let afterChange = null; // risk engine hook (set by risk service) — runs after commit, never inside checkout
function onChange(fn) { afterChange = fn; }

async function applyDelta(t, productId, { onHand = 0, reserved = 0, quarantined = 0 }, type, { ref, note, actorId, actorType = actorId ? 'USER' : 'SYSTEM', idempotencyKey, allowReservedAboveOnHand = false } = {}) {
  if (idempotencyKey) {
    const dup = await t.one('SELECT id FROM inventory_movements WHERE idempotency_key = ?', [idempotencyKey]);
    if (dup) return { duplicate: true };
  }
  const b = await t.one('SELECT on_hand, reserved, quarantined FROM inventory_balances WHERE product_id = ? FOR UPDATE', [productId]);
  if (!b) throw badRequest('Product has no inventory record');
  const next = { on_hand: b.on_hand + onHand, reserved: b.reserved + reserved, quarantined: b.quarantined + quarantined };
  if (next.on_hand < 0 || next.reserved < 0 || next.quarantined < 0) throw conflict('Stock movement would make a quantity negative');
  if (!allowReservedAboveOnHand && next.reserved > next.on_hand) throw conflict('Stock movement would leave fewer units on hand than are reserved for orders');
  await t.query('UPDATE inventory_balances SET on_hand = ?, reserved = ?, quarantined = ? WHERE product_id = ?', [next.on_hand, next.reserved, next.quarantined, productId]);
  await t.query(
    `INSERT INTO inventory_movements (product_id, movement_type, qty_on_hand_delta, qty_reserved_delta, quarantined_delta, on_hand_before, on_hand_after, reserved_before, reserved_after,
       reference_type, reference_id, note, actor_user_id, actor_type, warehouse_id, idempotency_key)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, (SELECT id FROM warehouses WHERE is_primary = 1 LIMIT 1), ?)`,
    [productId, type, onHand, reserved, quarantined, b.on_hand, next.on_hand, b.reserved, next.reserved, ref ? ref.type : null, ref ? String(ref.id) : null,
      note || null, actorId || null, actorType, idempotencyKey || null],
  );
  if (afterChange && t.after) t.after(() => afterChange([productId]));
  return { before: b, after: next };
}

async function reserve(t, items, ref) {
  // Lock rows in a consistent order to avoid deadlocks between concurrent checkouts
  const sorted = [...items].sort((a, b) => a.productId - b.productId);
  for (const it of sorted) {
    const bal = await t.one('SELECT on_hand - reserved AS available FROM inventory_balances WHERE product_id = ? FOR UPDATE', [it.productId]);
    if (!bal || bal.available < it.quantity) {
      throw conflict(`Only ${Math.max(0, bal ? bal.available : 0)} unit(s) of ${it.name || 'this product'} left in stock`, { productId: it.productId, available: bal ? bal.available : 0 });
    }
    await applyDelta(t, it.productId, { reserved: it.quantity }, 'RESERVE', { ref, note: 'Reserved at order confirmation' });
  }
}

async function shipmentLines(t, shipmentId) {
  return t.query(
    `SELECT oi.product_id, SUM(pi.quantity) AS qty
       FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.id
       JOIN order_items oi ON oi.id = pi.order_item_id
      WHERE sp.shipment_id = ? GROUP BY oi.product_id ORDER BY oi.product_id`, [shipmentId]);
}

async function releaseForShipment(t, shipment, actorId) {
  if (shipment.inventory_fulfilled) return;
  for (const l of await shipmentLines(t, shipment.id)) {
    await applyDelta(t, l.product_id, { reserved: -Number(l.qty) }, 'RELEASE', { ref: { type: 'SHIPMENT', id: shipment.shipment_number }, note: 'Reservation released (cancelled before pickup)', actorId });
  }
}

async function fulfilShipment(t, shipment, actorId) {
  const fresh = await t.one('SELECT inventory_fulfilled FROM shipments WHERE id = ? FOR UPDATE', [shipment.id]);
  if (fresh.inventory_fulfilled) return; // never deduct twice
  for (const l of await shipmentLines(t, shipment.id)) {
    const q = Number(l.qty);
    await applyDelta(t, l.product_id, { onHand: -q, reserved: -q }, 'FULFIL', { ref: { type: 'SHIPMENT', id: shipment.shipment_number }, note: 'Stock left warehouse at pickup', actorId, idempotencyKey: `fulfil:${shipment.id}:${l.product_id}` });
  }
  await t.query('UPDATE shipments SET inventory_fulfilled = 1 WHERE id = ?', [shipment.id]);
}

async function restockShipment(t, shipment, actorId, note) {
  const fresh = await t.one('SELECT inventory_fulfilled FROM shipments WHERE id = ?', [shipment.id]);
  if (!fresh.inventory_fulfilled) return releaseForShipment(t, shipment, actorId);
  for (const l of await shipmentLines(t, shipment.id)) {
    await applyDelta(t, l.product_id, { onHand: Number(l.qty) }, 'RETURN_RESTOCK', { ref: { type: 'SHIPMENT', id: shipment.shipment_number }, note: note || 'RTO received at warehouse', actorId, idempotencyKey: `rto:${shipment.id}:${l.product_id}` });
  }
}

async function restockLines(t, lines, ref, actorId, note) {
  for (const l of lines) {
    await applyDelta(t, l.product_id, { onHand: l.quantity }, 'RETURN_RESTOCK', { ref, note, actorId });
  }
}

async function adjust(t, productId, delta, note, actorId) {
  return applyDelta(t, productId, { onHand: delta }, 'ADJUST', { ref: { type: 'MANUAL', id: String(productId) }, note, actorId });
}

/** Record damaged units: move from usable on_hand into quarantine (or straight in, for damaged receipts). */
async function recordDamage(t, productId, qty, { note, actorId, ref, fromOnHand = true }) {
  return applyDelta(t, productId, { onHand: fromOnHand ? -qty : 0, quarantined: qty }, 'DAMAGE', { ref, note, actorId });
}

module.exports = { applyDelta, reserve, releaseForShipment, fulfilShipment, restockShipment, restockLines, adjust, recordDamage, onChange };
