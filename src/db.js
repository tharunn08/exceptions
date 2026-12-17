'use strict';
const mysql = require('mysql2/promise');
const config = require('./config');

const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  connectionLimit: config.db.connectionLimit,
  waitForConnections: true,
  timezone: 'Z',
  dateStrings: ['DATE'],
  decimalNumbers: true,
  charset: 'utf8mb4',
  supportBigNumbers: true,
  ...config.dbConnectionOptions(),
});

// Every connection works in UTC so DATETIME values round-trip consistently.
// Pin collation: some hosts (e.g. Hostinger) ignore the client handshake charset, which otherwise
// makes `? = 'literal'` comparisons fail with "Illegal mix of collations".
pool.on('connection', (conn) => {
  conn.query('SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci');
  conn.query("SET time_zone = '+00:00'");
});

async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

/**
 * Run fn(conn) inside a transaction. Retries on deadlock / lock-wait timeout.
 */
async function tx(fn, { retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const conn = await pool.getConnection();
    const afterCommit = [];
    try {
      await conn.beginTransaction();
      const helper = {
        conn,
        /** Register a side effect (socket emit, outbound call) that only runs if the transaction commits. */
        after(fn) { afterCommit.push(fn); },
        async query(sql, params = []) { const [rows] = await conn.execute(sql, params); return rows; },
        async one(sql, params = []) { const [rows] = await conn.execute(sql, params); return rows[0] || null; },
      };
      const result = await fn(helper);
      await conn.commit();
      for (const fn of afterCommit) {
        try { await fn(); } catch (e) { console.error('[after-commit]', e.message); }
      }
      return result;
    } catch (err) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
      const retryable = err && (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT');
      if (retryable && attempt < retries) continue;
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = { pool, query, one, tx };
