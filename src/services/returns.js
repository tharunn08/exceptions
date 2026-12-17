'use strict';
/**
 * Returns & reverse logistics. Payment, refund and shipment statuses are kept separate.
 * Refunds are an admin-controlled workflow: the system never claims money moved unless a
 * payment provider confirms (provider_confirmed stays 0 in this demo build).
 */
const config = require('../config');
const db = require('../db');
const inventory = require('./inventory');
const { notify, audit } = require('./notify');
const { nextNumber, badRequest, conflict, forbidden, notFound } = require('../lib/util');

const FLOW = {
  RETURN_REQUESTED: ['RETURN_APPROVED', 'RETURN_REJECTED'],
  RETURN_APPROVED: ['REVERSE_PICKUP_ASSIGNED'],
  REVERSE_PICKUP_ASSIGNED: ['PICKED_UP'],
  PICKED_UP: ['IN_TRANSIT'],
  IN_TRANSIT: ['RECEIVED_AT_WAREHOUSE'],
  RECEIVED_AT_WAREHOUSE: ['INSPECTION'],
  INSPECTION: ['REFUND_APPROVED', 'REFUND_REJECTED'],
  REFUND_APPROVED: ['REFUND_PROCESSED'],
};
const LABELS = {
  RETURN_REQUESTED: 'Return Requested', RETURN_APPROVED: 'Return Approved', RETURN_REJECTED: 'Return Rejected',
  REVERSE_PICKUP_ASSIGNED: 'Reverse Pickup Assigned', PICKED_UP: 'Picked Up', IN_TRANSIT: 'In Transit',
  RECEIVED_AT_WAREHOUSE: 'Received at Warehouse', INSPECTION: 'Inspection', REFUND_APPROVED: 'Refund Approved',
  REFUND_REJECTED: 'Refund Rejected', REFUND_PROCESSED: 'Refund Processed (recorded by admin)',
};
const REVERSE_STATUS = { REVERSE_PICKUP_ASSIGNED: 'ASSIGNED', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', RECEIVED_AT_WAREHOUSE: 'RECEIVED_AT_WAREHOUSE' };

async function request({ orderNumber, customer, shipmentNumber, items, reasonCode, note }) {
  return db.tx(async (t) => {
    const order = await t.one('SELECT * FROM orders WHERE order_number = ?', [orderNumber]);
    if (!order) throw notFound('Order not found');
    if (order.customer_user_id !== customer.id) throw forbidden();
    const sh = await t.one("SELECT * FROM shipments WHERE shipment_number = ? AND order_id = ? AND direction = 'FORWARD' FOR UPDATE", [shipmentNumber, order.id]);
    if (!sh) throw notFound('Shipment not found');
    if (sh.status !== 'DELIVERED') throw conflict('Returns can be requested only for delivered shipments');
    if (Date.now() - new Date(sh.delivered_at).getTime() > config.rules.returnWindowDays * 86400000) throw conflict(`The ${config.rules.returnWindowDays}-day return window has closed`);
    const open = await t.one("SELECT return_number FROM returns WHERE shipment_id = ? AND status NOT IN ('RETURN_REJECTED','REFUND_REJECTED','REFUND_PROCESSED')", [sh.id]);
    if (open) throw conflict(`Return ${open.return_number} is already in progress for this shipment`);
    const shippedItems = await t.query(`SELECT pi.order_item_id, pi.quantity, oi.product_name FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.id
                                          JOIN order_items oi ON oi.id = pi.order_item_id WHERE sp.shipment_id = ?`, [sh.id]);
    const already = await t.query(`SELECT ri.order_item_id, SUM(ri.quantity) AS q FROM return_items ri JOIN returns r ON r.id = ri.return_id
                                     WHERE r.shipment_id = ? AND r.status <> 'RETURN_REJECTED' GROUP BY ri.order_item_id`, [sh.id]);
    const returned = new Map(already.map((a) => [a.order_item_id, Number(a.q)]));
    if (!Array.isArray(items) || !items.length) throw badRequest('Select at least one item to return');
    const clean = [];
    for (const it of items) {
      const s = shippedItems.find((x) => x.order_item_id === Number(it.orderItemId));
      const q = Number(it.quantity);
      if (!s) throw badRequest('Item was not in this shipment');
      const max = s.quantity - (returned.get(s.order_item_id) || 0);
      if (!Number.isInteger(q) || q < 1 || q > max) throw badRequest(`You can return at most ${max} of ${s.product_name}`);
      clean.push({ orderItemId: s.order_item_id, quantity: q });
    }
    const number = await nextNumber(t, 'RET');
    const r = await t.query('INSERT INTO returns (return_number, order_id, shipment_id, requested_by, reason_code, reason_note) VALUES (?,?,?,?,?,?)',
      [number, order.id, sh.id, customer.id, reasonCode, note || null]);
    for (const c of clean) await t.query('INSERT INTO return_items (return_id, order_item_id, quantity) VALUES (?,?,?)', [r.insertId, c.orderItemId, c.quantity]);
    await t.query("INSERT INTO return_events (return_id, from_status, to_status, note, actor_user_id) VALUES (?, NULL, 'RETURN_REQUESTED', ?, ?)", [r.insertId, note || null, customer.id]);
    await notify(t, { audience: 'ADMIN', type: 'RETURN_REQUESTED', title: `Return requested · ${number}`, body: `Order ${order.order_number}, shipment ${sh.shipment_number}. Reason: ${reasonCode.replace(/_/g, ' ').toLowerCase()}.`, link: '/admin/#/returns' });
    await audit(t, { actor: customer, action: 'RETURN_REQUESTED', entityType: 'RETURN', entityRef: number, details: { items: clean, reasonCode } });
    return { returnNumber: number };
  });
}

/**
 * Admin action. action = next status, with extras:
 *  REVERSE_PICKUP_ASSIGNED → agentUserId, pickupDate
 *  INSPECTION result → inspectionResult PASSED|FAILED (set when moving to REFUND_*), restock on PASSED
 *  REFUND_PROCESSED → confirmProcessedOutside: true + reference
 */
async function advance({ returnNumber, actor, to, note, agentUserId, pickupDate, inspectionResult, reference, confirmProcessedOutside }) {
  return db.tx(async (t) => {
    const r = await t.one('SELECT * FROM returns WHERE return_number = ? FOR UPDATE', [returnNumber]);
    if (!r) throw notFound('Return not found');
    if (!(FLOW[r.status] || []).includes(to)) throw conflict(`Cannot move return from ${LABELS[r.status]} to ${LABELS[to] || to}`);
    const order = await t.one('SELECT * FROM orders WHERE id = ?', [r.order_id]);

    if (to === 'REVERSE_PICKUP_ASSIGNED') {
      const ag = await t.one("SELECT da.user_id FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.user_id = ? AND u.is_active = 1", [agentUserId || 0]);
      if (!ag) throw badRequest('Choose a delivery agent for the reverse pickup');
      const rn = await nextNumber(t, 'RSH');
      await t.query('INSERT INTO reverse_shipments (reverse_number, return_id, agent_user_id, status, pickup_scheduled_for) VALUES (?,?,?,?,?)', [rn, r.id, ag.user_id, 'ASSIGNED', pickupDate || null]);
      await notify(t, { audience: 'AGENT', userId: ag.user_id, type: 'REVERSE_PICKUP', title: `Reverse pickup ${rn}`, body: `Collect return ${returnNumber} from ${order.city} ${order.pincode}${pickupDate ? ` on ${pickupDate}` : ''}.`, link: '/agent/' });
    } else if (REVERSE_STATUS[to]) {
      await t.query(`UPDATE reverse_shipments SET status = ?, picked_up_at = IF(? = 'PICKED_UP', UTC_TIMESTAMP(), picked_up_at),
                       received_at = IF(? = 'RECEIVED_AT_WAREHOUSE', UTC_TIMESTAMP(), received_at) WHERE return_id = ?`, [REVERSE_STATUS[to], to, to, r.id]);
    }
    if (to === 'REFUND_APPROVED' || to === 'REFUND_REJECTED') {
      const result = to === 'REFUND_APPROVED' ? 'PASSED' : (inspectionResult || 'FAILED');
      await t.query('UPDATE returns SET inspection_result = ?, inspection_note = ? WHERE id = ?', [result, note || null, r.id]);
      if (result === 'PASSED') {
        const lines = await t.query('SELECT oi.product_id, ri.quantity FROM return_items ri JOIN order_items oi ON oi.id = ri.order_item_id WHERE ri.return_id = ?', [r.id]);
        await inventory.restockLines(t, lines, { type: 'RETURN', id: returnNumber }, actor.id, 'Return passed inspection');
      }
      if (to === 'REFUND_APPROVED') {
        const amt = await t.one('SELECT COALESCE(SUM(ri.quantity * oi.unit_price_paise),0) AS v FROM return_items ri JOIN order_items oi ON oi.id = ri.order_item_id WHERE ri.return_id = ?', [r.id]);
        await t.query('INSERT INTO refund_records (return_id, amount_paise, method, status, actioned_by, note) VALUES (?,?,?,?,?,?)',
          [r.id, amt.v, order.payment_method === 'COD' ? 'BANK_TRANSFER_OFFLINE' : 'ORIGINAL_DEMO_PAYMENT', 'APPROVED', actor.id, 'Approved after inspection']);
      }
    }
    if (to === 'REFUND_PROCESSED') {
      if (!confirmProcessedOutside || !reference) throw badRequest('Record the payout reference and confirm the refund was processed outside this system');
      await t.query("UPDATE refund_records SET status = 'MARKED_PROCESSED', provider_reference = ?, actioned_by = ?, note = 'Marked processed by admin; no payment provider is connected, so the payout is not verified by the system' WHERE return_id = ?",
        [reference.slice(0, 80), actor.id, r.id]);
    }
    await t.query('UPDATE returns SET status = ?, admin_note = COALESCE(?, admin_note) WHERE id = ?', [to, note || null, r.id]);
    await t.query('INSERT INTO return_events (return_id, from_status, to_status, note, actor_user_id) VALUES (?,?,?,?,?)', [r.id, r.status, to, note || null, actor.id]);
    if (order.customer_user_id) {
      await notify(t, { audience: 'CUSTOMER', userId: order.customer_user_id, type: 'RETURN_UPDATE', title: `Return ${returnNumber}: ${LABELS[to]}`,
        body: to === 'REFUND_PROCESSED' ? 'Our team has recorded your refund as processed. Bank timelines may apply.' : `Your return is now: ${LABELS[to]}.`,
        link: `/order.html?o=${order.order_number}`, orderId: order.id, external: true, contact: { phone: order.customer_phone, email: order.customer_email } });
    }
    await audit(t, { actor, action: `RETURN_${to}`, entityType: 'RETURN', entityRef: returnNumber, details: { note, agentUserId, reference } });
    return { status: to };
  });
}

module.exports = { request, advance, FLOW, LABELS };
