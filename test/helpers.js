'use strict';
// Test harness: isolated database, in-process server on a random port, cookie-aware HTTP client.
process.env.NODE_ENV = 'test';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'shiptrack_test';
process.env.PORT = '0';
process.env.DISABLE_MONITOR = 'true';
// Background workers are driven explicitly from tests (dispatch.tick(), forecasting.run()) for determinism
process.env.DISABLE_DISPATCH_WORKER = 'true';
process.env.DISABLE_FORECAST_SCHEDULER = 'true';
process.env.DEMO_ADMIN_PASSWORD = 'Admin@Test2026';
process.env.DEMO_SUPPORT_PASSWORD = 'Support@Test2026';
process.env.DEMO_AGENT_PASSWORD = 'Agent@Test2026';
process.env.DEMO_CUSTOMER_PASSWORD = 'Customer@Test2026';
process.env.DEMO_INTEGRATION_API_KEY = 'stk_test_integration_key_0123456789';
process.env.MOCK_COURIER_WEBHOOK_SECRET = 'test-courier-secret';
process.env.GEOCODING_ENABLED = 'false';

const mysql = require('mysql2/promise');
const config = require('../src/config');

async function resetDb() {
  const c = await mysql.createConnection({ host: config.db.host, port: config.db.port, user: config.db.user, password: config.db.password, ...config.dbConnectionOptions() });
  await c.query(`DROP DATABASE IF EXISTS \`${config.db.database}\``);
  await c.query(`CREATE DATABASE \`${config.db.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await c.end();
}

class Client {
  constructor(base) { this.base = base; this.cookies = {}; this.csrf = null; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, path, body, { headers = {}, raw = false, form = null } = {}) {
    const h = { ...headers };
    if (Object.keys(this.cookies).length) h.cookie = this.cookieHeader();
    if (this.csrf && !['GET', 'HEAD'].includes(method)) h['x-csrf-token'] = this.csrf;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = typeof body === 'string' ? body : JSON.stringify(body); }
    const res = await fetch(this.base + path, { method, headers: h, body: payload, redirect: 'manual' });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of set) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i); const v = kv.slice(i + 1);
      if (v === '' || /Expires=Thu, 01 Jan 1970/.test(c)) delete this.cookies[k]; else this.cookies[k] = v;
      if (k === 'csrf_token') this.csrf = v || null;
    }
    const text = await res.text();
    let json = null;
    if (!raw) { try { json = JSON.parse(text); } catch (_) { /* non-json */ } }
    return { status: res.status, body: json, text, headers: res.headers };
  }
  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b, o) { return this.req('POST', p, b === undefined ? {} : b, o); }
  put(p, b, o) { return this.req('PUT', p, b, o); }
  patch(p, b, o) { return this.req('PATCH', p, b, o); }
  async login(email, password, portal) {
    const r = await this.post('/api/auth/login', { email, password, portal });
    if (r.status !== 200) throw new Error(`login failed ${email}: ${r.status} ${r.text}`);
    return r;
  }
}

module.exports = { resetDb, Client };
