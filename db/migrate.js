'use strict';
/**
 * Forward-only SQL migration runner.
 * Applies db/migrations/NNN_*.sql in order, recording each in schema_migrations with a checksum.
 * Usage: node db/migrate.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const config = require('../src/config');

async function migrate({ log = console.log } = {}) {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database, multipleStatements: true,
    ...config.dbConnectionOptions(),
  });
  try {
    await conn.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci");
    await conn.query("SET time_zone = '+00:00'");
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(100) NOT NULL PRIMARY KEY,
      checksum CHAR(64) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    const dir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    const [rows] = await conn.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    let count = 0;
    for (const file of files) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const sum = crypto.createHash('sha256').update(sql).digest('hex');
      if (applied.has(file)) {
        if (applied.get(file) !== sum) log(`! ${file} changed after being applied (checksum mismatch). Create a new migration instead of editing.`);
        continue;
      }
      log(`→ applying ${file}`);
      await conn.query(sql);
      await conn.query('INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)', [file, sum]);
      count++;
    }
    log(count ? `✓ ${count} migration(s) applied` : '✓ schema up to date');
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  migrate().catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
}
module.exports = { migrate };
