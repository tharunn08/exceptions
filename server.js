'use strict';
/**
 * Entry point: migrate → seed (idempotent) → HTTP + Socket.IO → background monitor.
 */
const http = require('http');
const { Server } = require('socket.io');
const config = require('./src/config');
const db = require('./src/db');
const { createApp } = require('./src/app');
const { setIo } = require('./src/realtime');
const { userFromToken, SID } = require('./src/middleware/auth');
const monitor = require('./src/jobs/monitor');

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

async function start() {
  if (config.isProd && (!process.env.APP_ENCRYPTION_KEY || process.env.APP_ENCRYPTION_KEY.length < 32)) {
    throw new Error('APP_ENCRYPTION_KEY (32+ chars) is required in production');
  }
  if (process.env.SKIP_MIGRATIONS !== 'true') await require('./db/migrate').migrate({ log: (m) => console.log(`[migrate] ${m}`) });
  if (process.env.SKIP_SEED !== 'true') await require('./db/seed').seed({ log: (m) => console.log(`[seed] ${m}`) });

  await require('./src/services/settings').all(true); // warm cache: hot paths never wait on it
  const app = createApp();
  const server = http.createServer(app);
  const io = new Server(server, { serveClient: false, cors: { origin: false }, maxHttpBufferSize: 1e5 });
  setIo(io);

  io.use(async (socket, next) => {
    try {
      const cookies = parseCookies(socket.handshake.headers.cookie);
      socket.data.user = await userFromToken(cookies[SID]);
      next();
    } catch (e) { next(e); }
  });

  io.on('connection', (socket) => {
    const u = socket.data.user;
    if (u) {
      socket.join(`user:${u.id}`);
      if (['ADMIN', 'SUPPORT'].includes(u.role)) socket.join('ops');
    }
    // Owner / ops subscribe to one order's live updates
    socket.on('subscribe:order', async (orderNumber, ack) => {
      try {
        if (!u || typeof orderNumber !== 'string') throw new Error('unauthorised');
        const o = await db.one('SELECT id, customer_user_id FROM orders WHERE order_number = ?', [orderNumber]);
        if (!o || (o.customer_user_id !== u.id && !['ADMIN', 'SUPPORT'].includes(u.role))) throw new Error('unauthorised');
        socket.join(`order:${o.id}`);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (e) { if (typeof ack === 'function') ack({ ok: false }); }
    });
    // Public token page: refresh pings only; verified proof unlocks live location
    socket.on('subscribe:track', async (payload, ack) => {
      try {
        const { tokenRow, checkProof } = require('./src/routes/track');
        const row = await tokenRow(payload && payload.token);
        socket.join(`track:${row.order_id}`);
        const verified = checkProof(row.token_hash, payload && payload.proof);
        if (verified) socket.join(`trackv:${row.order_id}`);
        if (typeof ack === 'function') ack({ ok: true, verified });
      } catch (e) { if (typeof ack === 'function') ack({ ok: false }); }
    });
  });

  server.listen(config.port, () => {
    console.log(`ShipTrack listening on :${config.port} (${config.env})`);
  });
  if (process.env.DISABLE_MONITOR !== 'true') monitor.start();
  require('./src/services/risk'); // registers the inventory-change hook that keeps risk scores fresh
  if (process.env.DISABLE_DISPATCH_WORKER !== 'true') require('./src/services/dispatch').start().catch((e) => console.error('[dispatch] start failed', e));
  if (process.env.DISABLE_FORECAST_SCHEDULER !== 'true') require('./src/services/forecasting').startScheduler();

  const shutdown = (sig) => {
    console.log(`${sig} received, shutting down`);
    monitor.stop();
    try { require('./src/services/dispatch').stop(); require('./src/services/forecasting').stopScheduler(); } catch (e) { /* not started */ }
    io.close();
    server.close(() => db.pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return server;
}

if (require.main === module) {
  start().catch((e) => { console.error('Startup failed:', e); process.exit(1); });
}
module.exports = { start };
