'use strict';
const config = require('../config');
const db = require('../db');
const { nextNumber, badRequest, conflict, randomToken, sha256, toMysql } = require('../lib/util');
const inventory = require('./inventory');
const shipments = require('./shipments');
const { notify, audit } = require('./notify');

/**
 * Create an order + order items + reservation + first shipment + tracking token in ONE transaction.
 * input: { customerUserId?, source, externalSource?, externalReference?, idempotencyKey?, contact{name,phone,email},
 *          address{line,landmark,city,state,pincode,instructions,lat,lng,locationSource,accuracy,confirmed},
 *          items[{productId|sku, quantity}], paymentMethod, actor }
 * Returns { order, shipment, trackingToken, idempotent }
 */
async function createOrder(input) {
  if (!Array.isArray(input.items) || !input.items.length) throw badRequest('Your cart is empty');
  if (input.items.length > 20) throw badRequest('Too many different products in one order');

  // Idempotency: replaying the same checkout returns the original order instead of double-ordering
  if (input.idempotencyKey && input.customerUserId) {
    const prev = await db.one('SELECT * FROM orders WHERE customer_user_id = ? AND idempotency_key = ?', [input.customerUserId, input.idempotencyKey]);
    if (prev) return { order: prev, idempotent: true };
  }
  if (input.externalSource && input.externalReference) {
    const prev = await db.one('SELECT * FROM orders WHERE external_source = ? AND external_reference = ?', [input.externalSource, input.externalReference]);
    if (prev) return { order: prev, idempotent: true };
  }

  try {
    return await db.tx(async (t) => {
      // Price from the database, never from the client
      const lines = [];
      const seen = new Set();
      for (const it of input.items) {
        const qty = Number(it.quantity);
        if (!Number.isInteger(qty) || qty < 1 || qty > 10) throw badRequest('Quantity must be between 1 and 10');
        const p = it.productId
          ? await t.one('SELECT * FROM products WHERE id = ? AND is_active = 1', [it.productId])
          : await t.one('SELECT * FROM products WHERE sku = ? AND is_active = 1', [it.sku]);
        if (!p) throw badRequest(`Product ${it.productId || it.sku} is not available`);
        if (seen.has(p.id)) throw badRequest('Duplicate product lines');
        seen.add(p.id);
        lines.push({ productId: p.id, name: p.name, quantity: qty, unitPricePaise: p.price_paise, weightGrams: p.weight_grams });
      }
      const subtotal = lines.reduce((s, l) => s + l.unitPricePaise * l.quantity, 0);
      const shipping = subtotal >= config.rules.freeShippingThresholdPaise ? 0 : config.rules.shippingFeePaise;
      const orderNumber = await nextNumber(t, 'ORD');
      const a = input.address;
      const hasCoords = a.lat != null && a.lng != null;
      const r = await t.query(
        `INSERT INTO orders (order_number, customer_user_id, source, external_source, external_reference, customer_name, customer_phone, customer_email,
           address_line, landmark, city, state, pincode, delivery_instructions, delivery_lat, delivery_lng, location_source, location_accuracy_m,
           location_confirmed_at, status, payment_method, payment_status, subtotal_paise, shipping_paise, total_paise, idempotency_key, is_demo)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'PLACED', ?,?,?,?,?,?,?)`,
        [orderNumber, input.customerUserId || null, input.source, input.externalSource || null, input.externalReference || null,
          input.contact.name, input.contact.phone, input.contact.email, a.line, a.landmark || null, a.city, a.state, a.pincode,
          a.instructions || null, hasCoords ? a.lat : null, hasCoords ? a.lng : null, hasCoords ? (a.locationSource || 'MAP_PIN') : 'MANUAL',
          hasCoords && a.accuracy ? Math.round(a.accuracy) : null, hasCoords && a.confirmed ? toMysql(new Date()) : null,
          input.paymentMethod, input.paymentMethod === 'COD' ? 'COD_PENDING' : 'DEMO_PAID', subtotal, shipping, subtotal + shipping,
          input.idempotencyKey || null, input.isDemo ? 1 : 0],
      );
      const order = await t.one('SELECT * FROM orders WHERE id = ?', [r.insertId]);
      const allocations = [];
      for (const l of lines) {
        const oi = await t.query('INSERT INTO order_items (order_id, product_id, product_name, unit_price_paise, quantity, line_total_paise) VALUES (?,?,?,?,?,?)',
          [order.id, l.productId, l.name, l.unitPricePaise, l.quantity, l.unitPricePaise * l.quantity]);
        allocations.push({ ...l, orderItemId: oi.insertId });
      }
      // Reserve stock (throws 409 if insufficient → whole transaction rolls back)
      await inventory.reserve(t, lines, { type: 'ORDER', id: orderNumber });

      let sh = await shipments.createShipment(t, order, allocations, { initialStatus: 'ORDER_PLACED', actorId: input.customerUserId, source: input.source === 'API' ? 'INTEGRATION' : 'CUSTOMER' });
      if (input.paymentMethod === 'COD' && shipping) {
        // Shipping fee is collected with the first shipment
        await t.query('UPDATE shipments SET cod_amount_paise = cod_amount_paise + ? WHERE id = ?', [shipping, sh.id]);
        sh = await t.one('SELECT * FROM shipments WHERE id = ?', [sh.id]);
      }
      if (input.priority && input.priority !== 'NORMAL') await t.query('UPDATE shipments SET priority = ? WHERE id = ?', [input.priority, sh.id]);
      // Stock reserved → confirm order immediately, then hand the shipment to the automated dispatch queue
      const confirmed = await shipments.transition(t, sh, 'ORDER_CONFIRMED', { source: 'SYSTEM', skipNotify: true });
      await require('./dispatch').enqueue(t, sh.id, 'NEW');

      const token = randomToken(32);
      await t.query('INSERT INTO tracking_tokens (order_id, token_hash, expires_at) VALUES (?,?, UTC_TIMESTAMP() + INTERVAL ? DAY)',
        [order.id, sha256(token), config.rules.trackingTokenDays]);

      if (input.customerUserId) {
        await t.query('DELETE FROM cart_items WHERE user_id = ?', [input.customerUserId]);
        await notify(t, { audience: 'CUSTOMER', userId: input.customerUserId, type: 'ORDER_CONFIRMED', title: `Order ${orderNumber} confirmed`,
          body: `Thanks! ${lines.length} item(s), total ₹${((subtotal + shipping) / 100).toLocaleString('en-IN')}. Shipment ${sh.shipment_number} created.`,
          link: `/order.html?o=${orderNumber}`, orderId: order.id, shipmentId: sh.id, external: true, contact: { phone: order.customer_phone, email: order.customer_email } });
      }
      await notify(t, { audience: 'ADMIN', type: 'NEW_ORDER', title: `New order ${orderNumber}`,
        body: `${input.contact.name} · ${a.city} ${a.pincode} · ₹${((subtotal + shipping) / 100).toLocaleString('en-IN')} · ${input.paymentMethod === 'COD' ? 'COD' : 'Demo prepaid'}`,
        link: `/admin/#/orders/${orderNumber}`, orderId: order.id });
      await audit(t, { actor: input.actor, action: 'ORDER_CREATED', entityType: 'ORDER', entityRef: orderNumber, details: { source: input.source, items: lines.length, total: subtotal + shipping } });

      // Low stock warnings
      const low = await t.query(`SELECT p.name, ib.on_hand - ib.reserved AS available FROM inventory_balances ib JOIN products p ON p.id = ib.product_id
                                  WHERE ib.product_id IN (${lines.map(() => '?').join(',')}) AND ib.on_hand - ib.reserved <= p.low_stock_threshold`, lines.map((l) => l.productId));
      for (const l of low) {
        await notify(t, { audience: 'ADMIN', type: 'LOW_STOCK', title: `Low stock: ${l.name}`, body: `Only ${l.available} unit(s) available.`, link: '/admin/#/inventory' });
      }
      return { order: await t.one('SELECT * FROM orders WHERE id = ?', [order.id]), shipment: confirmed, trackingToken: token, idempotent: false };
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY' && /uq_orders_(idem|external)/.test(e.message)) {
      const prev = input.externalReference
        ? await db.one('SELECT * FROM orders WHERE external_source = ? AND external_reference = ?', [input.externalSource, input.externalReference])
        : await db.one('SELECT * FROM orders WHERE customer_user_id = ? AND idempotency_key = ?', [input.customerUserId, input.idempotencyKey]);
      if (prev) return { order: prev, idempotent: true };
    }
    throw e;
  }
}

/** Split: move quantities from a pre-dispatch shipment into a new shipment of the same order. */
async function splitShipment({ shipmentNumber, allocations, actor }) {
  const S = require('../domain/status');
  return db.tx(async (t) => {
    const src = await shipments.lockByNumber(t, shipmentNumber);
    if (![...S.PRE_DISPATCH, 'READY_FOR_DISPATCH'].includes(src.status)) throw conflict('Only shipments that have not been dispatched can be split');
    const order = await t.one('SELECT * FROM orders WHERE id = ?', [src.order_id]);
    const pkg = await t.one('SELECT * FROM shipment_packages WHERE shipment_id = ? ORDER BY id LIMIT 1', [src.id]);
    const current = await t.query(`SELECT pi.*, oi.unit_price_paise, oi.product_id, p.weight_grams FROM package_items pi
      JOIN order_items oi ON oi.id = pi.order_item_id JOIN products p ON p.id = oi.product_id WHERE pi.package_id = ?`, [pkg.id]);
    const byItem = new Map(current.map((c) => [c.order_item_id, c]));
    const moving = [];
    let remainingUnits = current.reduce((s, c) => s + c.quantity, 0);
    for (const a of allocations) {
      const c = byItem.get(Number(a.orderItemId));
      const q = Number(a.quantity);
      if (!c) throw badRequest('Item is not in this shipment');
      if (!Number.isInteger(q) || q < 1 || q > c.quantity) throw badRequest('Invalid split quantity');
      moving.push({ ...c, moveQty: q });
      remainingUnits -= q;
    }
    if (!moving.length) throw badRequest('Choose at least one item to move');
    if (remainingUnits <= 0) throw badRequest('The original shipment must keep at least one item');
    for (const m of moving) {
      if (m.moveQty === m.quantity) await t.query('DELETE FROM package_items WHERE id = ?', [m.id]);
      else await t.query('UPDATE package_items SET quantity = quantity - ? WHERE id = ?', [m.moveQty, m.id]);
    }
    const created = await shipments.createShipment(t, order, moving.map((m) => ({ orderItemId: m.order_item_id, quantity: m.moveQty, unitPricePaise: m.unit_price_paise, weightGrams: m.weight_grams })),
      { initialStatus: src.status, actorId: actor.id, source: 'ADMIN' });
    // Recompute COD + weight on the source shipment
    if (order.payment_method === 'COD') {
      const rest = await t.one(`SELECT COALESCE(SUM(pi.quantity * oi.unit_price_paise),0) AS v FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id WHERE pi.package_id = ?`, [pkg.id]);
      await t.query('UPDATE shipments SET cod_amount_paise = ? WHERE id = ?', [rest.v + order.shipping_paise, src.id]);
    }
    await t.query('UPDATE shipments SET priority = ? WHERE id = ?', [src.priority, created.id]);
    if (require('./dispatch').PRE_PICKUP.includes(src.status)) await require('./dispatch').enqueue(t, created.id, 'NEW');
    await shipments.addEvent(t, src, { to: src.status, type: 'NOTE', source: 'ADMIN', actorId: actor.id,
      description: `Order split into separate packages. Some items now travel in shipment ${created.shipment_number}.` });
    await audit(t, { actor, action: 'SHIPMENT_SPLIT', entityType: 'SHIPMENT', entityRef: src.shipment_number, details: { newShipment: created.shipment_number, allocations } });
    if (order.customer_user_id) {
      await notify(t, { audience: 'CUSTOMER', userId: order.customer_user_id, type: 'SHIPMENT_SPLIT', title: 'Your order will arrive in separate packages',
        body: `Order ${order.order_number} now has an extra shipment ${created.shipment_number}. Each package is tracked separately.`, link: `/order.html?o=${order.order_number}`, orderId: order.id });
    }
    return created;
  });
}

module.exports = { createOrder, splitShipment };
