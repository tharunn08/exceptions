'use strict';
/**
 * Checkpoint 2 demonstration data — deterministic (seeded PRNG) and clearly labelled DEMO everywhere:
 *   - 180 days of daily demand per product in demand_daily (source = 'DEMO'), with stable, volatile,
 *     seasonal, promotional, intermittent, declining, slow-moving and new-product patterns
 *   - 4 demo suppliers, their product price lists and 180 days of purchase-order history (with delays,
 *     partial and damaged deliveries) so supplier scores have something real to compute from
 *   - demo promotions, extra demo delivery agents with different capacities / service areas
 *   - one-time stock adjustments that set up the demo risk scenarios (recorded as ADJUST movements)
 * Runs once per database (guarded by app_settings.cp2_demo_seeded). Never touches real orders.
 */
const bcrypt = require('bcryptjs');
const config = require('../src/config');
const { publicId, randomToken } = require('../src/lib/util');

const IST = 330;
const istDate = (d = new Date()) => new Date(d.getTime() + IST * 60000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function poisson(lambda, r) {
  if (lambda <= 0) return 0;
  const L = Math.exp(-Math.min(lambda, 30)); let k = 0; let p = 1;
  do { k++; p *= r(); } while (p > L);
  return k - 1;
}

// Demand patterns — i = days ago (179 … 0 = yesterday), dow = 0 Sun … 6 Sat
const PATTERNS = {
  'AUD-HP-001': { kind: 'stable + weekend + growth', mean: (i, dow) => 2.4 * (1 + (179 - i) * 0.003) * (dow === 0 || dow === 6 ? 1.35 : 1) },
  'WER-SW-001': { kind: 'seasonal festival spike', mean: (i, dow) => 1.4 * (i >= 55 && i <= 70 ? 3.2 : 1) * (dow === 6 ? 1.2 : 1), promo: (i) => i >= 55 && i <= 70 },
  'BAG-BP-001': { kind: 'volatile seasonal (back-to-school)', mean: (i) => 1.1 * (i >= 120 && i <= 150 ? 2.6 : 1), noise: 0.6 },
  'HOM-WB-001': { kind: 'stable high volume', mean: (i, dow) => 5.4 * (dow === 1 ? 1.15 : 1), noise: 0.15 },
  'CMP-MS-001': { kind: 'stable', mean: () => 2.0, noise: 0.2 },
  'MOB-CH-001': { kind: 'new product (launched 12 days ago)', mean: (i) => (i < 12 ? 1.2 + (12 - i) * 0.12 : 0) },
  'HOM-DL-001': { kind: 'declining demand', mean: (i) => Math.max(0.15, 0.25 + i * 0.008) },
  'FIT-RB-001': { kind: 'intermittent', intermittent: { p: 0.22, max: 4 } },
  'AUD-SP-001': { kind: 'volatile, promotion-driven, past stock-out', mean: (i, dow) => 2.3 * (i % 30 < 4 ? 2.2 : 1) * (dow === 5 || dow === 6 ? 1.3 : 1), noise: 0.45, promo: (i) => i % 30 < 4, stockout: (i) => i >= 19 && i <= 23 },
  'BAG-TO-001': { kind: 'slow-moving / dead stock', intermittent: { p: 0.07, max: 1, until: 36 } },
};

const SUPPLIERS = [
  { code: 'SUP-APEX', name: 'Apex Electronics Distributors (Demo)', contact: 'Sanjay Mehta', email: 'orders@apex-demo.example', phone: '9845100001', city: 'Bengaluru', onTime: 0.9, delay: [1, 3], partial: 0.1, damage: 0.01 },
  { code: 'SUP-METRO', name: 'Metro Gadget Wholesale (Demo)', contact: 'Lakshmi Narayan', email: 'sales@metrogadget-demo.example', phone: '9845100002', city: 'Chennai', onTime: 0.97, delay: [1, 1], partial: 0.03, damage: 0.005 },
  { code: 'SUP-NORTH', name: 'Northline Imports (Demo)', contact: 'Harpreet Gill', email: 'po@northline-demo.example', phone: '9845100003', city: 'New Delhi', onTime: 0.55, delay: [3, 9], partial: 0.25, damage: 0.04 },
  { code: 'SUP-HOME', name: 'HomeCraft Supplies (Demo)', contact: 'Ritu Desai', email: 'supply@homecraft-demo.example', phone: '9845100004', city: 'Mumbai', onTime: 0.82, delay: [1, 4], partial: 0.12, damage: 0.02 },
];
// sku → [[supplierCode, costFactor, moq, pack, lead, preferred]]
const PRICE_LIST = {
  'AUD-HP-001': [['SUP-APEX', 0.6, 10, 5, 6, 1], ['SUP-METRO', 0.66, 5, 5, 3, 0], ['SUP-NORTH', 0.54, 25, 25, 12, 0]],
  'WER-SW-001': [['SUP-APEX', 0.62, 10, 5, 7, 1], ['SUP-NORTH', 0.55, 20, 10, 14, 0]],
  'BAG-BP-001': [['SUP-HOME', 0.55, 12, 6, 6, 1], ['SUP-NORTH', 0.5, 30, 10, 12, 0]],
  'HOM-WB-001': [['SUP-HOME', 0.5, 24, 12, 5, 1], ['SUP-METRO', 0.58, 12, 12, 3, 0]],
  'CMP-MS-001': [['SUP-APEX', 0.58, 10, 10, 5, 1], ['SUP-METRO', 0.63, 5, 5, 2, 0]],
  'MOB-CH-001': [['SUP-METRO', 0.6, 10, 10, 3, 1], ['SUP-APEX', 0.57, 20, 10, 6, 0]],
  'HOM-DL-001': [['SUP-HOME', 0.55, 10, 5, 6, 1]],
  'FIT-RB-001': [['SUP-HOME', 0.45, 20, 10, 7, 1], ['SUP-NORTH', 0.4, 50, 25, 13, 0]],
  'AUD-SP-001': [['SUP-APEX', 0.6, 10, 5, 6, 1], ['SUP-METRO', 0.67, 5, 5, 2, 0]],
  'BAG-TO-001': [['SUP-HOME', 0.5, 20, 10, 8, 1]],
};
// Demo scenario: target on-hand stock (only applied once, via logged ADJUST movements)
const DEMO_STOCK = { 'AUD-HP-001': 36, 'WER-SW-001': 20, 'BAG-BP-001': 42, 'HOM-WB-001': 72, 'CMP-MS-001': 28, 'MOB-CH-001': 30, 'HOM-DL-001': 165, 'FIT-RB-001': 45, 'AUD-SP-001': 9, 'BAG-TO-001': 60 };

const DEMO_AGENTS = [
  { code: 'AG-104', name: 'Suresh Gowda', email: 'suresh.agent@shiptrack.demo', phone: '9876500014', vehicle: 'VAN', number: 'KA01MN4401', zone: 'Bengaluru Central', cap: 12, areas: ['5600'] },
  { code: 'AG-105', name: 'Farah Khan', email: 'farah.agent@shiptrack.demo', phone: '9876500015', vehicle: 'BIKE', number: 'KA02PQ5502', zone: 'Bengaluru East', cap: 8, areas: ['5600', '5601'] },
  { code: 'AG-106', name: 'Joseph Mathew', email: 'joseph.agent@shiptrack.demo', phone: '9876500016', vehicle: 'SCOOTER', number: 'KA03RS6603', zone: 'Bengaluru South', cap: 6, areas: ['560'] },
  { code: 'AG-107', name: 'Kavitha Reddy', email: 'kavitha.agent@shiptrack.demo', phone: '9876500017', vehicle: 'BIKE', number: 'KA04TU7704', zone: 'Bengaluru Rural', cap: 5, areas: ['562', '563'] },
  { code: 'AG-108', name: 'Imran Pasha', email: 'imran.agent@shiptrack.demo', phone: '9876500018', vehicle: 'CYCLE', number: null, zone: 'Malleshwaram', cap: 10, areas: ['560003', '560020', '560055'] },
];

async function seedSupplyChain(db, { log = console.log } = {}) {
  await db.query("INSERT IGNORE INTO warehouses (code, name, address, lat, lng, is_primary) VALUES ('BLR-MAIN', ?, ?, ?, ?, 1)",
    [config.warehouse.name, config.warehouse.address, config.warehouse.lat, config.warehouse.lng]);
  const done = await db.one("SELECT setting_value FROM app_settings WHERE setting_key = 'cp2_demo_seeded'");
  if (done) return;
  const today = istDate();
  const products = await db.query('SELECT id, sku, price_paise, unit_cost_paise FROM products');
  const bySku = new Map(products.map((p) => [p.sku, p]));
  let ean = 8901234500010;
  for (const p of products) {
    const cost = Math.round(p.price_paise * (PRICE_LIST[p.sku] ? PRICE_LIST[p.sku].find((x) => x[5])[1] : 0.6));
    await db.query('UPDATE products SET unit_cost_paise = COALESCE(unit_cost_paise, ?), barcode = COALESCE(barcode, ?) WHERE id = ?', [cost, String(ean), p.id]);
    ean += 7;
  }
  await db.query("UPDATE products SET launched_on = ? WHERE sku = 'MOB-CH-001' AND launched_on IS NULL", [addDays(today, -12)]);

  // Suppliers + price lists
  for (const s of SUPPLIERS) {
    await db.query(`INSERT INTO suppliers (code, name, contact_name, email, phone, city, is_demo) VALUES (?,?,?,?,?,?,1)
                    ON DUPLICATE KEY UPDATE name = VALUES(name)`, [s.code, s.name, s.contact, s.email, s.phone, s.city]);
  }
  const supMap = new Map((await db.query('SELECT id, code FROM suppliers')).map((s) => [s.code, s.id]));
  for (const [sku, list] of Object.entries(PRICE_LIST)) {
    const p = bySku.get(sku); if (!p) continue;
    for (const [code, f, moq, pack, lead, pref] of list) {
      await db.query(`INSERT IGNORE INTO supplier_products (supplier_id, product_id, unit_cost_paise, moq, pack_size, lead_time_days, is_preferred) VALUES (?,?,?,?,?,?,?)`,
        [supMap.get(code), p.id, Math.round(p.price_paise * f), moq, pack, lead, pref]);
    }
  }

  // Demand history (DEMO)
  for (const [sku, pat] of Object.entries(PATTERNS)) {
    const p = bySku.get(sku); if (!p) continue;
    const r = rng(sku.split('').reduce((a, c) => a * 31 + c.charCodeAt(0), 7));
    const rows = [];
    for (let i = 179; i >= 0; i--) {
      const day = addDays(today, -(i + 1));
      const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
      let units;
      if (pat.intermittent) units = (pat.intermittent.until && i < pat.intermittent.until) ? 0 : (r() < pat.intermittent.p ? 1 + Math.floor(r() * pat.intermittent.max) : 0);
      else {
        const m = pat.mean(i, dow) * (1 + (pat.noise || 0.3) * (r() + r() + r() - 1.5));
        units = poisson(Math.max(0, m), r);
      }
      const stockout = pat.stockout && pat.stockout(i) ? 1 : 0;
      if (stockout) units = 0;
      rows.push([p.id, day, units, units ? Math.max(1, Math.round(units * 0.9)) : 0, stockout, pat.promo && pat.promo(i) ? 1 : 0, p.price_paise]);
    }
    for (let k = 0; k < rows.length; k += 60) {
      const chunk = rows.slice(k, k + 60);
      await db.query(`INSERT IGNORE INTO demand_daily (product_id, day, source, units, orders, stockout, promo, price_paise) VALUES ${chunk.map(() => "(?,?, 'DEMO', ?,?,?,?,?)").join(',')}`, chunk.flat());
    }
  }

  // Purchase-order history (DEMO) for supplier reliability metrics — historical, does not move current stock
  let poSeq = 1;
  for (const s of SUPPLIERS) {
    const r = rng(s.code.length * 7919 + s.code.charCodeAt(4));
    const skus = Object.entries(PRICE_LIST).filter(([, l]) => l.some((x) => x[0] === s.code)).map(([sku]) => sku);
    for (let k = 0; k < 9; k++) {
      const sku = skus[k % skus.length]; const p = bySku.get(sku); if (!p) continue;
      const [, f, moq, , lead] = PRICE_LIST[sku].find((x) => x[0] === s.code);
      const orderedDay = addDays(today, -(170 - k * 17 - Math.floor(r() * 5)));
      const expected = addDays(orderedDay, lead);
      const onTime = r() < s.onTime;
      const actual = onTime ? addDays(expected, -Math.floor(r() * 2)) : addDays(expected, s.delay[0] + Math.floor(r() * (s.delay[1] - s.delay[0] + 1)));
      const qty = moq * (2 + Math.floor(r() * 3));
      const cancelled = k === 8 && s.code === 'SUP-NORTH';
      const partial = !cancelled && r() < s.partial;
      const damaged = !cancelled ? Math.round(qty * s.damage * (r() * 2)) : 0;
      const received = cancelled ? 0 : (partial ? Math.round(qty * (0.6 + r() * 0.3)) : qty - damaged);
      const cost = Math.round(p.price_paise * f);
      const poNumber = `PO-DEMO-${String(poSeq++).padStart(4, '0')}`;
      const pr = await db.query(`INSERT IGNORE INTO purchase_orders (po_number, supplier_id, status, source, ordered_at, expected_delivery_date, actual_delivery_date, total_paise, is_demo, notes, approved_at, cancel_reason)
                                VALUES (?,?,?, 'DEMO_HISTORY', ?, ?, ?, ?, 1, 'Demonstration history', ?, ?)`,
      [poNumber, supMap.get(s.code), cancelled ? 'CANCELLED' : 'CLOSED', `${orderedDay} 10:00:00`, expected, cancelled ? null : actual, qty * cost, `${orderedDay} 09:00:00`, cancelled ? 'Supplier could not fulfil (demo)' : null]);
      if (!pr.insertId) continue;
      await db.query('INSERT INTO purchase_order_items (po_id, product_id, qty_ordered, qty_received, qty_damaged, unit_cost_paise) VALUES (?,?,?,?,?,?)', [pr.insertId, p.id, qty, received, cancelled ? 0 : damaged, cost]);
      await db.query("INSERT INTO purchase_order_events (po_id, from_status, to_status, note, created_at) VALUES (?, NULL, ?, 'Demonstration history record', ?)", [pr.insertId, cancelled ? 'CANCELLED' : 'CLOSED', `${orderedDay} 10:00:00`]);
    }
  }

  // Demo promotions (admin-configurable; these two are labelled demo)
  const cat = await db.one("SELECT id FROM categories WHERE slug = 'audio'");
  await db.query("INSERT INTO promotion_events (name, kind, category_id, starts_on, ends_on, uplift_pct, is_demo) VALUES ('Year-end audio sale (demo)', 'PROMOTION', ?, ?, ?, 35, 1)", [cat ? cat.id : null, addDays(today, 6), addDays(today, 13)]);
  const watch = bySku.get('WER-SW-001');
  if (watch) await db.query("INSERT INTO promotion_events (name, kind, product_id, starts_on, ends_on, uplift_pct, is_demo) VALUES ('Sankranti festival demand (demo)', 'FESTIVAL', ?, ?, ?, 60, 1)", [watch.id, addDays(today, 20), addDays(today, 27)]);

  // Demo scenario stock levels — logged as ledger adjustments, never below reserved
  for (const [sku, target] of Object.entries(DEMO_STOCK)) {
    const p = bySku.get(sku); if (!p) continue;
    const b = await db.one('SELECT on_hand, reserved FROM inventory_balances WHERE product_id = ?', [p.id]);
    const goal = Math.max(target, b.reserved);
    const delta = goal - b.on_hand;
    if (!delta) continue;
    await db.query('UPDATE inventory_balances SET on_hand = ? WHERE product_id = ?', [goal, p.id]);
    await db.query(`INSERT INTO inventory_movements (product_id, movement_type, qty_on_hand_delta, qty_reserved_delta, on_hand_before, on_hand_after, reserved_before, reserved_after, reference_type, reference_id, note, actor_type)
                    VALUES (?, 'ADJUST', ?, 0, ?, ?, ?, ?, 'DEMO', 'CP2-SCENARIO', 'Demo scenario stock level (Checkpoint 2 demonstration)', 'SYSTEM')`, [p.id, delta, b.on_hand, goal, b.reserved, b.reserved]);
  }

  // Service areas for existing agents + extra demo agents
  const agentPw = process.env.DEMO_AGENT_PASSWORD || `Demo-${randomToken(9)}`;
  const hash = await bcrypt.hash(agentPw, 11);
  for (const a of DEMO_AGENTS) {
    let u = await db.one('SELECT id FROM users WHERE email = ?', [a.email]);
    if (!u) {
      const r = await db.query("INSERT INTO users (public_id, role, full_name, email, phone, password_hash) VALUES (?, 'AGENT', ?,?,?,?)", [publicId(), a.name, a.email, a.phone, hash]);
      u = { id: r.insertId };
    }
    await db.query(`INSERT INTO delivery_agents (user_id, agent_code, vehicle_type, vehicle_number, zone, availability, max_active_shipments, is_demo) VALUES (?,?,?,?,?, 'AVAILABLE', ?, 1)
                    ON DUPLICATE KEY UPDATE max_active_shipments = VALUES(max_active_shipments)`, [u.id, a.code, a.vehicle, a.number, a.zone, a.cap]);
    for (const pre of a.areas) await db.query('INSERT IGNORE INTO agent_service_areas (agent_user_id, pincode_prefix) VALUES (?,?)', [u.id, pre]);
  }
  for (const [code, areas] of [['AG-101', ['560']], ['AG-102', ['560']], ['AG-103', ['560', '562']]]) {
    const a = await db.one('SELECT user_id FROM delivery_agents WHERE agent_code = ?', [code]);
    if (a) for (const pre of areas) await db.query('INSERT IGNORE INTO agent_service_areas (agent_user_id, pincode_prefix) VALUES (?,?)', [a.user_id, pre]);
  }
  await db.query("INSERT INTO app_settings (setting_key, setting_value) VALUES ('cp2_demo_seeded', ?)", [new Date().toISOString()]);
  log('✓ Checkpoint 2 demo data seeded (demand history, suppliers, PO history, promotions, demo agents)');
}

module.exports = { seedSupplyChain, PATTERNS, DEMO_AGENTS };
