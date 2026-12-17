'use strict';
const crypto = require('crypto');

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
const badRequest = (msg, details) => new AppError(400, 'BAD_REQUEST', msg, details);
const notFound = (msg = 'Not found') => new AppError(404, 'NOT_FOUND', msg);
const forbidden = (msg = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', msg);
const conflict = (msg, details) => new AppError(409, 'CONFLICT', msg, details);

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

// Crockford-ish ULID-like public id (26 chars, time-sortable, not guessable)
function publicId() {
  const t = Date.now().toString(36).padStart(10, '0');
  return (t + crypto.randomBytes(12).toString('hex')).slice(0, 26).toUpperCase();
}

/** Allocate next human-readable id (e.g. ORD-2026-00001) inside an open transaction. */
async function nextNumber(t, prefix) {
  const year = new Date().getUTCFullYear();
  const key = `${prefix}-${year}`;
  await t.query('INSERT INTO id_sequences (seq_key, last_value) VALUES (?, 0) ON DUPLICATE KEY UPDATE seq_key = seq_key', [key]);
  const row = await t.one('SELECT last_value FROM id_sequences WHERE seq_key = ? FOR UPDATE', [key]);
  const next = row.last_value + 1;
  await t.query('UPDATE id_sequences SET last_value = ? WHERE seq_key = ?', [next, key]);
  return `${key}-${String(next).padStart(5, '0')}`;
}

function maskPhone(p) {
  if (!p) return '';
  const d = String(p).replace(/\D/g, '');
  return d.length <= 4 ? '****' : `******${d.slice(-4)}`;
}
function maskName(n) {
  if (!n) return '';
  return String(n).trim().split(/\s+/).map((w) => w[0] + '*'.repeat(Math.min(4, Math.max(1, w.length - 1)))).join(' ');
}
function maskEmail(e) {
  if (!e || !e.includes('@')) return '';
  const [u, d] = e.split('@');
  return `${u[0]}***@${d}`;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function paginate(q) {
  const page = Math.max(1, Math.min(10000, Number.parseInt(q.page, 10) || 1));
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(q.pageSize, 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize, limit: pageSize };
}

module.exports = {
  AppError, badRequest, notFound, forbidden, conflict,
  randomToken, sha256, hmacHex, safeEqualHex, publicId, nextNumber,
  maskPhone, maskName, maskEmail, haversineKm, toMysql, asyncH, paginate,
};
