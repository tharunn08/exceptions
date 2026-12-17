'use strict';
/**
 * Courier adapters normalise partner-specific webhook payloads + status vocabularies
 * into one internal shape. Each partner speaks a different "language"; nothing assumes
 * a shared vocabulary. Unknown carrier statuses are rejected (logged as FAILED) rather than guessed.
 *
 * Normalised event: { externalEventId, trackingNumber, carrierStatus, internalStatus|null, occurredAt, location, remarks, reasonCode }
 *
 * Both adapters below are SIMULATED partners for demonstration. A live adapter would be added the
 * same way once real credentials and a tested connection exist.
 */

const swift = {
  code: 'MOCK_SWIFT',
  live: false,
  // SwiftShip-style descriptive statuses
  statusMap: {
    'Label Created': 'READY_FOR_DISPATCH',
    'Picked Up': 'PICKED_UP',
    Dispatched: 'IN_TRANSIT',
    'In Transit': 'IN_TRANSIT',
    'Out for Delivery': 'OUT_FOR_DELIVERY',
    Delivered: 'DELIVERED',
    'Delivery Exception': 'DELIVERY_ATTEMPTED',
    'Shipment Delayed': 'DELAYED',
    'RTO Initiated': 'RETURNING_TO_ORIGIN',
    'RTO Delivered': 'RETURNED',
  },
  samplePayload(trackingNumber, carrierStatus, eventId) {
    return { event_id: eventId, awb: trackingNumber, status: carrierStatus, timestamp: new Date().toISOString(), location: 'Bengaluru Hub', remarks: 'Simulated event' };
  },
  normalize(body) {
    if (!body || !body.event_id || !body.awb || !body.status) throw new Error('Missing event_id / awb / status');
    return {
      externalEventId: String(body.event_id), trackingNumber: String(body.awb), carrierStatus: String(body.status),
      internalStatus: this.statusMap[body.status] || null, occurredAt: body.timestamp ? new Date(body.timestamp) : new Date(),
      location: body.location || null, remarks: body.remarks || null, reasonCode: body.status === 'Delivery Exception' ? 'COURIER_EXCEPTION' : (body.status === 'Shipment Delayed' ? 'WEATHER_OPERATIONAL' : null),
    };
  },
};

const bharat = {
  code: 'MOCK_BHARAT',
  live: false,
  // Scan-code vocabulary, typical of Indian 3PLs
  statusMap: {
    BKD: 'READY_FOR_DISPATCH', // booked / manifested
    PKD: 'PICKED_UP',
    ITR: 'IN_TRANSIT',
    RAD: 'IN_TRANSIT', // reached at destination hub
    OFD: 'OUT_FOR_DELIVERY',
    DLV: 'DELIVERED',
    UDL: 'DELIVERY_ATTEMPTED', // undelivered
    DLY: 'DELAYED',
    RTO: 'RETURNING_TO_ORIGIN',
    RTD: 'RETURNED',
  },
  samplePayload(trackingNumber, carrierStatus, eventId) {
    return { id: eventId, tracking_no: trackingNumber, scan_code: carrierStatus, scan_time: Math.floor(Date.now() / 1000), scan_location: 'BLR-HUB-02', note: 'Simulated scan' };
  },
  normalize(body) {
    if (!body || !body.id || !body.tracking_no || !body.scan_code) throw new Error('Missing id / tracking_no / scan_code');
    return {
      externalEventId: String(body.id), trackingNumber: String(body.tracking_no), carrierStatus: String(body.scan_code),
      internalStatus: this.statusMap[body.scan_code] || null, occurredAt: body.scan_time ? new Date(Number(body.scan_time) * 1000) : new Date(),
      location: body.scan_location || null, remarks: body.note || null, reasonCode: body.scan_code === 'UDL' ? 'COURIER_EXCEPTION' : (body.scan_code === 'DLY' ? 'WEATHER_OPERATIONAL' : null),
    };
  },
};

const ADAPTERS = { [swift.code]: swift, [bharat.code]: bharat };

module.exports = { ADAPTERS, get: (code) => ADAPTERS[code] || null };
