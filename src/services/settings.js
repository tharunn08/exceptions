'use strict';
/** Typed JSON settings stored in app_settings, with defaults and a short cache. */
const db = require('../db');

const DEFAULTS = {
  dispatch: {
    autoAssignEnabled: true,
    paused: false,
    // Initial, configurable assumptions — not proven optimal values
    weights: { distance: 30, capacity: 25, urgency: 20, performance: 15, cost: 10 },
    acceptanceTimeoutMinutes: 15,
    maxAttempts: 6,
    batchSize: 25,
    workerIntervalSeconds: 3,
    retryBackoffSeconds: 60,
    vehicleCostPerKm: { CYCLE: 2, BIKE: 4, SCOOTER: 5, VAN: 14 }, // ₹/km, assumed operating costs
    vehicleMaxWeightGrams: { CYCLE: 5000, BIKE: 12000, SCOOTER: 18000, VAN: 500000 },
  },
  inventory: {
    reviewPeriodDays: 7, // order-up-to target covers lead time + this period
    serviceLevel: { A: 0.98, B: 0.95, C: 0.9, DEFAULT: 0.95 },
    fallbackSafetyDays: 5, // used when demand/lead-time variance cannot be estimated
    overstockCoverageDays: 90,
    slowMovingDays: 30,
    abcThresholds: { A: 0.8, B: 0.95 },
    xyzThresholds: { X: 0.5, Y: 1.0 },
    monthlyBudgetPaise: 50000000, // ₹5,00,000 purchasing budget (configurable)
    forecastRefreshMinutes: 360,
    historyDays: 180,
  },
};

let cache = null; let cachedAt = 0; let refreshing = null;

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  return out;
}

async function load() {
  const rows = await db.query("SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ('dispatch','inventory')");
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  for (const r of rows) { try { out[r.setting_key] = merge(DEFAULTS[r.setting_key], JSON.parse(r.setting_value)); } catch (_) { /* keep defaults */ } }
  cache = out; cachedAt = Date.now();
  return out;
}

/**
 * Settings are read on hot paths, often while the caller holds a pooled connection inside a transaction.
 * Never block those callers on a second connection: serve the cached copy and refresh it in the background.
 * (Blocking here exhausted the pool under concurrent checkouts until InnoDB's 50 s lock-wait timeout.)
 */
async function all(force) {
  if (force || !cache) return refreshing || (refreshing = load().finally(() => { refreshing = null; }));
  if (Date.now() - cachedAt > 5000 && !refreshing) {
    refreshing = load().catch((e) => console.error('[settings]', e.message)).finally(() => { refreshing = null; });
  }
  return cache;
}

async function get(key) { return (await all())[key]; }

async function update(key, patch) {
  const current = await get(key);
  const next = merge(current, patch);
  await db.query('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [key, JSON.stringify(next)]);
  await load();
  return next;
}

module.exports = { get, update, all, DEFAULTS };
