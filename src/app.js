'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const config = require('./config');
const db = require('./db');
const { loadUser, csrfProtect } = require('./middleware/auth');
const { AppError, notFound, asyncH } = require('./lib/util');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  // gzip text responses (HTML/CSS/JS/JSON): the admin bundle and API payloads shrink ~70%
  app.use(compression({ threshold: 1024 }));

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:', 'https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org'],
        'connect-src': ["'self'", 'ws:', 'wss:'],
        'font-src': ["'self'", 'data:'],
        'object-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': config.isProd ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    // OpenStreetMap's tile policy rejects requests without a Referer ("Access denied" tiles).
    // Send only the origin to other sites, never the full URL (tracking tokens stay private).
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: config.isProd ? { maxAge: 15552000, includeSubDomains: true } : false,
  }));

  // HTTPS redirect behind the hosting proxy
  if (config.isProd) {
    app.use((req, res, next) => {
      if (req.secure || req.path === '/health') return next();
      return res.redirect(301, `https://${req.get('host')}${req.originalUrl}`);
    });
  }

  app.get('/health', asyncH(async (_req, res) => {
    const started = Date.now();
    let dbOk = false;
    try { await db.query('SELECT 1'); dbOk = true; } catch (_) { /* reported below */ }
    const mig = dbOk ? await db.one('SELECT COUNT(*) AS n, MAX(version) AS latest FROM schema_migrations').catch(() => null) : null;
    res.status(dbOk ? 200 : 503).json({ status: dbOk ? 'ok' : 'degraded', db: dbOk ? 'up' : 'down', migrations: mig, uptimeSeconds: Math.round(process.uptime()), latencyMs: Date.now() - started, env: config.env });
  }));

  // Integration API mounts its own body parsers (raw body for signatures)
  app.use('/api/integrations', require('./routes/integrations'));

  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false, skip: () => config.isTest }));
  app.use('/api', loadUser, csrfProtect);
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/track', require('./routes/track').router);
  app.use('/api/agent', require('./routes/agent'));
  app.use('/api/admin/intel', require('./routes/intel'));
  app.use('/api/admin', require('./routes/admin'));
  app.use('/api', require('./routes/files'));
  app.use('/api', require('./routes/store'));
  app.use('/api', (_req, _res, next) => next(notFound('API route not found')));

  // Static front-end
  const pub = path.join(__dirname, '..', 'public');
  app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist'), { maxAge: '7d' }));
  app.use('/vendor/chart.js', express.static(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist'), { maxAge: '7d' }));
  app.use('/vendor/socket.io', express.static(path.join(__dirname, '..', 'node_modules', 'socket.io', 'client-dist'), { maxAge: '7d' }));
  app.use(express.static(pub, { extensions: ['html'], maxAge: config.isProd ? '1h' : 0, setHeaders(res, p) {
    // HTML, JS and CSS always revalidate (cheap 304 via ETag) so a deploy is visible on the next page load
    if (/\.(html|js|css)$/.test(p)) res.set('Cache-Control', 'no-cache');
  } }));
  app.use((req, res) => {
    const f = path.join(pub, '404.html');
    if (fs.existsSync(f)) return res.status(404).sendFile(f);
    return res.status(404).send('Not found');
  });

  // Error handler: consistent JSON, no stack traces to clients
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    let status = err.status || err.statusCode || 500;
    let code = err.code || 'INTERNAL';
    let message = err.message;
    if (err instanceof AppError) { /* keep */ } else if (err.type === 'entity.too.large') { status = 413; code = 'TOO_LARGE'; message = 'Request too large'; } else if (err.type === 'entity.parse.failed') { status = 400; code = 'BAD_JSON'; message = 'Malformed JSON'; } else if (err.code === 'LIMIT_FILE_SIZE') { status = 413; code = 'FILE_TOO_LARGE'; message = 'Photo must be 4 MB or smaller'; } else if (status >= 500 || !err.status) {
      status = 500; code = 'INTERNAL'; message = 'Something went wrong on our side. Please try again.';
      console.error(`[error] ${req.method} ${req.originalUrl}`, err);
    }
    res.status(status).json({ error: { code, message, details: err.details || undefined } });
  });
  return app;
}

module.exports = { createApp };
