'use strict';
/**
 * Read models. One builder, three audiences:
 *   OWNER  – signed-in customer who placed the order
 *   OPS    – admin / support
 *   PUBLIC – tracking-token holder (masked); PUBLIC_VERIFIED after phone check
 */
const config = require('../config');
const db = require('../db');
const S = require('../domain/status');
const eta = require('./eta');
const returnsSvc = require('./returns');
const { maskName, maskPhone, maskEmail } = require('../lib/util');

const iso = (d) => (d ? new Date(d).toISOString() : null);

function freshness(sh) {
  if (S.TERMINAL.includes(sh.status)) return null;
  const mins = (Date.now() - new Date(sh.last_event_at)) / 60000;
  if (mins < config.rules.inactivityMinutes) return null;
  const h = Math.round(mins / 6) / 10;
  return {
    stale: true, hoursSinceUpdate: h,
    message: sh.fulfilment_mode === 'COURIER'
      ? `The courier has not sent an update for ${h} hours. We are following up; no progress is shown until the courier confirms it.`
      : `No new tracking update for ${h} hours. Our operations team has been alerted.`,
  };
}

async function shipmentBlock(sh, audience, orderItemsById) {
  const ops = audience === 'OPS';
  const owner = audience === 'OWNER';
  const verified = audience === 'PUBLIC_VERIFIED';
  const showLocation = (ops || owner || verified) && S.TRACKABLE.includes(sh.status) && sh.fulfilment_mode === 'AGENT';
  const pkgs = await db.query('SELECT id, package_number, weight_grams FROM shipment_packages WHERE shipment_id = ? ORDER BY id', [sh.id]);
  const items = await db.query(`SELECT pi.package_id, pi.order_item_id, pi.quantity FROM package_items pi JOIN shipment_packages sp ON sp.id = pi.package_id WHERE sp.shipment_id = ?`, [sh.id]);
  const events = await db.query(`SELECT from_status, to_status, event_type, description, reason_code, source, occurred_at, lat, lng, is_customer_visible
                                   FROM shipment_events WHERE shipment_id = ? ${ops ? '' : 'AND is_customer_visible = 1'} ORDER BY occurred_at DESC, id DESC`, [sh.id]);
  let agent = null;
  if (sh.current_agent_user_id) {
    const a = await db.one('SELECT u.full_name, u.phone, da.agent_code, da.vehicle_type, da.vehicle_number, da.last_lat, da.last_lng, da.last_location_at, da.last_location_source FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.user_id = ?', [sh.current_agent_user_id]);
    if (a) {
      const staleMin = a.last_location_at ? (Date.now() - new Date(a.last_location_at)) / 60000 : null;
      agent = {
        name: ops ? a.full_name : a.full_name.split(' ')[0], code: ops ? a.agent_code : undefined, vehicle: a.vehicle_type,
        phone: ops ? a.phone : undefined,
        location: showLocation && a.last_lat != null ? {
          lat: a.last_lat, lng: a.last_lng, at: iso(a.last_location_at), source: a.last_location_source,
          stale: staleMin == null || staleMin > config.rules.staleLocationMinutes, minutesAgo: staleMin != null ? Math.round(staleMin) : null,
        } : null,
      };
    }
  }
  let courier = null;
  if (sh.courier_partner_id) {
    const c = await db.one('SELECT code, name, integration_mode FROM courier_partners WHERE id = ?', [sh.courier_partner_id]);
    courier = { code: c.code, name: c.name, simulated: c.integration_mode === 'MOCK', trackingNumber: sh.external_tracking_number, carrierStatus: sh.carrier_status, lastCarrierUpdateAt: iso(sh.last_carrier_update_at) };
  }
  const pod = sh.status === 'DELIVERED' ? await db.one('SELECT recipient_name, recipient_relation, delivered_at, lat, lng, location_source, signature_file IS NOT NULL AS has_signature, photo_file IS NOT NULL AS has_photo, cod_collected_paise, delivery_code_verified FROM proof_of_delivery WHERE shipment_id = ?', [sh.id]) : null;
  const attempts = await db.query('SELECT attempt_no, outcome, reason_code, reason_note, ndr_status, customer_response, customer_response_note, admin_action, attempted_at FROM delivery_attempts WHERE shipment_id = ? ORDER BY attempt_no', [sh.id]);
  const ndrOpen = attempts.find((a) => a.outcome === 'FAILED' && a.ndr_status === 'AWAITING_CUSTOMER');
  const block = {
    shipmentNumber: sh.shipment_number, status: sh.status, label: S.LABELS[sh.status], explanation: S.EXPLAIN[sh.status],
    isDelayed: !!sh.is_delayed || sh.status === 'DELAYED', delayReason: sh.delay_reason,
    eta: sh.eta_at ? { at: iso(sh.eta_at), basis: sh.eta_basis, basisLabel: eta.BASIS_LABEL[sh.eta_basis] || '', calculatedAt: iso(sh.eta_calculated_at), estimated: true } : null,
    promisedBy: iso(sh.promised_by), scheduledDate: sh.scheduled_date, deliveredAt: iso(sh.delivered_at), confirmedDelivery: sh.status === 'DELIVERED',
    lastUpdateAt: iso(sh.last_event_at), freshness: freshness(sh), fulfilmentMode: sh.fulfilment_mode, priority: sh.priority, dispatchHold: !!sh.dispatch_hold, direction: sh.direction, courier,
    timelineSteps: S.MAIN.map((s) => ({ status: s, label: S.LABELS[s] })), currentRank: S.rank(sh.status === 'DELAYED' || sh.status === 'HELD_FOR_REVIEW' ? (sh.pre_exception_status || 'ORDER_CONFIRMED') : sh.status),
    packages: pkgs.map((p) => ({
      packageNumber: p.package_number, weightGrams: p.weight_grams,
      items: items.filter((i) => i.package_id === p.id).map((i) => ({ orderItemId: i.order_item_id, name: orderItemsById.get(i.order_item_id).product_name, quantity: i.quantity, image: orderItemsById.get(i.order_item_id).image_path })),
    })),
    events: events.map((e) => ({ from: e.from_status, to: e.to_status, label: S.LABELS[e.to_status] || e.to_status, type: e.event_type, description: e.description, source: e.source, at: iso(e.occurred_at), ...(ops ? { lat: e.lat, lng: e.lng, customerVisible: !!e.is_customer_visible } : {}) })),
    agent, attempts: attempts.map((a) => ({ ...a, attempted_at: iso(a.attempted_at) })), ndrAwaitingCustomer: !!ndrOpen,
    codAmountPaise: sh.cod_amount_paise, codStatus: sh.cod_status,
    proofOfDelivery: pod ? { recipientName: owner || ops ? pod.recipient_name : maskName(pod.recipient_name), relation: pod.recipient_relation, deliveredAt: iso(pod.delivered_at), hasSignature: !!pod.has_signature, hasPhoto: !!pod.has_photo, codeVerified: !!pod.delivery_code_verified, locationSource: pod.location_source, ...(ops ? { lat: pod.lat, lng: pod.lng, codCollectedPaise: pod.cod_collected_paise } : {}) } : null,
    pickup: ops || owner || verified ? { name: sh.pickup_name, lat: sh.pickup_lat, lng: sh.pickup_lng } : null,
    destination: ops || owner || verified
      ? { address: sh.dest_address_line, city: sh.dest_city, state: sh.dest_state, pincode: sh.dest_pincode, lat: sh.dest_lat, lng: sh.dest_lng, source: sh.dest_location_source }
      : { city: sh.dest_city, pincode: sh.dest_pincode },
    deliveryInstructions: ops || owner ? sh.delivery_instructions : null,
  };
  if (owner && !S.TERMINAL.includes(sh.status)) block.deliveryCode = sh.delivery_code;
  if (owner) {
    block.actions = {
      changeAddress: S.PRE_DISPATCH.includes(sh.status) ? 'DIRECT' : (!S.TERMINAL.includes(sh.status) && sh.status !== 'RETURNING_TO_ORIGIN' ? 'REVIEW' : 'NONE'),
      reschedule: !S.TERMINAL.includes(sh.status) && sh.status !== 'RETURNING_TO_ORIGIN',
      cancel: S.CANCELLABLE_DIRECT.includes(sh.status) ? 'DIRECT' : (sh.status === 'DRIVER_ASSIGNED' ? 'REVIEW' : 'NONE'),
      instructions: !S.TERMINAL.includes(sh.status),
      ndrRespond: !!ndrOpen,
      requestReturn: sh.status === 'DELIVERED' && sh.delivered_at && (Date.now() - new Date(sh.delivered_at)) < config.rules.returnWindowDays * 86400000,
    };
  }
  if (ops) {
    block.allowedTransitions = S.allowedTargets(sh.status, sh.pre_exception_status).filter((s) => s !== 'DELIVERED' && s !== 'DRIVER_ASSIGNED');
    block.preExceptionStatus = sh.pre_exception_status;
    block.deliveryCodeSet = !!sh.delivery_code;
    block.assignments = await db.query(`SELECT a.id, a.status, a.reject_reason, a.offered_at, a.responded_at, a.completed_at, u.full_name AS agent, da.agent_code
                                          FROM driver_assignments a JOIN users u ON u.id = a.agent_user_id JOIN delivery_agents da ON da.user_id = a.agent_user_id WHERE a.shipment_id = ? ORDER BY a.id DESC`, [sh.id]);
    block.alerts = await db.query('SELECT id, alert_type, message, severity, status, created_at FROM delay_alerts WHERE shipment_id = ? ORDER BY id DESC', [sh.id]);
    block.locationTrail = await db.query('SELECT lat, lng, source, recorded_at FROM driver_locations WHERE shipment_id = ? ORDER BY recorded_at DESC LIMIT 300', [sh.id]);
    block.courierEvents = await db.query('SELECT carrier_status, normalized_status, location_text, occurred_at FROM courier_tracking_events WHERE shipment_id = ? ORDER BY occurred_at DESC', [sh.id]);
  }
  return block;
}

async function orderDetail(orderId, audience) {
  const o = await db.one('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!o) return null;
  const items = await db.query('SELECT oi.*, p.image_path, p.slug FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? ORDER BY oi.id', [o.id]);
  const byId = new Map(items.map((i) => [i.id, i]));
  const ships = await db.query("SELECT * FROM shipments WHERE order_id = ? AND direction = 'FORWARD' ORDER BY id", [o.id]);
  const isPublic = audience === 'PUBLIC' || audience === 'PUBLIC_VERIFIED';
  const view = {
    orderNumber: o.order_number, status: o.status, createdAt: iso(o.created_at), source: o.source,
    customer: isPublic
      ? { name: maskName(o.customer_name), phone: maskPhone(o.customer_phone) }
      : { name: o.customer_name, phone: audience === 'OPS' || audience === 'OWNER' ? o.customer_phone : maskPhone(o.customer_phone), email: audience === 'OPS' || audience === 'OWNER' ? o.customer_email : maskEmail(o.customer_email) },
    address: isPublic && audience !== 'PUBLIC_VERIFIED'
      ? { city: o.city, state: o.state, pincode: o.pincode }
      : { line: o.address_line, landmark: o.landmark, city: o.city, state: o.state, pincode: o.pincode, lat: o.delivery_lat, lng: o.delivery_lng, locationSource: o.location_source, accuracyM: o.location_accuracy_m, confirmedAt: iso(o.location_confirmed_at) },
    deliveryInstructions: isPublic ? null : o.delivery_instructions,
    payment: isPublic ? { method: o.payment_method } : { method: o.payment_method, status: o.payment_status, subtotalPaise: o.subtotal_paise, shippingPaise: o.shipping_paise, totalPaise: o.total_paise,
      note: o.payment_method === 'PREPAID_DEMO' ? 'Demo prepaid order — no real payment was taken.' : 'Cash on delivery — collected by the agent at handover.' },
    items: items.map((i) => ({ orderItemId: i.id, name: i.product_name, slug: i.slug, image: i.image_path, quantity: i.quantity, unitPricePaise: isPublic ? undefined : i.unit_price_paise, lineTotalPaise: isPublic ? undefined : i.line_total_paise })),
    shipments: [],
    split: ships.length > 1,
  };
  for (const sh of ships) view.shipments.push(await shipmentBlock(sh, audience, byId));
  if (!isPublic) {
    view.requests = (await db.query(`SELECT r.request_number, r.request_type, r.status, r.payload, r.requires_admin_review, r.courier_confirmation, r.resolution_note, r.created_at, r.resolved_at, r.completed_at, s.shipment_number
                                      FROM customer_requests r LEFT JOIN shipments s ON s.id = r.shipment_id WHERE r.order_id = ? ORDER BY r.id DESC`, [o.id]))
      .map((r) => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload, created_at: iso(r.created_at), resolved_at: iso(r.resolved_at), completed_at: iso(r.completed_at) }));
    view.returns = await returnsFor(o.id);
    view.complaints = await db.query('SELECT complaint_number, category, description, status, resolution, created_at, resolved_at FROM complaints WHERE order_id = ? ORDER BY id DESC', [o.id]);
  }
  return view;
}

async function returnsFor(orderId) {
  const rows = await db.query(`SELECT r.*, s.shipment_number, rs.reverse_number, rs.status AS reverse_status, rs.pickup_scheduled_for, u.full_name AS reverse_agent,
                                      rf.amount_paise, rf.method AS refund_method, rf.status AS refund_status, rf.provider_reference, rf.provider_confirmed, rf.note AS refund_note
                                 FROM returns r JOIN shipments s ON s.id = r.shipment_id LEFT JOIN reverse_shipments rs ON rs.return_id = r.id
                                 LEFT JOIN users u ON u.id = rs.agent_user_id LEFT JOIN refund_records rf ON rf.return_id = r.id WHERE r.order_id = ? ORDER BY r.id DESC`, [orderId]);
  const out = [];
  for (const r of rows) {
    const items = await db.query('SELECT ri.quantity, oi.product_name, oi.unit_price_paise FROM return_items ri JOIN order_items oi ON oi.id = ri.order_item_id WHERE ri.return_id = ?', [r.id]);
    const events = await db.query('SELECT from_status, to_status, note, occurred_at FROM return_events WHERE return_id = ? ORDER BY occurred_at, id', [r.id]);
    out.push({
      returnNumber: r.return_number, shipmentNumber: r.shipment_number, status: r.status, label: returnsSvc.LABELS[r.status], reasonCode: r.reason_code, reasonNote: r.reason_note,
      inspection: r.inspection_result, inspectionNote: r.inspection_note, createdAt: iso(r.created_at), nextAllowed: returnsSvc.FLOW[r.status] || [],
      reverseShipment: r.reverse_number ? { number: r.reverse_number, status: r.reverse_status, agent: r.reverse_agent, scheduledFor: r.pickup_scheduled_for } : null,
      refund: r.refund_status ? { amountPaise: r.amount_paise, method: r.refund_method, status: r.refund_status, reference: r.provider_reference, providerConfirmed: !!r.provider_confirmed, note: r.refund_note } : null,
      items, events: events.map((e) => ({ ...e, label: returnsSvc.LABELS[e.to_status], occurred_at: iso(e.occurred_at) })),
    });
  }
  return out;
}

module.exports = { orderDetail, returnsFor };
