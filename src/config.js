'use strict';
require('dotenv').config({ quiet: true });

function int(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Env ${name} must be an integer`);
  return n;
}
function num(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}
function bool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const env = process.env.NODE_ENV || 'development';

const config = {
  env,
  isProd: env === 'production',
  isTest: env === 'test',
  port: int('PORT', 3000),
  trustProxy: int('TRUST_PROXY', env === 'production' ? 1 : 0),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: int('DB_PORT', 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'shiptrack',
    connectionLimit: int('DB_POOL_SIZE', 10),
    ssl: bool('DB_SSL', false),
    sslCa: (process.env.DB_SSL_CA || '').replace(/\\n/g, '\n'),
    sslRejectUnauthorized: bool('DB_SSL_REJECT_UNAUTHORIZED', true),
    allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL,
  },
  session: {
    ttlHours: int('SESSION_TTL_HOURS', 24 * 7),
    cookieSecure: bool('COOKIE_SECURE', env === 'production'),
  },
  uploadsDir: process.env.UPLOADS_DIR || require('path').join(__dirname, '..', 'storage', 'uploads'),
  warehouse: {
    name: process.env.WAREHOUSE_NAME || 'ShipTrack Fulfilment Centre',
    address: process.env.WAREHOUSE_ADDRESS || 'Plot 14, Peenya Industrial Area, Bengaluru, Karnataka 560058',
    lat: num('WAREHOUSE_LAT', 13.0285),
    lng: num('WAREHOUSE_LNG', 77.5197),
  },
  rules: {
    // Minutes without any shipment event before an inactivity alert is raised (per active status)
    inactivityMinutes: int('INACTIVITY_MINUTES', 240),
    // Minutes without a GPS ping (while out for delivery) before the location is marked stale
    staleLocationMinutes: int('STALE_LOCATION_MINUTES', 10),
    unassignedMinutes: int('UNASSIGNED_ALERT_MINUTES', 60),
    monitorIntervalSeconds: int('MONITOR_INTERVAL_SECONDS', 60),
    standardDeliveryDays: int('STANDARD_DELIVERY_DAYS', 3),
    avgUrbanSpeedKmph: num('AVG_URBAN_SPEED_KMPH', 22),
    stopBufferMinutes: int('ETA_STOP_BUFFER_MINUTES', 10),
    returnWindowDays: int('RETURN_WINDOW_DAYS', 7),
    trackingTokenDays: int('TRACKING_TOKEN_DAYS', 30),
    maxDeliveryAttempts: int('MAX_DELIVERY_ATTEMPTS', 3),
    freeShippingThresholdPaise: int('FREE_SHIPPING_THRESHOLD_PAISE', 99900),
    shippingFeePaise: int('SHIPPING_FEE_PAISE', 4900),
  },
  geocoding: {
    enabled: bool('GEOCODING_ENABLED', true),
    nominatimUrl: process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org',
    contactEmail: process.env.GEOCODING_CONTACT_EMAIL || '',
  },
  notifications: {
    // Providers are only "live" when credentials exist; otherwise deliveries are recorded as DEMO_NOT_SENT.
    smsProvider: process.env.SMS_PROVIDER || '',
    whatsappProvider: process.env.WHATSAPP_PROVIDER || '',
    emailProvider: process.env.EMAIL_PROVIDER || '',
  },
  integrations: {
    mockCourierSecret: process.env.MOCK_COURIER_WEBHOOK_SECRET || '',
    webhookToleranceSeconds: int('WEBHOOK_TOLERANCE_SECONDS', 300),
  },
};

/**
 * Extra mysql2 options shared by the pool, migrations, tests and doctor.
 *  - DB_SSL=true → TLS (required by most cloud MySQL providers: Aiven, TiDB Cloud, PlanetScale…)
 *  - MySQL 8 default auth (caching_sha2_password) needs the server RSA key on non-TLS connections.
 *    Fetching it is safe on loopback, so it is allowed automatically for localhost; elsewhere only
 *    when DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true (prefer DB_SSL=true instead).
 */
config.dbConnectionOptions = function dbConnectionOptions() {
  const d = config.db;
  const out = {};
  if (d.ssl) {
    out.ssl = { rejectUnauthorized: d.sslRejectUnauthorized, minVersion: 'TLSv1.2' };
    if (d.sslCa) out.ssl.ca = d.sslCa;
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(String(d.host).toLowerCase());
  const flag = d.allowPublicKeyRetrieval;
  if (flag === 'true' || (flag === undefined && local && !d.ssl)) out.allowPublicKeyRetrieval = true;
  return out;
};

module.exports = config;
