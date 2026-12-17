'use strict';
/**
 * Minimum fulfilment inventory: available = on_hand - reserved.
 *  - reserve at order confirmation (atomic conditional UPDATE — no overselling under concurrency)
 *  - fulfil (deduct on_hand + reserved) when the shipment is picked up
 *  - release reservation if a shipment is cancelled before pickup
 *  - restock when goods physically come back (RTO received / return inspection passed)
 */
const { conflict } = require('../lib/util');

async function move(t, productId, type, onHandDelta, reservedDelta, ref, note, actorId) {
  await t.query(
    `INSERT INTO inventory_movements (product_id, movement_type, qty_on_hand_delta, qty_reserved_delta, reference_type, reference_id, note, actor_user_id)
     VALUES (?,?,?,?,?,?,?,?)`,
    [productId, type, onHandDelta, reservedDelta, ref ? ref.type : null, ref ? ref.id : null, note || null, actorId || null],
  );
}

async function reserve(t, items, ref) {
  // Lock rows in a consistent order to avoid deadlocks between concurrent checkouts
  const sorted = [...items].sort((a, b) => a.productId - b.productId);
  for (const it of sorted) {
    const r = await t.query(
      'UPDATE inventory_balances SET reserved = reserved + ? WHERE product_id = ? AND on_hand - reserved >= ?',
      [it.quantity, it.productId, it.quantity],
    );
    if (r.affectedRows !== 1) {
      const bal = await t.one('SELECT on_hand - reserved AS available FROM inventory_balances WHERE product_id = ?', [it.productId]);
      throw conflict(`Only ${Math.max(0, bal ? bal.available : 0)} unit(s) of ${it.name || 'this product'} left in stock`, { productId: it.productId, available: bal ? bal.available : 0 });
    }
    await move(t, it.productId, 'RESERVE', 0, it.quantity, ref, 'Reserved at order confirmation');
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
    await t.query('UPDATE inventory_balances SET reserved = reserved - ? WHERE product_id = ?', [l.qty, l.product_id]);
    await move(t, l.product_id, 'RELEASE', 0, -l.qty, { type: 'SHIPMENT', id: shipment.shipment_number }, 'Reservation released (cancelled before pickup)', actorId);
  }
}

async function fulfilShipment(t, shipment, actorId) {
  if (shipment.inventory_fulfilled) return;
  for (const l of await shipmentLines(t, shipment.id)) {
    await t.query('UPDATE inventory_balances SET reserved = reserved - ?, on_hand = on_hand - ? WHERE product_id = ?', [l.qty, l.qty, l.product_id]);
    await move(t, l.product_id, 'FULFIL', -l.qty, -l.qty, { type: 'SHIPMENT', id: shipment.shipment_number }, 'Stock left warehouse at pickup', actorId);
  }
  await t.query('UPDATE shipments SET inventory_fulfilled = 1 WHERE id = ?', [shipment.id]);
}

async function restockShipment(t, shipment, actorId, note) {
  if (!shipment.inventory_fulfilled) return releaseForShipment(t, shipment, actorId);
  for (const l of await shipmentLines(t, shipment.id)) {
    await t.query('UPDATE inventory_balances SET on_hand = on_hand + ? WHERE product_id = ?', [l.qty, l.product_id]);
    await move(t, l.product_id, 'RETURN_RESTOCK', l.qty, 0, { type: 'SHIPMENT', id: shipment.shipment_number }, note || 'RTO received at warehouse', actorId);
  }
}

async function restockLines(t, lines, ref, actorId, note) {
  for (const l of lines) {
    await t.query('UPDATE inventory_balances SET on_hand = on_hand + ? WHERE product_id = ?', [l.quantity, l.product_id]);
    await move(t, l.product_id, 'RETURN_RESTOCK', l.quantity, 0, ref, note, actorId);
  }
}

async function adjust(t, productId, delta, note, actorId) {
  const r = await t.query('UPDATE inventory_balances SET on_hand = on_hand + ? WHERE product_id = ? AND on_hand + ? >= reserved', [delta, productId, delta]);
  if (r.affectedRows !== 1) throw conflict('Adjustment would push stock below reserved quantity');
  await move(t, productId, 'ADJUST', delta, 0, { type: 'MANUAL', id: String(productId) }, note, actorId);
}

module.exports = { reserve, releaseForShipment, fulfilShipment, restockShipment, restockLines, adjust };
