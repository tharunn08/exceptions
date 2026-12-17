'use strict';
/**
 * Server-side sessions (opaque random token in an HttpOnly cookie, SHA-256 hash in DB)
 * + double-submit CSRF protection for cookie-authenticated state-changing requests.
 */
const config = require('../config');
const db = require('../db');
const { AppError, randomToken, sha256, forbidden } = require('../lib/util');

const SID = 'sid';
const CSRF = 'csrf_token';

function cookieOpts(httpOnly) {
  return { httpOnly, secure: config.session.cookieSecure, sameSite: 'lax', path: '/', maxAge: config.session.ttlHours * 3600 * 1000 };
}

async function createSession(res, user, userAgent) {
  const token = randomToken(32);
  const csrf = randomToken(32);
  await db.query('INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at, user_agent) VALUES (?,?,?, UTC_TIMESTAMP() + INTERVAL ? HOUR, ?)',
    [user.id, sha256(token), csrf, config.session.ttlHours, (userAgent || '').slice(0, 255)]);
  res.cookie(SID, token, cookieOpts(true));
  res.cookie(CSRF, csrf, cookieOpts(false));
  return csrf;
}

async function destroySession(req, res) {
  const token = req.cookies && req.cookies[SID];
  if (token) await db.query('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
  res.clearCookie(SID, { path: '/' });
  res.clearCookie(CSRF, { path: '/' });
}

async function userFromToken(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const row = await db.one(`SELECT s.id AS session_id, s.csrf_token, u.id, u.public_id, u.role, u.full_name, u.email, u.phone, u.is_active
                              FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()`, [sha256(token)]);
  if (!row || !row.is_active) return null;
  return row;
}

/** Attach req.user when a valid session cookie is present (never fails the request). */
async function loadUser(req, _res, next) {
  try {
    req.user = await userFromToken(req.cookies && req.cookies[SID]);
    if (req.user) {
      // Touch at most once a minute
      db.query('UPDATE sessions SET last_seen_at = UTC_TIMESTAMP() WHERE id = ? AND last_seen_at < UTC_TIMESTAMP() - INTERVAL 1 MINUTE', [req.user.session_id]).catch(() => {});
    }
    next();
  } catch (e) { next(e); }
}

function requireAuth(req, _res, next) {
  if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Please sign in'));
  next();
}

const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Please sign in'));
  if (!roles.includes(req.user.role)) return next(forbidden());
  next();
};

/** Double-submit CSRF: header must equal the session's CSRF token for unsafe methods. */
function csrfProtect(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.user) return next();
  const header = req.get('x-csrf-token');
  if (!header || header !== req.user.csrf_token) return next(new AppError(403, 'CSRF', 'Security check failed. Refresh the page and try again.'));
  next();
}

module.exports = { createSession, destroySession, loadUser, requireAuth, requireRole, csrfProtect, userFromToken, SID };
