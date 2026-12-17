'use strict';
/** Local environment check: node -e / npm run doctor */
const fs = require('fs');
const path = require('path');
const ok = (m) => console.log(`  ✔ ${m}`);
const bad = (m) => { console.log(`  ✖ ${m}`); process.exitCode = 1; };
const warn = (m) => console.log(`  ! ${m}`);

(async () => {
  console.log('ShipTrack environment check\n');
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) ok(`Node.js ${process.versions.node}`); else bad(`Node.js ${process.versions.node} — need 20 or newer`);
  if (!fs.existsSync(path.join(__dirname, '..', '.env'))) { bad('.env missing — run: cp .env.development.example .env'); return; }
  ok('.env found');
  const config = require('../src/config');
  for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) if (!process.env[k]) bad(`${k} is empty in .env`);
  const demo = ['DEMO_ADMIN_PASSWORD', 'DEMO_AGENT_PASSWORD', 'DEMO_CUSTOMER_PASSWORD'].filter((k) => !process.env[k]);
  if (demo.length) warn(`${demo.join(', ')} empty → random passwords will be written to storage/demo-credentials.txt on first start`);
  else ok('Demo account passwords set');
  if (config.isProd) warn('NODE_ENV=production — for localhost use development (secure cookies need HTTPS)');
  try {
    const mysql = require('mysql2/promise');
    const c = await mysql.createConnection({ host: config.db.host, port: config.db.port, user: config.db.user, password: config.db.password, database: config.db.database, ...config.dbConnectionOptions() });
    const [[v]] = await c.query('SELECT VERSION() AS v');
    ok(`MySQL reachable (${v.v}) — database "${config.db.database}"`);
    const [t] = await c.query("SHOW TABLES LIKE 'schema_migrations'");
    if (t.length) { const [[m]] = await c.query('SELECT COUNT(*) AS n FROM schema_migrations'); ok(`${m.n} migration(s) applied`); } else warn('No tables yet — `npm start` will create them');
    await c.end();
  } catch (e) {
    bad(`Cannot connect to MySQL: ${e.code || e.message}`);
    console.log('    → Is MySQL running? Did you run db/create-local-db.sql (or docker compose up -d)? Do DB_* values match?');
  }
  console.log(process.exitCode ? '\nFix the ✖ items, then run: npm start' : `\nAll good → npm start, then open http://localhost:${process.env.PORT || 3000}`);
})();
