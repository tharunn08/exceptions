'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const db = require('../db');
const { createSession, destroySession, requireAuth } = require('../middleware/auth');
const { validate, patterns } = require('../lib/validate');
const { asyncH, AppError, conflict, publicId } = require('../lib/util');
const { audit } = require('../services/notify');

const router = express.Router();
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => process.env.NODE_ENV === 'test',
  message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please wait a few minutes.' } } });

// Constant-time-ish response for unknown emails (prevents account enumeration by timing)
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 11);

const publicUser = (u) => ({ id: u.public_id, role: u.role, name: u.full_name, email: u.email, phone: u.phone });

router.post('/register', authLimiter, asyncH(async (req, res) => {
  const v = validate(req.body, {
    name: { type: 'string', required: true, pattern: patterns.name, message: 'Enter your full name', label: 'Name' },
    email: { type: 'string', required: true, max: 190, pattern: patterns.email, message: 'Enter a valid email', label: 'Email' },
    phone: { type: 'string', required: true, pattern: patterns.phone, message: 'Enter a valid 10-digit Indian mobile number', label: 'Mobile' },
    password: { type: 'string', required: true, min: 8, max: 72, trim: false, label: 'Password' },
  });
  if (!/[A-Za-z]/.test(v.password) || !/\d/.test(v.password)) throw new AppError(400, 'BAD_REQUEST', 'Password must contain letters and numbers', { password: 'Use letters and numbers' });
  const email = v.email.toLowerCase();
  if (await db.one('SELECT id FROM users WHERE email = ?', [email])) throw conflict('An account with this email already exists', { email: 'Already registered — sign in instead' });
  const hash = await bcrypt.hash(v.password, 11);
  const r = await db.query("INSERT INTO users (public_id, role, full_name, email, phone, password_hash) VALUES (?, 'CUSTOMER', ?,?,?,?)", [publicId(), v.name, email, v.phone, hash]);
  await db.query('INSERT INTO customers (user_id) VALUES (?)', [r.insertId]);
  const user = await db.one('SELECT * FROM users WHERE id = ?', [r.insertId]);
  const csrf = await createSession(res, user, req.get('user-agent'));
  await db.tx((t) => audit(t, { actor: user, action: 'REGISTER', entityType: 'USER', entityRef: user.public_id, ip: req.ip }));
  res.status(201).json({ user: publicUser(user), csrfToken: csrf });
}));

router.post('/login', authLimiter, asyncH(async (req, res) => {
  const v = validate(req.body, {
    email: { type: 'string', required: true, max: 190, label: 'Email' },
    password: { type: 'string', required: true, max: 72, trim: false, label: 'Password' },
    portal: { type: 'enum', enum: ['CUSTOMER', 'ADMIN', 'AGENT'] },
  });
  const user = await db.one('SELECT * FROM users WHERE email = ?', [v.email.toLowerCase()]);
  const fail = () => new AppError(401, 'INVALID_LOGIN', 'Incorrect email or password');
  if (!user || !user.is_active) { await bcrypt.compare(v.password, DUMMY_HASH); throw fail(); }
  if (user.locked_until && new Date(user.locked_until) > new Date()) throw new AppError(423, 'LOCKED', 'Account temporarily locked after repeated failed attempts. Try again in 15 minutes.');
  const ok = await bcrypt.compare(v.password, user.password_hash);
  if (!ok) {
    await db.query('UPDATE users SET failed_logins = failed_logins + 1, locked_until = IF(failed_logins >= 5, UTC_TIMESTAMP() + INTERVAL 15 MINUTE, locked_until) /* MySQL applies SET left-to-right: failed_logins is already incremented */ WHERE id = ?', [user.id]);
    throw fail();
  }
  if (v.portal) {
    const allowed = { CUSTOMER: ['CUSTOMER'], ADMIN: ['ADMIN', 'SUPPORT'], AGENT: ['AGENT'] }[v.portal];
    if (!allowed.includes(user.role)) throw new AppError(403, 'WRONG_PORTAL', `This account cannot sign in to the ${v.portal.toLowerCase()} portal`);
  }
  await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', [user.id]);
  const csrf = await createSession(res, user, req.get('user-agent'));
  await db.tx((t) => audit(t, { actor: user, action: 'LOGIN', entityType: 'USER', entityRef: user.public_id, ip: req.ip }));
  res.json({ user: publicUser(user), csrfToken: csrf });
}));

router.post('/logout', asyncH(async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
}));

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user), csrfToken: req.user.csrf_token });
});

module.exports = router;
