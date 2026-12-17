'use strict';
/**
 * Public branded tracking by unguessable token (256-bit, stored only as SHA-256).
 * Unverified view is masked; full address + live agent position require the last 4 digits
 * of the recipient's mobile. 5 wrong answers revoke the link.
 */
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const db = require('../db');
const views = require('../services/views');
const { asyncH, sha256, hmacHex, safeEqualHex, AppError, notFound } = require('../lib/util');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test' });
const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test',
  message: { error: { code: 'RATE_LIMITED', message: 'Too many verification attempts. Try again later.' } } });

function secret() { return process.env.APP_ENCRYPTION_KEY || (config.isProd ? '' : 'dev-only-insecure-key'); }

async function tokenRow(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) throw notFound('This tracking link is invalid');
  const row = await db.one('SELECT * FROM tracking_tokens WHERE token_hash = ?', [sha256(token)]);
  if (!row) throw notFound('This tracking link is invalid');
  if (row.revoked_at) throw new AppError(410, 'REVOKED', 'This tracking link has been revoked. Sign in to your account to track your order.');
  if (new Date(row.expires_at) < new Date()) throw new AppError(410, 'EXPIRED', 'This tracking link has expired. Sign in to your account to track your order.');
  return row;
}

function issueProof(tokenHash) {
  const exp = Math.floor(Date.now() / 1000) + 30 * 60;
  return `${exp}.${hmacHex(secret(), `${tokenHash}.${exp}`)}`;
}
function checkProof(tokenHash, proof) {
  if (typeof proof !== 'string') return false;
  const [exp, mac] = proof.split('.');
  if (!exp || !mac || Number(exp) < Date.now() / 1000) return false;
  return safeEqualHex(hmacHex(secret(), `${tokenHash}.${exp}`), mac);
}

router.get('/:token', limiter, asyncH(async (req, res) => {
  const row = await tokenRow(req.params.token);
  const verified = checkProof(row.token_hash, req.get('x-track-proof'));
  await db.query('UPDATE tracking_tokens SET last_used_at = UTC_TIMESTAMP() WHERE id = ?', [row.id]);
  res.set('Cache-Control', 'no-store');
  res.json({ verified, order: await views.orderDetail(row.order_id, verified ? 'PUBLIC_VERIFIED' : 'PUBLIC'), expiresAt: row.expires_at });
}));

router.post('/:token/verify', verifyLimiter, asyncH(async (req, res) => {
  const row = await tokenRow(req.params.token);
  const last4 = String((req.body && req.body.phoneLast4) || '');
  if (!/^\d{4}$/.test(last4)) throw new AppError(400, 'BAD_REQUEST', 'Enter the last 4 digits of the recipient’s mobile number');
  const order = await db.one('SELECT customer_phone FROM orders WHERE id = ?', [row.order_id]);
  if (String(order.customer_phone).slice(-4) !== last4) {
    await db.query('UPDATE tracking_tokens SET verify_failures = verify_failures + 1, revoked_at = IF(verify_failures >= 5, UTC_TIMESTAMP(), revoked_at) WHERE id = ?', [row.id]);
    throw new AppError(401, 'VERIFY_FAILED', 'Those digits do not match our records');
  }
  res.json({ proof: issueProof(row.token_hash), expiresInMinutes: 30 });
}));

module.exports = { router, tokenRow, checkProof };
