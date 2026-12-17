'use strict';
/**
 * ETA estimation. Honest by design:
 *  - No traffic data is used. Live ETAs are straight-line distance × road factor ÷ average urban speed.
 *  - Every ETA carries a basis label and calculation time so the UI can say how it was derived.
 */
const config = require('../config');
const { haversineKm, toMysql } = require('../lib/util');
const S = require('../domain/status');

const ROAD_FACTOR = 1.35;
const IST_OFFSET_MIN = 330;

function endOfBusinessDayIST(date) {
  // 20:00 IST on the given calendar date (expressed in UTC)
  const d = new Date(date);
  const ist = new Date(d.getTime() + IST_OFFSET_MIN * 60000);
  const y = ist.getUTCFullYear(); const m = ist.getUTCMonth(); const day = ist.getUTCDate();
  return new Date(Date.UTC(y, m, day, 20, 0, 0) - IST_OFFSET_MIN * 60000);
}

/** Promised delivery date at creation: same-city (≤ 40 km) next day, else standard SLA days. */
function promisedBy(createdAt, destLat, destLng, pincode) {
  let days = config.rules.standardDeliveryDays;
  if (destLat != null && destLng != null) {
    const km = haversineKm(config.warehouse.lat, config.warehouse.lng, destLat, destLng);
    if (km <= 40) days = 1; else if (km <= 350) days = 2;
  } else if (/^56/.test(pincode || '')) {
    days = 2;
  }
  return endOfBusinessDayIST(new Date(new Date(createdAt).getTime() + days * 86400000));
}

function travelMinutes(km) {
  return (km * ROAD_FACTOR / config.rules.avgUrbanSpeedKmph) * 60;
}

/**
 * Compute { eta_at, eta_basis } for a shipment row. agent = { last_lat, last_lng, last_location_at } or null.
 */
function compute(sh, agent, now = new Date()) {
  if (S.TERMINAL.includes(sh.status) || sh.status === 'RETURNING_TO_ORIGIN') return { eta_at: null, eta_basis: null };
  const hasDest = sh.dest_lat != null && sh.dest_lng != null;
  const agentFresh = agent && agent.last_lat != null && agent.last_location_at
    && (now - new Date(agent.last_location_at)) < 30 * 60000;

  if (sh.scheduled_date && !['OUT_FOR_DELIVERY'].includes(sh.status)) {
    return { eta_at: endOfBusinessDayIST(new Date(`${sh.scheduled_date}T06:00:00Z`)), eta_basis: 'CUSTOMER_SCHEDULED_DATE' };
  }
  if (hasDest && agentFresh && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELAYED'].includes(sh.status)) {
    const km = haversineKm(agent.last_lat, agent.last_lng, sh.dest_lat, sh.dest_lng);
    const mins = travelMinutes(km) + config.rules.stopBufferMinutes;
    return { eta_at: new Date(now.getTime() + mins * 60000), eta_basis: 'LIVE_GPS_DISTANCE' };
  }
  if (hasDest && agentFresh && sh.status === 'DRIVER_ASSIGNED') {
    const km = haversineKm(agent.last_lat, agent.last_lng, sh.pickup_lat, sh.pickup_lng)
      + haversineKm(sh.pickup_lat, sh.pickup_lng, sh.dest_lat, sh.dest_lng);
    const mins = travelMinutes(km) + 20 + config.rules.stopBufferMinutes; // 20 min warehouse handover
    return { eta_at: new Date(now.getTime() + mins * 60000), eta_basis: 'ASSIGNED_ROUTE_ESTIMATE' };
  }
  if (hasDest && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(sh.status)) {
    const km = haversineKm(sh.pickup_lat, sh.pickup_lng, sh.dest_lat, sh.dest_lng);
    const mins = travelMinutes(km) + config.rules.stopBufferMinutes;
    const base = new Date(Math.max(now.getTime(), new Date(sh.last_event_at || now).getTime()));
    return { eta_at: new Date(base.getTime() + mins * 60000), eta_basis: 'ROUTE_DISTANCE_NO_GPS' };
  }
  // Before dispatch (or no coordinates): the promised SLA date, pushed forward if already breached
  let eta = new Date(sh.promised_by);
  let basis = 'STANDARD_SLA';
  if (eta < now) { eta = endOfBusinessDayIST(new Date(now.getTime() + 86400000)); basis = 'REVISED_AFTER_DELAY'; }
  return { eta_at: eta, eta_basis: basis };
}

const BASIS_LABEL = {
  LIVE_GPS_DISTANCE: 'Estimated from the agent’s live GPS position and distance to you (no live traffic data).',
  ASSIGNED_ROUTE_ESTIMATE: 'Estimated from agent → warehouse → your address distance (no live traffic data).',
  ROUTE_DISTANCE_NO_GPS: 'Estimated from route distance; no recent GPS from the agent.',
  STANDARD_SLA: 'Standard delivery promise for your area.',
  REVISED_AFTER_DELAY: 'Revised because the original delivery date was missed.',
  CUSTOMER_SCHEDULED_DATE: 'Your requested delivery date.',
};

async function refresh(t, shipmentId, { force = false } = {}) {
  const sh = await t.one('SELECT * FROM shipments WHERE id = ?', [shipmentId]);
  if (!sh) return null;
  if (!force && sh.eta_calculated_at && (Date.now() - new Date(sh.eta_calculated_at)) < 30000) return sh;
  const agent = sh.current_agent_user_id
    ? await t.one('SELECT last_lat, last_lng, last_location_at FROM delivery_agents WHERE user_id = ?', [sh.current_agent_user_id]) : null;
  const { eta_at, eta_basis } = compute(sh, agent);
  await t.query('UPDATE shipments SET eta_at = ?, eta_basis = ?, eta_calculated_at = UTC_TIMESTAMP() WHERE id = ?',
    [eta_at ? toMysql(eta_at) : null, eta_basis, sh.id]);
  return { ...sh, eta_at, eta_basis };
}

module.exports = { promisedBy, compute, refresh, BASIS_LABEL, endOfBusinessDayIST };
