'use strict';
/**
 * Idempotent seed: safe to run on every deploy/start. Uses natural keys (sku, email, code)
 * with INSERT ... ON DUPLICATE KEY so nothing is duplicated.
 *
 * Demo account passwords come from env (DEMO_ADMIN_PASSWORD, DEMO_SUPPORT_PASSWORD,
 * DEMO_AGENT_PASSWORD, DEMO_CUSTOMER_PASSWORD). When unset, a random password is generated
 * for NEW accounts only and written to storage/demo-credentials.txt (git-ignored).
 * Existing accounts keep their password unless DEMO_RESET_PASSWORDS=true.
 */
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { publicId, randomToken, sha256 } = require('../src/lib/util');

const CATEGORIES = [
  ['audio', 'Audio'], ['wearables', 'Wearables'], ['bags-travel', 'Bags & Travel'],
  ['home-living', 'Home & Living'], ['computer-accessories', 'Computer Accessories'],
  ['mobile-accessories', 'Mobile Accessories'], ['fitness', 'Fitness'],
];

const PRODUCTS = [
  { sku: 'AUD-HP-001', slug: 'wireless-bluetooth-headphones', name: 'Wireless Bluetooth Headphones', cat: 'audio', price: 1499, mrp: 2499, stock: 40, weight: 280, rating: 4.4,
    short: 'Over-ear, 30-hour battery, deep bass and soft memory-foam cushions.',
    desc: 'Bluetooth 5.3 over-ear headphones with 40 mm dynamic drivers, up to 30 hours of playback, 10-minute quick charge for 3 hours of music, built-in microphone for calls and foldable design for travel.' },
  { sku: 'WER-SW-001', slug: 'smart-watch', name: 'Smart Watch', cat: 'wearables', price: 2299, mrp: 3999, stock: 25, weight: 60, rating: 4.3,
    short: '1.8" display, heart-rate and SpO₂ tracking, 7-day battery.',
    desc: 'Lightweight smart watch with a 1.8-inch bright display, 100+ sports modes, heart-rate and SpO₂ monitoring, sleep tracking, call and app notifications, IP68 splash resistance and up to 7 days of battery life.' },
  { sku: 'BAG-BP-001', slug: 'laptop-backpack', name: 'Laptop Backpack', cat: 'bags-travel', price: 899, mrp: 1599, stock: 35, weight: 750, rating: 4.5,
    short: 'Fits 15.6" laptops, water-resistant, 28 L with USB port.',
    desc: 'A 28-litre water-resistant backpack with a padded 15.6-inch laptop sleeve, three compartments, an external USB charging port, breathable back panel and ergonomic shoulder straps.' },
  { sku: 'HOM-WB-001', slug: 'stainless-steel-water-bottle', name: 'Stainless Steel Water Bottle', cat: 'home-living', price: 399, mrp: 699, stock: 60, weight: 350, rating: 4.6,
    short: '1 L double-wall insulated, keeps cold 24 h / hot 12 h.',
    desc: 'Food-grade 304 stainless steel bottle with double-wall vacuum insulation, leak-proof lid, powder-coated grip and a 1-litre capacity. BPA free.' },
  { sku: 'CMP-MS-001', slug: 'wireless-mouse', name: 'Wireless Mouse', cat: 'computer-accessories', price: 599, mrp: 999, stock: 50, weight: 90, rating: 4.3,
    short: 'Silent clicks, 2.4 GHz receiver, adjustable 1600 DPI.',
    desc: 'Ergonomic 2.4 GHz wireless mouse with nano USB receiver, silent clicks, three DPI levels up to 1600, and up to 12 months of battery life on one AA cell.' },
  { sku: 'MOB-CH-001', slug: 'usb-c-fast-charger', name: 'USB-C Fast Charger', cat: 'mobile-accessories', price: 799, mrp: 1299, stock: 45, weight: 120, rating: 4.4,
    short: '33 W PD fast charging with 1 m USB-C cable included.',
    desc: '33 W USB-C Power Delivery wall charger with BIS-certified safety, over-voltage and temperature protection, plus a 1-metre braided USB-C to USB-C cable.' },
  { sku: 'HOM-DL-001', slug: 'desk-lamp', name: 'Desk Lamp', cat: 'home-living', price: 699, mrp: 1199, stock: 30, weight: 650, rating: 4.2,
    short: 'LED, 3 colour modes, touch dimming, flexible arm.',
    desc: 'Eye-care LED desk lamp with three colour temperatures, stepless touch dimming, adjustable arm and head, and a stable weighted base. USB powered.' },
  { sku: 'FIT-RB-001', slug: 'fitness-resistance-bands', name: 'Fitness Resistance Bands', cat: 'fitness', price: 499, mrp: 899, stock: 55, weight: 300, rating: 4.4,
    short: 'Set of 5 latex loop bands, light to extra heavy.',
    desc: 'Five natural-latex loop bands in progressive resistance levels for strength, mobility and physiotherapy routines. Includes a carry pouch and exercise guide.' },
  { sku: 'AUD-SP-001', slug: 'portable-bluetooth-speaker', name: 'Portable Bluetooth Speaker', cat: 'audio', price: 1299, mrp: 2199, stock: 20, weight: 450, rating: 4.5,
    short: '10 W stereo sound, IPX6 waterproof, 12-hour playtime.',
    desc: 'Compact 10 W Bluetooth speaker with passive bass radiator, IPX6 water resistance, 12-hour battery, TWS pairing and hands-free calling.' },
  { sku: 'BAG-TO-001', slug: 'travel-organizer-kit', name: 'Travel Organizer Kit', cat: 'bags-travel', price: 549, mrp: 999, stock: 40, weight: 400, rating: 4.3,
    short: '6-piece packing cubes and pouch set for neat luggage.',
    desc: 'Six-piece organiser set with three packing cubes, a shoe bag, a toiletry pouch and a cable organiser, made from lightweight water-repellent fabric.' },
];

const COURIERS = [
  { code: 'SHIPTRACK_FLEET', name: 'ShipTrack Fleet (in-house agents)', kind: 'IN_HOUSE', mode: 'NONE' },
  { code: 'MOCK_SWIFT', name: 'SwiftShip Express — simulated', kind: 'EXTERNAL', mode: 'MOCK' },
  { code: 'MOCK_BHARAT', name: 'Bharat Logistics — simulated', kind: 'EXTERNAL', mode: 'MOCK' },
];

const USERS = [
  { email: 'admin@shiptrack.demo', name: 'Ananya Rao', role: 'ADMIN', phone: '9876500001', pwEnv: 'DEMO_ADMIN_PASSWORD' },
  { email: 'support@shiptrack.demo', name: 'Vikram Shetty', role: 'SUPPORT', phone: '9876500002', pwEnv: 'DEMO_SUPPORT_PASSWORD' },
  { email: 'ravi.agent@shiptrack.demo', name: 'Ravi Kumar', role: 'AGENT', phone: '9876500011', pwEnv: 'DEMO_AGENT_PASSWORD',
    agent: { code: 'AG-101', vehicle: 'BIKE', number: 'KA01AB1234', zone: 'Bengaluru North' } },
  { email: 'meena.agent@shiptrack.demo', name: 'Meena Iyer', role: 'AGENT', phone: '9876500012', pwEnv: 'DEMO_AGENT_PASSWORD',
    agent: { code: 'AG-102', vehicle: 'SCOOTER', number: 'KA05CD5678', zone: 'Bengaluru South' } },
  { email: 'arjun.agent@shiptrack.demo', name: 'Arjun Das', role: 'AGENT', phone: '9876500013', pwEnv: 'DEMO_AGENT_PASSWORD',
    agent: { code: 'AG-103', vehicle: 'VAN', number: 'KA03EF9012', zone: 'Bengaluru East' } },
  { email: 'priya@shiptrack.demo', name: 'Priya Sharma', role: 'CUSTOMER', phone: '9876543210', pwEnv: 'DEMO_CUSTOMER_PASSWORD',
    customer: { line: '22, 4th Cross, Malleshwaram', city: 'Bengaluru', state: 'Karnataka', pincode: '560003' } },
];

async function seed({ log = console.log } = {}) {
  const generated = {};
  const sharedPw = {};
  const resetPw = String(process.env.DEMO_RESET_PASSWORDS || '').toLowerCase() === 'true';

  for (const [slug, name] of CATEGORIES) {
    await db.query('INSERT INTO categories (slug, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)', [slug, name]);
  }
  const cats = new Map((await db.query('SELECT id, slug FROM categories')).map((c) => [c.slug, c.id]));

  for (const p of PRODUCTS) {
    await db.query(
      `INSERT INTO products (sku, slug, name, category_id, short_description, description, price_paise, mrp_paise, image_path, rating, weight_grams)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE name=VALUES(name), category_id=VALUES(category_id), short_description=VALUES(short_description),
         description=VALUES(description), price_paise=VALUES(price_paise), mrp_paise=VALUES(mrp_paise), image_path=VALUES(image_path),
         weight_grams=VALUES(weight_grams)`,
      [p.sku, p.slug, p.name, cats.get(p.cat), p.short, p.desc, p.price * 100, p.mrp * 100, `/images/products/${p.slug}.svg`, p.rating, p.weight],
    );
    const prod = await db.one('SELECT id FROM products WHERE sku = ?', [p.sku]);
    // Opening stock only once: never overwrite live balances on re-seed
    const res = await db.query('INSERT IGNORE INTO inventory_balances (product_id, on_hand, reserved) VALUES (?, ?, 0)', [prod.id, p.stock]);
    if (res.affectedRows === 1) {
      await db.query("INSERT INTO inventory_movements (product_id, movement_type, qty_on_hand_delta, reference_type, note) VALUES (?, 'SEED', ?, 'SEED', 'Opening stock')", [prod.id, p.stock]);
    }
  }

  for (const c of COURIERS) {
    await db.query(
      'INSERT INTO courier_partners (code, name, kind, integration_mode) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name), kind=VALUES(kind), integration_mode=VALUES(integration_mode)',
      [c.code, c.name, c.kind, c.mode],
    );
  }

  for (const u of USERS) {
    const existing = await db.one('SELECT id FROM users WHERE email = ?', [u.email]);
    let pw = process.env[u.pwEnv];
    if (!existing || resetPw) {
      if (!pw) {
        if (!sharedPw[u.pwEnv]) sharedPw[u.pwEnv] = `Demo-${randomToken(9)}`;
        pw = sharedPw[u.pwEnv];
        generated[u.email] = pw;
      }
      const hash = await bcrypt.hash(pw, 11);
      if (existing) {
        await db.query('UPDATE users SET password_hash=?, failed_logins=0, locked_until=NULL WHERE id=?', [hash, existing.id]);
      } else {
        await db.query('INSERT INTO users (public_id, role, full_name, email, phone, password_hash) VALUES (?,?,?,?,?,?)',
          [publicId(), u.role, u.name, u.email, u.phone, hash]);
      }
    }
    const user = await db.one('SELECT id FROM users WHERE email = ?', [u.email]);
    if (u.agent) {
      await db.query(`INSERT INTO delivery_agents (user_id, agent_code, vehicle_type, vehicle_number, zone, availability)
        VALUES (?,?,?,?,?, 'AVAILABLE') ON DUPLICATE KEY UPDATE vehicle_type=VALUES(vehicle_type), vehicle_number=VALUES(vehicle_number), zone=VALUES(zone)`,
      [user.id, u.agent.code, u.agent.vehicle, u.agent.number, u.agent.zone]);
    }
    if (u.customer) {
      await db.query(`INSERT INTO customers (user_id, default_address_line, default_city, default_state, default_pincode)
        VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE user_id=user_id`, [user.id, u.customer.line, u.customer.city, u.customer.state, u.customer.pincode]);
    }
  }

  // Demo integration client for the order-ingestion API (external business website)
  const ic = await db.one("SELECT id FROM integration_clients WHERE source_code = 'PARTNER_DEMO'");
  if (!ic) {
    const apiKey = process.env.DEMO_INTEGRATION_API_KEY || `stk_${randomToken(24)}`;
    await db.query("INSERT INTO integration_clients (name, source_code, api_key_hash, api_key_prefix) VALUES ('Partner Store (demo)', 'PARTNER_DEMO', ?, ?)",
      [sha256(apiKey), apiKey.slice(0, 8)]);
    if (!process.env.DEMO_INTEGRATION_API_KEY) generated['integration-api-key (PARTNER_DEMO)'] = apiKey;
  }

  await db.query("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('data_mode', 'DEMO')");

  if (Object.keys(generated).length) {
    const dir = path.join(__dirname, '..', 'storage');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'demo-credentials.txt');
    const lines = Object.entries(generated).map(([k, v]) => `${k}  ${v}`).join('\n');
    fs.appendFileSync(file, `# generated ${new Date().toISOString()}\n${lines}\n`, { mode: 0o600 });
    log(`✓ seed: generated credentials for ${Object.keys(generated).length} new account(s) → storage/demo-credentials.txt (not committed)`);
  }
  await require('./seed-supply-chain').seedSupplyChain(db, { log });
  log('✓ seed complete (idempotent)');
}

if (require.main === module) {
  require('./migrate').migrate()
    .then(() => seed())
    .then(() => db.pool.end())
    .catch((e) => { console.error('Seed failed:', e); process.exit(1); });
}
module.exports = { seed, PRODUCTS };
