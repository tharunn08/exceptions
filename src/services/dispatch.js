'use strict';
/**
 * Intelligent automated dispatch.
 *  - Persistent job queue (dispatch_jobs) with one live job per shipment (unique guard) → idempotent enqueue
 *  - Worker claims due jobs atomically, processes each in its own transaction, retries with back-off,
 *    recovers stuck jobs after a restart, and never drops a shipment (no capacity → WAITING_CAPACITY)
 *  - Eligibility first (active, on duty, auto-dispatch on, capacity, service area, vehicle weight),
 *    then a configurable weighted score with a stored, human-readable explanation
 *  - Offers expire if not accepted in time and are re-dispatched to the next best agent
 */
const crypto = require('crypto');
const db = require('../db');
const settings = require('./settings');
const S = require('../domain/status');
const { notify, audit } = require('./notify');
const { rt } = require('../realtime');
const { haversineKm, conflict, notFound, badRequest } = require('../lib/util');
const config = require('../config');

const PRE_PICKUP = ['ORDER_CONFIRMED', 'PROCESSING', 'PACKED', 'READY_FOR_DISPATCH'];
const WORKER_ID = `w-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const PRIORITY_RANK = { URGENT: 9, HIGH: 7, NORMAL: 5 };

async function enqueue(t, shipmentId, reason = 'NEW', { exclude = [], priority } = {}) {
  const sh = await t.one('SELECT priority FROM shipments WHERE id = ?', [shipmentId]);
  const prio = priority || PRIORITY_RANK[sh ? sh.priority : 'NORMAL'] || 5;
  const existing = await t.one("SELECT id, excluded_agents FROM dispatch_jobs WHERE shipment_id = ? AND status IN ('QUEUED','PROCESSING','WAITING_CAPACITY')", [shipmentId]);
  if (existing) {
    const ex = new Set([...(parseJson(existing.excluded_agents) || []), ...exclude]);
    await t.query("UPDATE dispatch_jobs SET excluded_agents = ?, priority = GREATEST(priority, ?), next_run_at = LEAST(next_run_at, UTC_TIMESTAMP()) WHERE id = ?", [JSON.stringify([...ex]), prio, existing.id]);
    return existing.id;
  }
  const cfg = await settings.get('dispatch');
  try {
    const r = await t.query('INSERT INTO dispatch_jobs (shipment_id, reason, priority, max_attempts, excluded_agents, next_run_at) VALUES (?,?,?,?,?, UTC_TIMESTAMP())',
      [shipmentId, reason, prio, cfg.maxAttempts, JSON.stringify(exclude)]);
    t.after(() => kick());
    return r.insertId;
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return null; // another transaction enqueued it first
    throw e;
  }
}

async function cancelJobs(t, shipmentId, note) {
  await t.query("UPDATE dispatch_jobs SET status = 'CANCELLED', last_error = ?, finished_at = UTC_TIMESTAMP(), locked_by = NULL WHERE shipment_id = ? AND status IN ('QUEUED','PROCESSING','WAITING_CAPACITY')", [note || null, shipmentId]);
}

function parseJson(v) { if (v == null) return null; return typeof v === 'string' ? JSON.parse(v) : v; }

/** Candidate list with eligibility + score for one shipment (pure-ish; reads only). */
async function rankCandidates(t, sh, { exclude = [], cfg }) {
  const agents = await t.query(`SELECT da.*, u.full_name, u.is_active,
      (SELECT COUNT(*) FROM driver_assignments a WHERE a.agent_user_id = da.user_id AND a.status IN ('OFFERED','ACCEPTED')) AS load_now,
      (SELECT GROUP_CONCAT(pincode_prefix) FROM agent_service_areas s WHERE s.agent_user_id = da.user_id) AS areas,
      (SELECT COUNT(*) FROM shipments s2 WHERE s2.current_agent_user_id = da.user_id AND s2.status = 'DELIVERED' AND s2.delivered_at > UTC_TIMESTAMP() - INTERVAL 30 DAY) AS delivered30,
      (SELECT COUNT(*) FROM delivery_attempts d WHERE d.agent_user_id = da.user_id AND d.outcome = 'FAILED' AND d.attempted_at > UTC_TIMESTAMP() - INTERVAL 30 DAY) AS failed30,
      (SELECT GROUP_CONCAT(DISTINCT LEFT(s3.dest_pincode, 3)) FROM shipments s3 WHERE s3.current_agent_user_id = da.user_id AND s3.status NOT IN ('DELIVERED','CANCELLED','RETURNED')) AS route_prefixes
    FROM delivery_agents da JOIN users u ON u.id = da.user_id`);
  const weight = await t.one('SELECT COALESCE(SUM(weight_grams),0) AS w FROM shipment_packages WHERE shipment_id = ?', [sh.id]);
  const w = cfg.weights; const wsum = Object.values(w).reduce((a, b) => a + b, 0) || 1;
  const hasDest = sh.dest_lat != null;
  const out = [];
  for (const a of agents) {
    const why = [];
    if (!a.is_active) why.push('account disabled');
    if (a.availability === 'OFF_DUTY') why.push('off duty');
    if (!a.auto_dispatch_enabled) why.push('auto-dispatch turned off for this agent');
    if (a.load_now >= a.max_active_shipments) why.push(`at capacity (${a.load_now}/${a.max_active_shipments})`);
    const areas = a.areas ? a.areas.split(',') : [];
    if (areas.length && !areas.some((p) => sh.dest_pincode.startsWith(p))) why.push(`PIN ${sh.dest_pincode} outside service area (${areas.join(', ')})`);
    const maxW = a.max_weight_grams || cfg.vehicleMaxWeightGrams[a.vehicle_type] || null;
    if (maxW && weight.w > maxW) why.push(`package ${(weight.w / 1000).toFixed(1)} kg exceeds ${a.vehicle_type.toLowerCase()} limit`);
    if (exclude.includes(a.user_id)) why.push('previously declined / timed out on this shipment');
    // Location: live GPS only if recent; otherwise assume the agent starts from the hub (labelled)
    const fresh = a.last_lat != null && a.last_location_at && Date.now() - new Date(a.last_location_at) < 30 * 60000;
    const origin = fresh ? [Number(a.last_lat), Number(a.last_lng)] : [Number(sh.pickup_lat), Number(sh.pickup_lng)];
    const toPickup = haversineKm(origin[0], origin[1], sh.pickup_lat, sh.pickup_lng);
    const toDrop = hasDest ? haversineKm(sh.pickup_lat, sh.pickup_lng, sh.dest_lat, sh.dest_lng) : null;
    const km = toPickup + (toDrop || 0);
    const s = {
      distance: hasDest || fresh ? 1 - Math.min(1, km / 40) : 0.5,
      capacity: a.max_active_shipments ? Math.max(0, (a.max_active_shipments - a.load_now) / a.max_active_shipments) : 0,
      urgency: (a.route_prefixes || '').split(',').includes(sh.dest_pincode.slice(0, 3)) ? 1 : (sh.priority !== 'NORMAL' ? 0.6 : 0.4),
      performance: (Number(a.delivered30) + 1) / (Number(a.delivered30) + Number(a.failed30) + 2),
      cost: 1 - Math.min(1, (km * (cfg.vehicleCostPerKm[a.vehicle_type] || 5)) / 200),
    };
    if (sh.priority === 'URGENT') s.urgency = Math.min(1, s.urgency + 0.3 * s.capacity);
    const total = (s.distance * w.distance + s.capacity * w.capacity + s.urgency * w.urgency + s.performance * w.performance + s.cost * w.cost) / wsum;
    out.push({
      agentUserId: a.user_id, agentCode: a.agent_code, name: a.full_name, vehicle: a.vehicle_type, load: Number(a.load_now), max: a.max_active_shipments,
      eligible: why.length === 0, ineligibleReasons: why, score: Math.round(total * 1000) / 10,
      components: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Math.round(v * 100)])),
      km: Math.round(km * 10) / 10, locationBasis: fresh ? 'live GPS' : 'assumed start at hub (no recent GPS)', costEstimateInr: Math.round(km * (cfg.vehicleCostPerKm[a.vehicle_type] || 5)),
    });
  }
  out.sort((a, b) => (b.eligible - a.eligible) || (b.score - a.score) || (a.load - b.load) || a.agentCode.localeCompare(b.agentCode));
  return out;
}

function explain(best, ranked, sh) {
  const runner = ranked.filter((c) => c.eligible)[1];
  const c = best.components;
  const parts = [`${best.name} (${best.agentCode}) scored ${best.score}/100`];
  parts.push(`${best.load}/${best.max} active jobs`, `~${best.km} km route (${best.locationBasis})`, `${c.performance}% recent success`);
  if (c.urgency === 100) parts.push(`already delivering in ${sh.dest_pincode.slice(0, 3)}xxx`);
  if (runner) parts.push(`next best ${runner.name} at ${runner.score}`);
  const excluded = ranked.filter((x) => !x.eligible).length;
  if (excluded) parts.push(`${excluded} agent(s) ineligible`);
  return `${parts[0]}: ${parts.slice(1).join('; ')}.`;
}

async function decision(t, d) {
  const r = await t.query('INSERT INTO dispatch_decisions (job_id, shipment_id, mode, outcome, chosen_agent_user_id, candidates, weights, explanation, processing_ms, actor_user_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [d.jobId || null, d.shipmentId, d.mode, d.outcome, d.agentUserId || null, d.candidates ? JSON.stringify(d.candidates) : null, d.weights ? JSON.stringify(d.weights) : null, d.explanation.slice(0, 1000), d.ms || null, d.actorId || null]);
  return r.insertId;
}

async function processJob(jobId) {
  const started = Date.now();
  const cfg = await settings.get('dispatch');
  const shipments = require('./shipments');
  return db.tx(async (t) => {
    const job = await t.one('SELECT * FROM dispatch_jobs WHERE id = ? FOR UPDATE', [jobId]);
    if (!job || job.status !== 'PROCESSING' || job.locked_by !== WORKER_ID) return 'SKIPPED';
    const sh = await t.one('SELECT * FROM shipments WHERE id = ? FOR UPDATE', [job.shipment_id]);
    const finish = async (status, err) => t.query('UPDATE dispatch_jobs SET status = ?, last_error = ?, finished_at = IF(? IN (\'ASSIGNED\',\'CANCELLED\',\'FAILED\'), UTC_TIMESTAMP(), NULL), locked_by = NULL WHERE id = ?', [status, err || null, status, job.id]);
    if (!sh || S.TERMINAL.includes(sh.status) || sh.fulfilment_mode === 'COURIER' || sh.dispatch_hold || !PRE_PICKUP.includes(sh.status)) {
      const why = !sh ? 'shipment missing' : (sh.dispatch_hold ? 'shipment on hold' : (sh.fulfilment_mode === 'COURIER' ? 'handled by courier' : `status ${S.LABELS[sh.status]} does not need an agent`));
      await decision(t, { jobId, shipmentId: job.shipment_id, mode: 'AUTO', outcome: 'SKIPPED', explanation: `Skipped: ${why}.`, ms: Date.now() - started });
      await finish(sh && sh.dispatch_hold ? 'WAITING_CAPACITY' : 'CANCELLED', why);
      if (sh && sh.dispatch_hold) await t.query('UPDATE dispatch_jobs SET next_run_at = UTC_TIMESTAMP() + INTERVAL 5 MINUTE WHERE id = ?', [job.id]);
      return 'SKIPPED';
    }
    const active = await t.one("SELECT id FROM driver_assignments WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')", [sh.id]);
    if (active) { await t.query('UPDATE dispatch_jobs SET assignment_id = ? WHERE id = ?', [active.id, job.id]); await finish('ASSIGNED', 'already assigned'); return 'ASSIGNED'; }
    const exclude = parseJson(job.excluded_agents) || [];
    const ranked = await rankCandidates(t, sh, { exclude, cfg });
    const eligible = ranked.filter((c) => c.eligible);
    const order = await t.one('SELECT order_number FROM orders WHERE id = ?', [sh.order_id]);
    if (!eligible.length) {
      const summary = ranked.map((c) => `${c.agentCode}: ${c.ineligibleReasons.join(', ')}`).join('; ') || 'no delivery agents configured';
      await decision(t, { jobId, shipmentId: sh.id, mode: 'AUTO', outcome: 'NO_ELIGIBLE', candidates: ranked, weights: cfg.weights, explanation: `No eligible agent — ${summary}`, ms: Date.now() - started });
      await t.query("UPDATE dispatch_jobs SET status = 'WAITING_CAPACITY', last_error = ?, next_run_at = UTC_TIMESTAMP() + INTERVAL ? SECOND, locked_by = NULL WHERE id = ?", [`No eligible agent: ${summary}`.slice(0, 500), cfg.retryBackoffSeconds, job.id]);
      const risk = require('./risk');
      const isNew = await risk.raiseAlert(t, { category: 'DISPATCH', type: 'UNASSIGNABLE', ref: sh.shipment_number, severity: sh.priority === 'NORMAL' ? 'MEDIUM' : 'HIGH', title: `Waiting for an agent · ${sh.shipment_number}`, message: `No eligible delivery agent. ${summary}`.slice(0, 600), action: 'Add capacity, extend a service area, or assign manually', link: `/admin/#/shipments/${sh.shipment_number}` });
      if (isNew) await notify(t, { audience: 'ADMIN', type: 'DISPATCH_NO_AGENT', title: `No agent available for ${sh.shipment_number}`, body: 'Queued — it will be assigned automatically when capacity frees up.', link: '/admin/#/dispatch' });
      return 'WAITING';
    }
    const best = eligible[0];
    // Concurrency-safe capacity check: lock the agent row and recount before committing the offer
    const lockA = await t.one('SELECT max_active_shipments FROM delivery_agents WHERE user_id = ? FOR UPDATE', [best.agentUserId]);
    const loadNow = await t.one("SELECT COUNT(*) AS n FROM driver_assignments WHERE agent_user_id = ? AND status IN ('OFFERED','ACCEPTED')", [best.agentUserId]);
    if (loadNow.n >= lockA.max_active_shipments) { await t.query("UPDATE dispatch_jobs SET status = 'QUEUED', locked_by = NULL, next_run_at = UTC_TIMESTAMP() WHERE id = ?", [job.id]); return 'RETRY'; }
    const expl = explain(best, ranked, sh);
    const decId = await decision(t, { jobId, shipmentId: sh.id, mode: 'AUTO', outcome: 'ASSIGNED', agentUserId: best.agentUserId, candidates: ranked, weights: cfg.weights, explanation: expl, ms: Date.now() - started });
    let a;
    try {
      a = await t.query(`INSERT INTO driver_assignments (shipment_id, agent_user_id, assigned_by, assigned_mode, expires_at, decision_id)
                         VALUES (?,?,?, 'AUTO', UTC_TIMESTAMP() + INTERVAL ? MINUTE, ?)`, [sh.id, best.agentUserId, best.agentUserId, cfg.acceptanceTimeoutMinutes, decId]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') { await finish('ASSIGNED', 'assigned concurrently'); return 'ASSIGNED'; } throw e; }
    await t.query('UPDATE dispatch_jobs SET assignment_id = ? WHERE id = ?', [a.insertId, job.id]);
    await finish('ASSIGNED');
    await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'SYSTEM', customerVisible: false, description: `Auto-dispatch offered to ${best.name} (${best.agentCode}). ${expl}` });
    await notify(t, { audience: 'AGENT', userId: best.agentUserId, type: 'NEW_ASSIGNMENT', title: `${sh.priority !== 'NORMAL' ? `${sh.priority} · ` : ''}New assignment ${sh.shipment_number}`,
      body: `${sh.status === 'READY_FOR_DISPATCH' ? 'Ready for pickup' : 'Pickup after packing'} at ${sh.pickup_name}. Drop at ${sh.dest_city} ${sh.dest_pincode}. Accept within ${cfg.acceptanceTimeoutMinutes} min.`, link: '/agent/', shipmentId: sh.id, orderId: sh.order_id });
    const risk = require('./risk');
    await risk.resolveAlert(t, 'UNASSIGNABLE', sh.shipment_number);
    t.after(() => {
      rt.toUser(best.agentUserId, 'assignment:new', { shipmentNumber: sh.shipment_number, priority: sh.priority });
      rt.toOps('dispatch:assigned', { shipmentNumber: sh.shipment_number, orderNumber: order.order_number, agent: best.name, agentCode: best.agentCode, score: best.score, mode: 'AUTO', explanation: expl, at: new Date().toISOString() });
    });
    return 'ASSIGNED';
  });
}

// ---------------- Worker loop ----------------
let timer = null; let running = false; let kicked = false;
const stats = { lastTickAt: null, processed: 0, lastBatch: 0 };

async function claim(batch) {
  // attempts is assigned before status: MySQL applies SET clauses left to right
  await db.query(`UPDATE dispatch_jobs SET attempts = attempts + IF(status = 'QUEUED', 1, 0), status = 'PROCESSING', locked_by = ?, locked_at = UTC_TIMESTAMP()
                   WHERE status IN ('QUEUED','WAITING_CAPACITY') AND next_run_at <= UTC_TIMESTAMP() ORDER BY priority DESC, id LIMIT ${Number(batch)}`, [WORKER_ID]);
  return db.query("SELECT id, attempts, max_attempts FROM dispatch_jobs WHERE locked_by = ? AND status = 'PROCESSING' ORDER BY priority DESC, id", [WORKER_ID]);
}

async function recoverStuck() {
  // Jobs left PROCESSING by a crashed / restarted process go back to the queue
  const r = await db.query("UPDATE dispatch_jobs SET status = 'QUEUED', locked_by = NULL WHERE status = 'PROCESSING' AND (locked_at IS NULL OR locked_at < UTC_TIMESTAMP() - INTERVAL 2 MINUTE)");
  return r.affectedRows;
}

async function expireOffers() {
  const cfg = await settings.get('dispatch');
  const due = await db.query("SELECT a.id, a.shipment_id, a.agent_user_id FROM driver_assignments a WHERE a.status = 'OFFERED' AND a.expires_at IS NOT NULL AND a.expires_at < UTC_TIMESTAMP() LIMIT 50");
  for (const a of due) {
    await db.tx(async (t) => {
      const cur = await t.one('SELECT status FROM driver_assignments WHERE id = ? FOR UPDATE', [a.id]);
      if (!cur || cur.status !== 'OFFERED') return;
      await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = ?, completed_at = UTC_TIMESTAMP() WHERE id = ?", [`TIMEOUT: not accepted within ${cfg.acceptanceTimeoutMinutes} min`, a.id]);
      const sh = await t.one('SELECT * FROM shipments WHERE id = ?', [a.shipment_id]);
      await require('./shipments').addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'SYSTEM', customerVisible: false, description: `Offer expired (not accepted in ${cfg.acceptanceTimeoutMinutes} min); re-dispatching.` });
      await notify(t, { audience: 'AGENT', userId: a.agent_user_id, type: 'ASSIGNMENT_EXPIRED', title: `Offer expired · ${sh.shipment_number}`, body: 'The shipment was offered to another agent.', link: '/agent/' });
      await enqueue(t, a.shipment_id, 'TIMEOUT', { exclude: [a.agent_user_id] });
      t.after(() => rt.toUser(a.agent_user_id, 'assignment:update', { shipmentNumber: sh.shipment_number }));
    });
  }
  return due.length;
}

let current = null;
/** One worker pass. Concurrent callers share the in-flight pass instead of running a second one. */
function tick() {
  if (current) { kicked = true; return current; }
  current = runTick().finally(() => { current = null; });
  return current;
}
async function runTick() {
  running = true;
  try {
    const cfg = await settings.get('dispatch');
    stats.lastTickAt = new Date().toISOString();
    await recoverStuck();
    await expireOffers();
    if (!cfg.autoAssignEnabled || cfg.paused) return;
    let rounds = 0;
    do {
      kicked = false;
      const jobs = await claim(cfg.batchSize);
      stats.lastBatch = jobs.length;
      for (const j of jobs) {
        try {
          await processJob(j.id);
          stats.processed++;
        } catch (e) {
          const fail = j.attempts >= j.max_attempts;
          await db.query(`UPDATE dispatch_jobs SET status = ?, last_error = ?, locked_by = NULL, next_run_at = UTC_TIMESTAMP() + INTERVAL ? SECOND, finished_at = IF(? = 'FAILED', UTC_TIMESTAMP(), NULL) WHERE id = ?`,
            [fail ? 'FAILED' : 'QUEUED', String(e.message).slice(0, 500), Math.min(600, 15 * 2 ** j.attempts), fail ? 'FAILED' : 'QUEUED', j.id]);
          if (fail) {
            await db.tx(async (t) => {
              const sh = await t.one('SELECT s.shipment_number, s.id FROM dispatch_jobs d JOIN shipments s ON s.id = d.shipment_id WHERE d.id = ?', [j.id]);
              await require('./risk').raiseAlert(t, { category: 'DISPATCH', type: 'DISPATCH_FAILED', ref: sh.shipment_number, severity: 'HIGH', title: `Dispatch job failed · ${sh.shipment_number}`, message: String(e.message).slice(0, 500), action: 'Retry from Dispatch Intelligence or assign manually', link: '/admin/#/dispatch' });
              await notify(t, { audience: 'ADMIN', type: 'DISPATCH_FAILED', title: `Dispatch failed for ${sh.shipment_number}`, body: String(e.message).slice(0, 200), link: '/admin/#/dispatch' });
            });
          }
          console.error('[dispatch] job', j.id, e.message);
        }
      }
      rounds++;
      if (!jobs.length) break;
    } while (kicked || rounds < 20);
  } catch (e) {
    console.error('[dispatch] tick', e.message);
  } finally { running = false; }
}

let kickTimer = null;
function kick() {
  if (process.env.DISABLE_DISPATCH_WORKER === 'true') return; // tests drive tick() explicitly
  clearTimeout(kickTimer); kickTimer = setTimeout(() => tick(), 150); if (kickTimer.unref) kickTimer.unref(); }

async function start() {
  if (timer) return;
  const cfg = await settings.get('dispatch');
  const n = await recoverStuck();
  if (n) console.log(`[dispatch] recovered ${n} job(s) after restart`);
  // Shipments confirmed while the queue was unavailable get a job now (never silently unassigned)
  await db.query(`INSERT IGNORE INTO dispatch_jobs (shipment_id, reason, priority, next_run_at)
                  SELECT s.id, 'UNASSIGNED', 5, UTC_TIMESTAMP() FROM shipments s
                   WHERE s.status IN ('ORDER_CONFIRMED','PROCESSING','PACKED','READY_FOR_DISPATCH') AND s.fulfilment_mode = 'AGENT' AND s.direction = 'FORWARD'
                     AND NOT EXISTS (SELECT 1 FROM driver_assignments a WHERE a.shipment_id = s.id AND a.status IN ('OFFERED','ACCEPTED'))
                     AND NOT EXISTS (SELECT 1 FROM dispatch_jobs j WHERE j.shipment_id = s.id AND j.status IN ('QUEUED','PROCESSING','WAITING_CAPACITY'))`);
  timer = setInterval(tick, Math.max(1, cfg.workerIntervalSeconds) * 1000);
  timer.unref();
  kick();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

// ---------------- Admin operations ----------------
async function retry(jobId, actor) {
  return db.tx(async (t) => {
    const j = await t.one('SELECT * FROM dispatch_jobs WHERE id = ? FOR UPDATE', [jobId]);
    if (!j) throw notFound('Job not found');
    if (!['FAILED', 'WAITING_CAPACITY', 'CANCELLED'].includes(j.status)) throw conflict(`Job is ${j.status.toLowerCase()}`);
    const live = await t.one("SELECT id FROM dispatch_jobs WHERE shipment_id = ? AND status IN ('QUEUED','PROCESSING','WAITING_CAPACITY') AND id <> ?", [j.shipment_id, j.id]);
    if (live) throw conflict('This shipment already has a newer dispatch job in the queue');
    if (j.status === 'CANCELLED') {
      await enqueue(t, j.shipment_id, 'MANUAL_RETRY');
    } else {
      await t.query("UPDATE dispatch_jobs SET status = 'QUEUED', attempts = 0, next_run_at = UTC_TIMESTAMP(), last_error = NULL, locked_by = NULL WHERE id = ?", [j.id]);
      t.after(() => kick());
    }
    await audit(t, { actor, action: 'DISPATCH_RETRY', entityType: 'DISPATCH_JOB', entityRef: String(jobId) });
    return { ok: true };
  });
}

async function retryAllWaiting(actor) {
  const w = await db.query("UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = UTC_TIMESTAMP(), attempts = 0 WHERE status = 'WAITING_CAPACITY'");
  // FAILED jobs: requeue the latest per shipment, unless the shipment already has a live job or is no longer dispatchable
  const failed = await db.query(`SELECT MAX(j.id) AS id FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id
                                  WHERE j.status = 'FAILED' AND s.status IN (${PRE_PICKUP.map(() => '?').join(',')})
                                    AND NOT EXISTS (SELECT 1 FROM dispatch_jobs o WHERE o.shipment_id = j.shipment_id AND o.status IN ('QUEUED','PROCESSING','WAITING_CAPACITY'))
                                  GROUP BY j.shipment_id`, PRE_PICKUP);
  let n = w.affectedRows;
  for (const f of failed) {
    try { n += (await db.query("UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = UTC_TIMESTAMP(), attempts = 0, last_error = NULL WHERE id = ? AND status = 'FAILED'", [f.id])).affectedRows; } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
  }
  await db.tx((t) => audit(t, { actor, action: 'DISPATCH_RETRY_ALL', entityType: 'DISPATCH', entityRef: 'ALL', details: { jobs: n } }));
  kick();
  return { requeued: n };
}

/** Preview the ranking for a shipment without assigning (used by the UI and the copilot). */
async function preview(shipmentNumber) {
  const cfg = await settings.get('dispatch');
  return db.tx(async (t) => {
    const sh = await t.one('SELECT * FROM shipments WHERE shipment_number = ?', [shipmentNumber]);
    if (!sh) throw notFound('Shipment not found');
    return { weights: cfg.weights, candidates: await rankCandidates(t, sh, { exclude: [], cfg }) };
  });
}

async function metrics(q = {}) {
  const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? `${q.from} 00:00:00` : null;
  const range = from ? 'AND created_at >= ?' : '';
  const p = from ? [from] : [];
  const [jobs, dec, assigns, agents, deadline, confirmed, recent] = await Promise.all([
    db.query(`SELECT status, COUNT(*) AS n FROM dispatch_jobs WHERE 1=1 ${range} GROUP BY status`, p),
    db.one(`SELECT SUM(outcome = 'ASSIGNED' AND mode = 'AUTO') AS auto_ok, SUM(outcome = 'NO_ELIGIBLE') AS no_eligible, SUM(outcome = 'ERROR') AS errors,
              SUM(mode = 'MANUAL') AS manual, AVG(CASE WHEN outcome = 'ASSIGNED' AND mode = 'AUTO' THEN processing_ms END) AS avg_ms,
              COUNT(DISTINCT CASE WHEN outcome IN ('ASSIGNED','NO_ELIGIBLE') THEN shipment_id END) AS shipments_seen,
              COUNT(DISTINCT CASE WHEN outcome = 'ASSIGNED' THEN shipment_id END) AS shipments_assigned
            FROM dispatch_decisions WHERE 1=1 ${range}`, p),
    db.query(`SELECT assigned_mode, status, COUNT(*) AS n FROM driver_assignments WHERE 1=1 ${range.replace('created_at', 'offered_at')} GROUP BY assigned_mode, status`, p),
    db.query(`SELECT da.agent_code, u.full_name, da.availability, da.max_active_shipments, da.auto_dispatch_enabled, da.vehicle_type, da.is_demo, u.is_active,
                (SELECT COUNT(*) FROM driver_assignments a WHERE a.agent_user_id = da.user_id AND a.status = 'OFFERED') AS offered,
                (SELECT COUNT(*) FROM driver_assignments a WHERE a.agent_user_id = da.user_id AND a.status = 'ACCEPTED') AS accepted,
                (SELECT GROUP_CONCAT(pincode_prefix ORDER BY pincode_prefix) FROM agent_service_areas s WHERE s.agent_user_id = da.user_id) AS areas
              FROM delivery_agents da JOIN users u ON u.id = da.user_id ORDER BY da.agent_code`),
    db.query(`SELECT s.shipment_number, s.status, s.priority, s.promised_by, o.order_number FROM shipments s JOIN orders o ON o.id = s.order_id
               WHERE s.status NOT IN ('DELIVERED','CANCELLED','RETURNED','RETURNING_TO_ORIGIN','OUT_FOR_DELIVERY') AND s.promised_by < UTC_TIMESTAMP() + INTERVAL 24 HOUR ORDER BY s.promised_by LIMIT 50`),
    db.one("SELECT COUNT(*) AS n FROM shipments WHERE direction = 'FORWARD' AND status NOT IN ('ORDER_PLACED')"),
    db.query(`SELECT d.id, d.mode, d.outcome, d.explanation, d.processing_ms, d.created_at, s.shipment_number, s.priority, u.full_name AS agent, da.agent_code, a2.full_name AS actor
                FROM dispatch_decisions d JOIN shipments s ON s.id = d.shipment_id LEFT JOIN users u ON u.id = d.chosen_agent_user_id
                LEFT JOIN delivery_agents da ON da.user_id = d.chosen_agent_user_id LEFT JOIN users a2 ON a2.id = d.actor_user_id
               WHERE d.outcome <> 'SKIPPED' ORDER BY d.id DESC LIMIT 40`),
  ]);
  const jobBy = Object.fromEntries(jobs.map((j) => [j.status, j.n]));
  const am = (mode) => assigns.filter((a) => a.assigned_mode === mode).reduce((s, a) => s + a.n, 0);
  const reassignments = await db.one(`SELECT COUNT(*) AS n FROM dispatch_jobs WHERE reason IN ('REJECTED','TIMEOUT','AGENT_UNAVAILABLE','ADDRESS_CHANGED','FAILED_DELIVERY') ${range}`, p);
  const capacity = agents.filter((a) => a.is_active && a.availability !== 'OFF_DUTY').reduce((s, a) => s + Math.max(0, a.max_active_shipments - a.offered - a.accepted), 0);
  const seen = Number(dec.shipments_seen || 0);
  return {
    kpis: {
      confirmedShipments: confirmed.n, autoAssigned: am('AUTO'), manualAssigned: am('MANUAL') + am('HANDOVER'),
      pending: (jobBy.QUEUED || 0) + (jobBy.PROCESSING || 0), waitingCapacity: jobBy.WAITING_CAPACITY || 0, failed: jobBy.FAILED || 0,
      reassignments: reassignments.n, activeAgents: agents.filter((a) => a.is_active && a.availability !== 'OFF_DUTY').length,
      availableCapacity: capacity, overloaded: agents.filter((a) => a.offered + a.accepted >= a.max_active_shipments && a.max_active_shipments > 0).length,
      successRatePct: seen ? Math.round((Number(dec.shipments_assigned || 0) / seen) * 1000) / 10 : null,
      avgAssignMs: dec.avg_ms != null ? Math.round(Number(dec.avg_ms)) : null,
      approachingDeadline: deadline.length,
      autoSharePct: am('AUTO') + am('MANUAL') + am('HANDOVER') ? Math.round((am('AUTO') / (am('AUTO') + am('MANUAL') + am('HANDOVER'))) * 1000) / 10 : null,
    },
    agents: agents.map((a) => ({ ...a, load: a.offered + a.accepted, utilisationPct: a.max_active_shipments ? Math.round(((a.offered + a.accepted) / a.max_active_shipments) * 100) : null })),
    deadline, recent, worker: { id: WORKER_ID, ...stats },
  };
}

/** Post-pickup physical handover to another agent (admin approval, reason required). */
async function handover({ shipmentNumber, toAgentCode, reason, actor }) {
  if (!reason || reason.trim().length < 5) throw badRequest('Describe the handover (who, where, why)', { reason: 'Required' });
  const shipments = require('./shipments');
  return db.tx(async (t) => {
    const sh = await shipments.lockByNumber(t, shipmentNumber);
    if (!S.WITH_AGENT.includes(sh.status) || !sh.current_agent_user_id) throw conflict('Handover applies only to shipments an agent has already picked up');
    const to = await t.one('SELECT da.user_id, u.full_name, u.is_active, da.availability FROM delivery_agents da JOIN users u ON u.id = da.user_id WHERE da.agent_code = ?', [toAgentCode]);
    if (!to || !to.is_active || to.availability === 'OFF_DUTY') throw badRequest('Choose an active, on-duty agent');
    if (to.user_id === sh.current_agent_user_id) throw badRequest('That agent already holds the package');
    const from = sh.current_agent_user_id;
    await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = ?, completed_at = UTC_TIMESTAMP() WHERE shipment_id = ? AND status IN ('OFFERED','ACCEPTED')", [`HANDOVER: ${reason}`.slice(0, 255), sh.id]);
    const decId = await decision(t, { shipmentId: sh.id, mode: 'HANDOVER', outcome: 'ASSIGNED', agentUserId: to.user_id, explanation: `Physical handover approved by ${actor.full_name}: ${reason}`, actorId: actor.id });
    await t.query("INSERT INTO driver_assignments (shipment_id, agent_user_id, assigned_by, status, responded_at, assigned_mode, decision_id) VALUES (?,?,?, 'ACCEPTED', UTC_TIMESTAMP(), 'HANDOVER', ?)", [sh.id, to.user_id, actor.id, decId]);
    await t.query('UPDATE shipments SET current_agent_user_id = ? WHERE id = ?', [to.user_id, sh.id]);
    await shipments.addEvent(t, sh, { to: sh.status, type: 'ASSIGNMENT', source: 'ADMIN', actorId: actor.id, description: `Package handed over to another delivery agent (${to.full_name}).` });
    for (const uid of [from, to.user_id]) await notify(t, { audience: 'AGENT', userId: uid, type: 'HANDOVER', title: `Handover · ${sh.shipment_number}`, body: uid === from ? `Hand the package to ${to.full_name}. Location sharing for this shipment stops for you.` : 'You now hold this package. Continue the delivery.', link: '/agent/' });
    await audit(t, { actor, action: 'SHIPMENT_HANDOVER', entityType: 'SHIPMENT', entityRef: sh.shipment_number, details: { from, to: to.user_id, reason } });
    t.after(() => { rt.toUser(from, 'assignment:update', { shipmentNumber: sh.shipment_number }); rt.toUser(to.user_id, 'assignment:new', { shipmentNumber: sh.shipment_number }); });
    return { ok: true };
  });
}

/** Agent goes off duty / is disabled: release offers and not-yet-picked-up accepted jobs and re-dispatch them. */
async function releaseAgent(t, agentUserId, reason) {
  const rows = await t.query(`SELECT a.id, a.shipment_id, a.status, s.status AS sh_status, s.shipment_number FROM driver_assignments a JOIN shipments s ON s.id = a.shipment_id
                               WHERE a.agent_user_id = ? AND a.status IN ('OFFERED','ACCEPTED') FOR UPDATE`, [agentUserId]);
  let released = 0;
  for (const r of rows) {
    if (!PRE_PICKUP.includes(r.sh_status) && r.sh_status !== 'DRIVER_ASSIGNED') continue; // picked up: needs a recorded handover instead
    await t.query("UPDATE driver_assignments SET status = 'CANCELLED', cancel_reason = ?, completed_at = UTC_TIMESTAMP() WHERE id = ?", [`AGENT_UNAVAILABLE: ${reason}`.slice(0, 255), r.id]);
    if (r.sh_status === 'DRIVER_ASSIGNED') {
      await t.query("UPDATE shipments SET status = 'READY_FOR_DISPATCH', current_agent_user_id = NULL WHERE id = ?", [r.shipment_id]);
      const sh = await t.one('SELECT * FROM shipments WHERE id = ?', [r.shipment_id]);
      await require('./shipments').addEvent(t, sh, { from: 'DRIVER_ASSIGNED', to: 'READY_FOR_DISPATCH', source: 'SYSTEM', customerVisible: false, description: `Agent became unavailable (${reason}); re-dispatching.` });
    } else await t.query('UPDATE shipments SET current_agent_user_id = NULL WHERE id = ? AND current_agent_user_id = ?', [r.shipment_id, agentUserId]);
    await enqueue(t, r.shipment_id, 'AGENT_UNAVAILABLE', { exclude: [agentUserId] });
    released++;
  }
  return released;
}

module.exports = { releaseAgent, enqueue, cancelJobs, processJob, tick, start, stop, kick, retry, retryAllWaiting, preview, metrics, handover, rankCandidates, recoverStuck, expireOffers, PRE_PICKUP, decision, WORKER_ID };
