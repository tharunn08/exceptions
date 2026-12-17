'use strict';
/**
 * Shipment lifecycle — single source of truth for statuses, labels and allowed transitions.
 * Every status change in the system goes through canTransition() before it is written.
 */

const MAIN = [
  'ORDER_PLACED', 'ORDER_CONFIRMED', 'PROCESSING', 'PACKED', 'READY_FOR_DISPATCH',
  'DRIVER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED',
];
const EXCEPTIONS = ['DELAYED', 'DELIVERY_ATTEMPTED', 'FAILED_DELIVERY', 'CANCELLED', 'RETURNING_TO_ORIGIN', 'RETURNED', 'HELD_FOR_REVIEW'];
const ALL = [...MAIN, ...EXCEPTIONS];
const TERMINAL = ['DELIVERED', 'CANCELLED', 'RETURNED'];
const PRE_DISPATCH = ['ORDER_PLACED', 'ORDER_CONFIRMED', 'PROCESSING', 'PACKED'];
const CANCELLABLE_DIRECT = [...PRE_DISPATCH, 'READY_FOR_DISPATCH'];
const WITH_AGENT = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED', 'DELIVERY_ATTEMPTED'];
const TRACKABLE = ['DRIVER_ASSIGNED', ...WITH_AGENT];

const LABELS = {
  ORDER_PLACED: 'Order Placed', ORDER_CONFIRMED: 'Order Confirmed', PROCESSING: 'Processing', PACKED: 'Packed',
  READY_FOR_DISPATCH: 'Ready for Dispatch', DRIVER_ASSIGNED: 'Driver Assigned', PICKED_UP: 'Picked Up',
  IN_TRANSIT: 'In Transit', OUT_FOR_DELIVERY: 'Out for Delivery', DELIVERED: 'Delivered', DELAYED: 'Delayed',
  DELIVERY_ATTEMPTED: 'Delivery Attempted', FAILED_DELIVERY: 'Failed Delivery', CANCELLED: 'Cancelled',
  RETURNING_TO_ORIGIN: 'Returning to Origin', RETURNED: 'Returned to Origin', HELD_FOR_REVIEW: 'Held for Review',
};

// Plain-language explanation shown to customers next to the status
const EXPLAIN = {
  ORDER_PLACED: 'We have received your order.',
  ORDER_CONFIRMED: 'Your order is confirmed and stock has been reserved for you.',
  PROCESSING: 'Our fulfilment team is picking your items.',
  PACKED: 'Your items are packed and labelled.',
  READY_FOR_DISPATCH: 'Your package is waiting to be handed to a delivery partner.',
  DRIVER_ASSIGNED: 'A delivery agent has accepted your shipment and is heading to the warehouse.',
  PICKED_UP: 'The delivery agent has collected your package.',
  IN_TRANSIT: 'Your package is on its way.',
  OUT_FOR_DELIVERY: 'Your package is out for delivery today.',
  DELIVERED: 'Your package has been delivered.',
  DELAYED: 'Your shipment is delayed. The reason is shown below.',
  DELIVERY_ATTEMPTED: 'We tried to deliver but could not complete it. Please choose what to do next.',
  FAILED_DELIVERY: 'Delivery could not be completed. Our team will contact you.',
  CANCELLED: 'This shipment was cancelled.',
  RETURNING_TO_ORIGIN: 'The package is being returned to our warehouse.',
  RETURNED: 'The package has been returned to our warehouse.',
  HELD_FOR_REVIEW: 'This shipment is on hold while our team reviews it.',
};

const BASE_TRANSITIONS = {
  ORDER_PLACED: ['ORDER_CONFIRMED', 'CANCELLED', 'HELD_FOR_REVIEW'],
  ORDER_CONFIRMED: ['PROCESSING', 'CANCELLED', 'HELD_FOR_REVIEW', 'DELAYED'],
  PROCESSING: ['PACKED', 'CANCELLED', 'HELD_FOR_REVIEW', 'DELAYED'],
  PACKED: ['READY_FOR_DISPATCH', 'CANCELLED', 'HELD_FOR_REVIEW', 'DELAYED'],
  READY_FOR_DISPATCH: ['DRIVER_ASSIGNED', 'CANCELLED', 'HELD_FOR_REVIEW', 'DELAYED', 'PICKED_UP' /* courier handover */],
  DRIVER_ASSIGNED: ['PICKED_UP', 'READY_FOR_DISPATCH', 'HELD_FOR_REVIEW', 'CANCELLED', 'DELAYED'],
  PICKED_UP: ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED', 'HELD_FOR_REVIEW', 'RETURNING_TO_ORIGIN'],
  IN_TRANSIT: ['OUT_FOR_DELIVERY', 'DELAYED', 'HELD_FOR_REVIEW', 'RETURNING_TO_ORIGIN'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'DELIVERY_ATTEMPTED', 'DELAYED', 'HELD_FOR_REVIEW'],
  DELIVERY_ATTEMPTED: ['OUT_FOR_DELIVERY', 'FAILED_DELIVERY', 'RETURNING_TO_ORIGIN', 'HELD_FOR_REVIEW', 'DELIVERED'],
  FAILED_DELIVERY: ['OUT_FOR_DELIVERY', 'READY_FOR_DISPATCH', 'RETURNING_TO_ORIGIN', 'HELD_FOR_REVIEW'],
  RETURNING_TO_ORIGIN: ['RETURNED'],
  DELAYED: [], // resolved dynamically from pre_exception_status
  HELD_FOR_REVIEW: [], // resolved dynamically from pre_exception_status
  DELIVERED: [], CANCELLED: [], RETURNED: [],
};

const rank = (s) => MAIN.indexOf(s);

/** Allowed targets from a status, considering the status held before an exception. */
function allowedTargets(from, preException) {
  if (from === 'DELAYED' || from === 'HELD_FOR_REVIEW') {
    const base = preException && MAIN.includes(preException) ? preException : 'ORDER_CONFIRMED';
    const r = rank(base);
    const out = new Set([base]);
    if (r >= 0 && r < MAIN.length - 2) out.add(MAIN[r + 1]); // allow continuing to the next step
    if (CANCELLABLE_DIRECT.includes(base) || base === 'DRIVER_ASSIGNED') out.add('CANCELLED');
    if (rank(base) >= rank('PICKED_UP')) out.add('RETURNING_TO_ORIGIN');
    if (from === 'DELAYED') out.add('HELD_FOR_REVIEW');
    if (from === 'HELD_FOR_REVIEW' && base !== 'DELIVERED') out.add('DELAYED');
    if (preException === 'DELIVERY_ATTEMPTED' || preException === 'FAILED_DELIVERY') {
      ['OUT_FOR_DELIVERY', 'RETURNING_TO_ORIGIN', 'READY_FOR_DISPATCH'].forEach((s) => out.add(s));
    }
    out.delete('DELIVERED'); // never jump straight to delivered from an exception without proof of delivery
    out.delete(from);
    return [...out];
  }
  return BASE_TRANSITIONS[from] || [];
}

/**
 * Validate a transition. Carrier/integration events may skip forward along the main lifecycle
 * (couriers rarely report every intermediate scan) but may never move backwards.
 */
function canTransition(from, to, { preException, source } = {}) {
  if (!ALL.includes(to)) return { ok: false, reason: `Unknown status ${to}` };
  if (from === to) return { ok: false, reason: `Shipment is already ${LABELS[to]}` };
  if (TERMINAL.includes(from)) return { ok: false, reason: `Shipment is ${LABELS[from]} — no further changes allowed` };
  if (allowedTargets(from, preException).includes(to)) return { ok: true };
  if ((source === 'CARRIER' || source === 'INTEGRATION') && MAIN.includes(from) && MAIN.includes(to)
      && rank(to) > rank(from) && rank(from) >= rank('READY_FOR_DISPATCH') && to !== 'DRIVER_ASSIGNED') {
    return { ok: true, skipped: true };
  }
  if ((source === 'CARRIER' || source === 'INTEGRATION') && ['DELAYED', 'DELIVERY_ATTEMPTED'].includes(from)
      && MAIN.includes(to) && rank(to) >= rank(preException || 'IN_TRANSIT')) {
    return { ok: true, skipped: true };
  }
  return { ok: false, reason: `Cannot move from ${LABELS[from]} to ${LABELS[to]}` };
}

module.exports = {
  MAIN, EXCEPTIONS, ALL, TERMINAL, PRE_DISPATCH, CANCELLABLE_DIRECT, WITH_AGENT, TRACKABLE,
  LABELS, EXPLAIN, canTransition, allowedTargets, rank,
};
