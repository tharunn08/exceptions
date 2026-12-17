'use strict';
/**
 * Reverse geocoding via OpenStreetMap Nominatim (server-side proxy).
 * Respects the Nominatim usage policy: identifying User-Agent, ≤ 1 request/second, results cached.
 * If the service is unreachable we say so — the customer fills the address manually.
 */
const config = require('../config');

const cache = new Map();
let lastCall = 0;

function key(lat, lng) { return `${lat.toFixed(4)},${lng.toFixed(4)}`; }

async function reverse(lat, lng) {
  if (!config.geocoding.enabled) return { available: false, reason: 'Address lookup is disabled on this server. Please type your address.' };
  const k = key(lat, lng);
  if (cache.has(k)) return cache.get(k);
  const wait = 1100 - (Date.now() - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const url = `${config.geocoding.nominatimUrl}/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}`;
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': `ShipTrack-Demo/1.0 (${config.geocoding.contactEmail || 'demo deployment'})`, 'Accept-Language': 'en-IN,en' },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) return { available: false, reason: `Address lookup service returned ${resp.status}. Please type your address.` };
    const j = await resp.json();
    const a = j.address || {};
    const line = [a.house_number, a.building, a.road, a.neighbourhood || a.quarter, a.suburb].filter(Boolean).join(', ');
    const pin = (a.postcode || '').replace(/\s/g, '');
    const result = {
      available: true,
      address: {
        line: line || (j.display_name || '').split(',').slice(0, 3).join(',').trim(),
        city: a.city || a.town || a.village || a.county || a.state_district || '',
        state: a.state || '',
        // PIN only when it is a well-formed Indian PIN; otherwise left blank for the customer
        pincode: /^[1-9]\d{5}$/.test(pin) ? pin : '',
        displayName: j.display_name || '',
      },
      pincodeReliable: /^[1-9]\d{5}$/.test(pin),
      attribution: '© OpenStreetMap contributors (Nominatim)',
    };
    cache.set(k, result);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return result;
  } catch (e) {
    return { available: false, reason: 'Address lookup is unavailable right now. Please type your address — your pin location is still saved.' };
  }
}

module.exports = { reverse };
