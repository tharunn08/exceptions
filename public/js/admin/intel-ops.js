/* Dispatch intelligence, assignment rules, alerts, crisis simulator, copilot and reports. */
(function () {
  'use strict';
  const { esc, rupee } = ST;
  const A = window.Admin;
  const V = A.views;
  const API = '/api/admin/intel';
  const num = A.num;
  const err = (e) => ST.toast(ST.errorText(e), 'bad');
  const COMP = [['distance', 'Distance'], ['capacity', 'Free capacity'], ['urgency', 'Urgency / route'], ['performance', 'Track record'], ['cost', 'Trip cost']];

  // ---------------- Dispatch intelligence ----------------
  V.dispatch = async (el) => {
    A.setTitle('Dispatch intelligence');
    const [d, q, demo] = await Promise.all([ST.get(`${API}/dispatch`), ST.get(`${API}/dispatch/queue`), ST.get(`${API}/demo/orders`)]);
    const k = d.kpis; const cfg = d.settings;
    const state = !cfg.autoAssignEnabled ? ['Off', 'HIGH'] : (cfg.paused ? ['Paused', 'MEDIUM'] : ['Running', 'HEALTHY']);
    el.innerHTML = `
      <div class="page-tools"><div class="row" style="gap:10px"><b>Auto-dispatch</b><span class="lvl lvl-${state[1]}">${state[0]}</span><span class="note">worker ${esc(d.worker.id)} · last pass ${d.worker.lastTickAt ? ST.rel(d.worker.lastTickAt) : 'not yet'}</span></div>
        ${A.isAdmin() ? `<div class="row" style="gap:6px">${cfg.autoAssignEnabled ? `<button class="btn btn-secondary btn-sm" data-act="${cfg.paused ? 'resume' : 'pause'}">${ST.icon(cfg.paused ? 'play' : 'pause', 14)}${cfg.paused ? 'Resume' : 'Pause'}</button><button class="btn btn-secondary btn-sm" data-act="disable">Turn off</button>` : '<button class="btn btn-sm" data-act="enable">Turn on</button>'}
          <button class="btn btn-secondary btn-sm" id="run-now">Run now</button><button class="btn btn-secondary btn-sm" id="retry-all">Retry waiting (${k.waitingCapacity + k.failed})</button></div>` : ''}</div>
      <div class="kpi-grid">
        <div class="card kpi"><div class="label">Auto-assigned</div><div class="value">${num(k.autoAssigned)}</div><div class="hint">${k.autoSharePct != null ? `${k.autoSharePct}% of all assignments` : 'no assignments yet'}</div></div>
        <div class="card kpi"><div class="label">Manual / handover</div><div class="value">${num(k.manualAssigned)}</div><div class="hint">overrides need a reason</div></div>
        <div class="card kpi ${k.pending ? 'warnish' : ''}"><div class="label">In queue</div><div class="value">${num(k.pending)}</div><div class="hint">being matched</div></div>
        <div class="card kpi ${k.waitingCapacity ? 'alertish' : ''}"><div class="label">Waiting for an agent</div><div class="value">${num(k.waitingCapacity)}</div><div class="hint">${k.failed} failed</div></div>
        <div class="card kpi"><div class="label">Reassignments</div><div class="value">${num(k.reassignments)}</div><div class="hint">rejected, expired, off duty</div></div>
        <div class="card kpi"><div class="label">Free agent slots</div><div class="value">${num(k.availableCapacity)}</div><div class="hint">${k.activeAgents} on duty · ${k.overloaded} full</div></div>
        <div class="card kpi"><div class="label">Match rate</div><div class="value">${k.successRatePct != null ? `${k.successRatePct}%` : '—'}</div><div class="hint">shipments matched / seen</div></div>
        <div class="card kpi"><div class="label">Decision time</div><div class="value">${k.avgAssignMs != null ? `${k.avgAssignMs} ms` : '—'}</div><div class="hint">${k.approachingDeadline} due in 24 h</div></div>
      </div>
      <div class="split" style="margin-top:14px">
        <div class="stack">
          <section class="card"><div class="card-head"><h3>Agent load</h3><span class="small muted">offers + accepted vs capacity</span></div><div class="table-wrap"><table class="table"><thead><tr><th>Agent</th><th>Status</th><th>Load</th><th>Service areas</th><th>Auto</th>${A.isAdmin() ? '<th></th>' : ''}</tr></thead>
            <tbody>${d.agents.map((a) => `<tr><td><b>${esc(a.full_name)}</b>${A.demoTag(a.is_demo)}<div class="small muted">${esc(a.agent_code)} · ${esc(ST.human(a.vehicle_type))}</div></td><td>${ST.badge(a.availability)}</td>
              <td style="min-width:120px"><div class="row between small"><span>${a.load} / ${a.max_active_shipments}</span><span class="muted">${a.utilisationPct ?? 0}%</span></div><div class="bar"><i style="width:${Math.min(100, a.utilisationPct || 0)}%;${(a.utilisationPct || 0) >= 100 ? 'background:var(--bad)' : ''}"></i></div></td>
              <td class="small mono">${esc(a.areas || 'none')}</td><td>${a.auto_dispatch_enabled ? 'On' : '<span class="muted">Off</span>'}</td>${A.isAdmin() ? `<td><button class="btn btn-ghost btn-sm" data-agent="${esc(a.agent_code)}">Edit</button></td>` : ''}</tr>`).join('')}</tbody></table></div></section>
          <section class="card"><div class="card-head"><h3>Queue</h3><span class="small muted">${q.items.length} open job(s)</span></div><div class="table-wrap"><table class="table"><thead><tr><th>Shipment</th><th>Why queued</th><th>State</th><th class="num">Tries</th><th>Last result</th>${A.isAdmin() ? '<th></th>' : ''}</tr></thead>
            <tbody>${q.items.map((j) => `<tr><td><a class="mono" href="#/shipments/${esc(j.shipment_number)}">${esc(j.shipment_number)}</a>${A.demoTag(j.is_demo)}<div class="small muted">${esc(j.dest_city)} ${esc(j.dest_pincode)} · ${esc(j.shipment_priority.toLowerCase())}</div></td><td class="small">${esc(ST.human(j.reason))}</td>
              <td><span class="lvl lvl-${j.status === 'FAILED' ? 'CRITICAL' : (j.status === 'WAITING_CAPACITY' ? 'HIGH' : 'LOW')}">${esc(ST.human(j.status))}</span><div class="small muted">next ${ST.rel(j.next_run_at)}</div></td><td class="num">${j.attempts}/${j.max_attempts}</td>
              <td class="small" style="max-width:320px">${esc((j.last_error || '').slice(0, 160))}</td>${A.isAdmin() ? `<td>${['FAILED', 'WAITING_CAPACITY'].includes(j.status) ? `<button class="btn btn-ghost btn-sm" data-retry="${j.id}">Retry</button>` : ''}</td>` : ''}</tr>`).join('') || '<tr><td colspan="6" class="muted">Queue is empty.</td></tr>'}</tbody></table></div></section>
        </div>
        <div class="stack">
          <section class="card"><div class="card-head"><h3>Live decisions</h3><span class="small muted" id="live-n"></span></div><div class="card-body" style="max-height:520px;overflow:auto"><ul class="feed" id="feed">${d.recent.map((r) => feedItem({ shipmentNumber: r.shipment_number, agent: r.agent, agentCode: r.agent_code, mode: r.mode, outcome: r.outcome, explanation: r.explanation, at: r.created_at, actor: r.actor })).join('') || '<li class="muted">No decisions yet.</li>'}</ul></div></section>
          ${d.deadline.length ? `<section class="card"><div class="card-head"><h3>Due within 24 hours</h3></div><div class="table-wrap"><table class="table"><tbody>${d.deadline.slice(0, 10).map((s) => `<tr><td><a class="mono" href="#/shipments/${esc(s.shipment_number)}">${esc(s.shipment_number)}</a></td><td>${ST.badge(s.status)}</td><td class="small">${ST.rel(s.promised_by)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
          ${A.isAdmin() ? `<section class="card card-pad"><b>Load test with demo orders</b><p class="small muted" style="margin:4px 0 8px">Creates labelled demo orders across Bengaluru PIN codes to exercise the dispatcher. They reserve stock until you remove them and are excluded from forecasts.</p>
            <div class="inline-form"><div class="field"><label for="f-n">Orders</label><input id="f-n" type="number" min="1" max="500" value="100" class="small-input"></div><button class="btn btn-sm btn-secondary" id="demo-go" ${demo.job.running ? 'disabled' : ''}>Create</button><button class="btn btn-sm btn-ghost" id="demo-clean" ${demo.liveDemoOrders ? '' : 'disabled'}>Remove demo orders (${demo.liveDemoOrders})</button></div>
            <div id="demo-status" class="small muted" style="margin-top:8px">${demoText(demo)}</div></section>` : ''}
        </div></div>`;
    el.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`${API}/dispatch/${b.dataset.act}`)).then(() => A.refresh()).catch(err)));
    const rn = el.querySelector('#run-now'); if (rn) rn.addEventListener('click', () => ST.busy(rn, () => ST.post(`${API}/dispatch/run-now`)).then(() => A.refresh()).catch(err));
    const ra = el.querySelector('#retry-all'); if (ra) ra.addEventListener('click', () => ST.busy(ra, () => ST.post(`${API}/dispatch/retry-waiting`)).then((r) => { ST.toast(`${r.requeued} job(s) requeued`, 'ok'); setTimeout(A.refresh, 800); }).catch(err));
    el.querySelectorAll('[data-retry]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`${API}/dispatch/jobs/${b.dataset.retry}/retry`)).then(() => setTimeout(A.refresh, 600)).catch(err)));
    el.querySelectorAll('[data-agent]').forEach((b) => b.addEventListener('click', () => editAgent(d.agents.find((a) => a.agent_code === b.dataset.agent))));
    const feed = el.querySelector('#feed'); let liveN = 0;
    A.onDispatch = (p) => { if (!document.body.contains(feed)) return; liveN += 1; el.querySelector('#live-n').textContent = `${liveN} new`; feed.insertAdjacentHTML('afterbegin', feedItem({ ...p, outcome: 'ASSIGNED' })); };
    const dg = el.querySelector('#demo-go');
    if (dg) {
      const poll = async () => {
        const s = await ST.get(`${API}/demo/orders`).catch(() => null);
        const box = el.querySelector('#demo-status'); if (!s || !box) return;
        box.innerHTML = demoText(s);
        if (s.job.running) setTimeout(poll, 1500); else { dg.disabled = false; A.refresh(); }
      };
      dg.addEventListener('click', async () => {
        const n = Number(el.querySelector('#f-n').value);
        if (!(await ST.confirm('Create demo orders', `Create ${n} demo orders? They reserve real stock until removed.`, 'Create'))) return;
        try { dg.disabled = true; await ST.post(`${API}/demo/orders`, { count: n }); poll(); } catch (e) { dg.disabled = false; err(e); }
      });
      if (demo.job.running) poll();
      el.querySelector('#demo-clean').addEventListener('click', async (e) => {
        if (!(await ST.confirm('Remove demo orders', 'Cancel every open demo order and release its reserved stock?', 'Remove', 'btn-danger'))) return;
        ST.busy(e.target, () => ST.post(`${API}/demo/orders/cleanup`)).then((r) => { ST.toast(`${r.cancelled} demo shipment(s) cancelled`, 'ok'); A.refresh(); }).catch(err);
      });
    }
  };
  function demoText(s) {
    const j = s.job;
    if (j.running) return `Creating… ${j.created + j.failed} / ${j.total}<div class="progress-line" style="margin-top:4px"><i style="width:${Math.round(((j.created + j.failed) / j.total) * 100)}%"></i></div>`;
    return `${s.liveDemoOrders} open demo order(s); ${s.autoAssigned} auto-assigned so far.${j.finishedAt ? ` Last batch: ${j.created} created${j.failed ? `, ${j.failed} failed (${esc(j.errors.slice(-1)[0] || '')})` : ''} in ${(j.durationMs / 1000).toFixed(1)} s.` : ''}`;
  }
  function feedItem(p) {
    const ok = p.outcome === 'ASSIGNED';
    return `<li><div class="row between"><span><a class="mono" href="#/shipments/${esc(p.shipmentNumber)}">${esc(p.shipmentNumber)}</a> ${ok ? `→ <b>${esc(p.agent || '')}</b>` : `<span class="lvl lvl-${p.outcome === 'NO_ELIGIBLE' ? 'HIGH' : 'LOW'}">${esc(ST.human(p.outcome))}</span>`}</span><span class="small muted">${esc(ST.human(p.mode))} · ${ST.rel(p.at)}</span></div>
      <div class="small muted">${esc((p.explanation || '').slice(0, 260))}${p.actor ? ` — ${esc(p.actor)}` : ''}</div></li>`;
  }
  function editAgent(a) {
    ST.modal({ title: `${a.full_name} · ${a.agent_code}`, submitLabel: 'Save',
      body: `<div class="form-grid">${ST.field('maxActive', 'Capacity (open jobs)', `<input type="number" min="0" max="50" name="maxActive" id="f-maxActive" value="${a.max_active_shipments}">`)}
        ${ST.field('availability', 'Status', `<select name="availability" id="f-availability">${['AVAILABLE', 'BUSY', 'OFF_DUTY'].map((s) => `<option value="${s}" ${a.availability === s ? 'selected' : ''}>${ST.human(s)}</option>`).join('')}</select>`)}</div>
        ${ST.field('areas', 'Service areas (PIN prefixes, comma separated)', `<input name="areas" id="f-areas" value="${esc(a.areas || '')}" placeholder="e.g. 560, 5621">`)}
        <label class="check"><input type="checkbox" name="auto" ${a.auto_dispatch_enabled ? 'checked' : ''}> Receives automatic assignments</label>
        ${ST.field('reason', 'Note (shown in the audit log)', '<input name="reason" id="f-reason">')}<p class="note">Setting an agent off duty withdraws offers and not-yet-picked-up jobs and re-dispatches them. Picked-up parcels need a recorded handover.</p>`,
      onSubmit: async (fd) => {
        const r = await ST.api('PATCH', `${API}/agents/${encodeURIComponent(a.agent_code)}`, { maxActive: Number(fd.get('maxActive')), availability: fd.get('availability'), autoDispatch: fd.get('auto') === 'on', areas: String(fd.get('areas') || '').split(',').map((x) => x.trim()).filter(Boolean), reason: fd.get('reason') || undefined });
        ST.toast(r.released ? `Saved · ${r.released} job(s) re-dispatched` : 'Saved', 'ok'); A.refresh();
      } });
  }

  // ---------------- Assignment rules & settings ----------------
  V['dispatch-rules'] = async (el) => {
    A.setTitle('Assignment rules');
    const s = await ST.get(`${API}/settings`);
    const d = s.dispatch; const inv = s.inventory; const ro = A.isAdmin() ? '' : 'disabled';
    el.innerHTML = `<div class="grid grid-2" style="align-items:start">
      <section class="card card-pad"><b>How an agent is chosen</b>
        <ol class="small" style="padding-left:18px;margin:8px 0 12px"><li>Only agents who are active, on duty, accept automatic jobs, have a free slot, cover the PIN code and can carry the weight are considered.</li><li>Each candidate gets 0–100 per factor below; the weighted total decides. Ties go to the agent with fewer open jobs.</li><li>The offer expires if not accepted in time and moves to the next best agent.</li></ol>
        <form id="wf" novalidate><div class="form-grid">${COMP.map(([key, label]) => ST.field(`w-${key}`, `${label} weight`, `<input type="number" min="0" max="100" name="${key}" id="f-w-${key}" value="${d.weights[key]}" ${ro}>`)).join('')}
          ${ST.field('acceptanceTimeoutMinutes', 'Offer expires after (min)', `<input type="number" min="1" max="240" name="acceptanceTimeoutMinutes" id="f-acceptanceTimeoutMinutes" value="${d.acceptanceTimeoutMinutes}" ${ro}>`)}
          ${ST.field('maxAttempts', 'Retries before failing a job', `<input type="number" min="1" max="20" name="maxAttempts" id="f-maxAttempts" value="${d.maxAttempts}" ${ro}>`)}
          ${ST.field('retryBackoffSeconds', 'Recheck when no agent (sec)', `<input type="number" min="5" max="3600" name="retryBackoffSeconds" id="f-retryBackoffSeconds" value="${d.retryBackoffSeconds}" ${ro}>`)}
          ${ST.field('batchSize', 'Jobs per worker pass', `<input type="number" min="1" max="100" name="batchSize" id="f-batchSize" value="${d.batchSize}" ${ro}>`)}</div>
          <p class="note">Weights are starting assumptions, not proven optimal values. Change them and watch the match rate and reassignments on Dispatch intelligence.</p>
          ${A.isAdmin() ? '<button class="btn btn-sm">Save dispatch rules</button>' : ''}</form></section>
      <section class="card card-pad"><b>Inventory settings</b>
        <form id="if" novalidate style="margin-top:8px"><div class="form-grid">
          ${['A', 'B', 'C', 'DEFAULT'].map((c) => ST.field(`sl-${c}`, `Service level ${c === 'DEFAULT' ? '(unclassified)' : `class ${c}`} %`, `<input type="number" min="50" max="99.9" step="0.1" name="sl-${c}" id="f-sl-${c}" value="${(inv.serviceLevel[c] * 100).toFixed(1)}" ${ro}>`)).join('')}
          ${ST.field('reviewPeriodDays', 'Review period (days)', `<input type="number" min="1" max="60" name="reviewPeriodDays" id="f-reviewPeriodDays" value="${inv.reviewPeriodDays}" ${ro}>`)}
          ${ST.field('fallbackSafetyDays', 'Fallback safety stock (days of demand)', `<input type="number" min="0" max="60" name="fallbackSafetyDays" id="f-fallbackSafetyDays" value="${inv.fallbackSafetyDays}" ${ro}>`)}
          ${ST.field('overstockCoverageDays', 'Overstock above (days of cover)', `<input type="number" min="15" max="365" name="overstockCoverageDays" id="f-overstockCoverageDays" value="${inv.overstockCoverageDays}" ${ro}>`)}
          ${ST.field('slowMovingDays', 'Slow-moving after (days without sale)', `<input type="number" min="7" max="180" name="slowMovingDays" id="f-slowMovingDays" value="${inv.slowMovingDays}" ${ro}>`)}
          ${ST.field('budget', 'Monthly purchasing budget (₹)', `<input type="number" min="0" name="budget" id="f-budget" value="${inv.monthlyBudgetPaise / 100}" ${ro}>`)}
          ${ST.field('forecastRefreshMinutes', 'Refresh forecast every (min)', `<input type="number" min="30" max="1440" name="forecastRefreshMinutes" id="f-forecastRefreshMinutes" value="${inv.forecastRefreshMinutes}" ${ro}>`)}</div>
          ${A.isAdmin() ? '<button class="btn btn-sm">Save inventory settings</button>' : ''}</form></section></div>`;
    const wf = el.querySelector('#wf');
    wf.addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(wf);
      const body = { weights: Object.fromEntries(COMP.map(([k]) => [k, Number(fd.get(k))])) };
      ['acceptanceTimeoutMinutes', 'maxAttempts', 'retryBackoffSeconds', 'batchSize'].forEach((k) => { body[k] = Number(fd.get(k)); });
      try { await ST.busy(wf.querySelector('button'), () => ST.api('PATCH', `${API}/settings/dispatch`, body)); ST.toast('Dispatch rules saved', 'ok'); } catch (ex) { err(ex); }
    });
    const iff = el.querySelector('#if');
    iff.addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(iff);
      const body = { serviceLevel: Object.fromEntries(['A', 'B', 'C', 'DEFAULT'].map((c) => [c, Number(fd.get(`sl-${c}`)) / 100])) };
      ['reviewPeriodDays', 'fallbackSafetyDays', 'overstockCoverageDays', 'slowMovingDays', 'forecastRefreshMinutes'].forEach((k) => { body[k] = Number(fd.get(k)); });
      body.monthlyBudgetPaise = Math.round(Number(fd.get('budget')) * 100);
      try { await ST.busy(iff.querySelector('button'), () => ST.api('PATCH', `${API}/settings/inventory`, body)); ST.toast('Saved; risk is being recalculated', 'ok'); } catch (ex) { err(ex); }
    });
  };

  // ---------------- Alerts ----------------
  V.alerts = async (el) => {
    A.setTitle('Alerts');
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const cat = q.get('category') || ''; const st = q.get('status') || '';
    const r = await ST.get(`${API}/alerts?${new URLSearchParams({ ...(cat ? { category: cat } : {}), ...(st ? { status: st } : {}) })}`);
    const link = (c, s) => `#/alerts?${new URLSearchParams({ ...(c ? { category: c } : {}), ...(s ? { status: s } : {}) })}`;
    el.innerHTML = `<div class="page-tools"><div class="tabs" style="margin:0;border:0">${[['', 'All'], ['INVENTORY', 'Inventory'], ['SUPPLIER', 'Suppliers'], ['PROCUREMENT', 'Purchasing'], ['DISPATCH', 'Dispatch']].map(([c, l]) => `<a href="${link(c, st)}" class="${cat === c ? 'on' : ''}">${l}</a>`).join('')}</div>
        <div class="seg-ctl">${[['', 'Open'], ['RESOLVED', 'Resolved']].map(([s, l]) => `<button data-st="${s}" class="${st === s ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <p class="note">Repeat detections of the same problem are grouped into one alert (see the count) instead of piling up.</p>
      ${r.items.length ? `<section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Severity</th><th>Alert</th><th>Suggested action</th><th class="num">Seen</th><th>Last</th><th>Status</th><th></th></tr></thead>
        <tbody>${r.items.map((a) => `<tr><td>${A.lvl(a.severity)}</td><td><b>${a.link ? `<a href="${esc(a.link)}">${esc(a.title)}</a>` : esc(a.title)}</b><div class="small muted">${esc(a.message)}</div></td><td class="small">${esc(a.recommended_action || '')}</td>
          <td class="num">${a.occurrences}×</td><td class="small">${ST.rel(a.last_seen)}</td><td class="small">${esc(ST.human(a.status))}${a.acknowledged_by_name ? `<div class="muted">${esc(a.acknowledged_by_name)}</div>` : ''}</td>
          <td>${a.status !== 'RESOLVED' ? `<div class="row" style="gap:6px;flex-wrap:nowrap">${a.status === 'OPEN' ? `<button class="btn btn-ghost btn-sm" data-ack="${a.id}">Acknowledge</button>` : ''}<button class="btn btn-secondary btn-sm" data-res="${a.id}">Resolve</button></div>` : ''}</td></tr>`).join('')}</tbody></table></div></section>`
        : `<div class="card">${ST.emptyState('check', 'No alerts', 'Nothing needs attention here.')}</div>`}`;
    el.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', () => A.go(link(cat, b.dataset.st))));
    el.querySelectorAll('[data-ack],[data-res]').forEach((b) => b.addEventListener('click', () => ST.busy(b, () => ST.post(`${API}/alerts/${b.dataset.ack || b.dataset.res}/${b.dataset.ack ? 'ack' : 'resolve'}`)).then(() => A.refresh()).catch(err)));
  };

  // ---------------- Crisis simulator ----------------
  V.simulator = async (el) => {
    A.setTitle('Crisis simulator');
    const [sup, saved, cats] = await Promise.all([ST.get(`${API}/suppliers`), ST.get(`${API}/simulations`), ST.get('/api/categories')]);
    el.innerHTML = `<div class="alert alert-info" style="margin-bottom:14px"><div>Runs on a copy of today's stock, forecasts, open orders and agents. Nothing you try here changes real inventory, orders or assignments.</div></div>
      <div class="split" style="grid-template-columns:minmax(0,1fr) minmax(0,2fr)">
        <section class="card card-pad"><b>Scenario</b><form id="sf" novalidate style="margin-top:10px">
          <div class="form-grid">${ST.field('demandPct', 'Demand change %', '<input type="number" name="demandPct" id="f-demandPct" value="50" min="-90" max="500">')}
          ${ST.field('categoryId', 'Only for category', `<select name="categoryId" id="f-categoryId"><option value="">All products</option>${cats.categories.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>`)}
          ${ST.field('supplierDelayDays', 'Supplier delay (days)', '<input type="number" name="supplierDelayDays" id="f-supplierDelayDays" value="0" min="0" max="60">')}
          ${ST.field('agentsOffDuty', 'Agents unavailable', '<input type="number" name="agentsOffDuty" id="f-agentsOffDuty" value="0" min="0" max="100">')}
          ${ST.field('orderSurgePct', 'Extra orders %', '<input type="number" name="orderSurgePct" id="f-orderSurgePct" value="0" min="0" max="1000">')}
          ${ST.field('turnsPerDay', 'Deliveries per slot per day', '<input type="number" name="turnsPerDay" id="f-turnsPerDay" value="3" min="1" max="12">')}</div>
          <label>Delay applies to</label><div class="stack small" style="margin-bottom:10px">${sup.items.map((s) => `<label class="check" style="margin:0"><input type="checkbox" name="delayed" value="${s.id}"> ${esc(s.name)}</label>`).join('')}<span class="note">None ticked = all suppliers</span></div>
          <label>Suppliers unavailable</label><div class="stack small">${sup.items.map((s) => `<label class="check" style="margin:0"><input type="checkbox" name="unavail" value="${s.id}"> ${esc(s.name)}</label>`).join('')}</div>
          <div class="row" style="margin-top:12px;gap:8px"><button class="btn btn-sm">Run scenario</button><button type="button" class="btn btn-sm btn-secondary" id="save" disabled>Save…</button></div></form>
          ${saved.items.length ? `<div class="divider"></div><b class="small">Saved scenarios</b><ul class="feed">${saved.items.map((x) => `<li><a href="#" data-load="${x.id}">${esc(x.name)}</a> <span class="small muted">${ST.rel(x.created_at)} · ${x.at_risk} at risk</span></li>`).join('')}</ul>` : ''}</section>
        <section id="out"><div class="card">${ST.emptyState('flask', 'Set up a scenario', 'For example: demand +80% for audio, main supplier 7 days late, two agents off sick.')}</div></section></div>`;
    const form = el.querySelector('#sf'); let last = null;
    const inputs = () => { const fd = new FormData(form); return { demandPct: Number(fd.get('demandPct')), categoryId: fd.get('categoryId') ? Number(fd.get('categoryId')) : null, supplierDelayDays: Number(fd.get('supplierDelayDays')), agentsOffDuty: Number(fd.get('agentsOffDuty')), orderSurgePct: Number(fd.get('orderSurgePct')), turnsPerDay: Number(fd.get('turnsPerDay')), delayedSupplierIds: fd.getAll('delayed').map(Number), unavailableSupplierIds: fd.getAll('unavail').map(Number) }; };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try { last = await ST.busy(form.querySelector('button'), () => ST.post(`${API}/simulate`, inputs())); renderSim(el.querySelector('#out'), last); el.querySelector('#save').disabled = false; } catch (ex) { err(ex); }
    });
    el.querySelector('#save').addEventListener('click', () => ST.modal({ title: 'Save scenario', submitLabel: 'Save', body: ST.field('name', 'Name', '<input name="name" id="f-name" required placeholder="e.g. Diwali week, Apex 5 days late">'),
      onSubmit: async (fd) => { await ST.post(`${API}/simulations`, { name: fd.get('name'), inputs: inputs() }); ST.toast('Saved', 'ok'); A.refresh(); } }));
    el.querySelectorAll('[data-load]').forEach((a) => a.addEventListener('click', async (e) => { e.preventDefault(); const s = await ST.get(`${API}/simulations/${a.dataset.load}`); renderSim(el.querySelector('#out'), s.results); }));
  };
  function renderSim(host, r) {
    const b = r.baseline; const s = r.scenario; const d = r.dispatch;
    const row = (label, x, y, fmt = (v) => num(v), worseIfHigher = true) => { const diff = y - x; return `<tr><td>${label}</td><td class="num">${fmt(x)}</td><td class="num"><b>${fmt(y)}</b></td><td class="num ${diff === 0 ? '' : ((diff > 0) === worseIfHigher ? 'delta-up' : 'delta-down')}">${diff === 0 ? '–' : `${diff > 0 ? '+' : ''}${fmt(diff)}`}</td></tr>`; };
    host.innerHTML = `<section class="card"><div class="card-head"><h3>Result</h3><span class="small muted">${ST.dt(r.generatedAt)}</span></div>
        <div class="table-wrap"><table class="table"><thead><tr><th></th><th class="num">Today</th><th class="num">Scenario</th><th class="num">Change</th></tr></thead><tbody>
        ${row('Products critical or high risk', b.atRisk, s.atRisk)}${row('Units short before restock', b.shortageUnits, s.shortageUnits)}${row('Sales at risk', b.lostSalesPaise, s.lostSalesPaise, rupee)}${row('Reorder spend needed', b.reorderSpendPaise, s.reorderSpendPaise, rupee)}
        ${row('Orders per day', d.baseline.ordersPerDay, d.scenario.ordersPerDay, (v) => num(v, 1))}${row('Delivery capacity per day', d.baseline.dailyCapacity, d.scenario.dailyCapacity, (v) => num(v), false)}${row('Orders left over per day', d.baseline.backlogPerDay, d.scenario.backlogPerDay)}</tbody></table></div>
        <div class="card-body"><b class="small">Recommended preparation</b><ul class="actions-list">${r.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
        <p class="note">Assumptions: ${num(d.assumptions.unitsPerOrder, 2)} units per order (from real orders, 1 if none), ${d.assumptions.turnsPerDay} deliveries per agent slot per day, ${esc(d.assumptions.note)}</p></div></section>
      <section class="card" style="margin-top:14px"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Today</th><th>Scenario</th><th>Runs out</th><th class="num">Shortfall</th><th>Order from</th></tr></thead>
        <tbody>${r.products.sort((x, y) => (y.changed - x.changed) || (y.scenario.score - x.scenario.score)).map((p) => `<tr><td>${esc(p.name)}</td><td>${A.lvl(p.baseline.level)}</td><td>${A.lvl(p.scenario.level)}${p.scenario.noSupplier ? '<div class="small" style="color:var(--bad)">no supplier left</div>' : ''}</td>
          <td class="small">${esc(p.baseline.depletionDate || '—')} → <b>${esc(p.scenario.depletionDate || '—')}</b></td><td class="num">${num(p.scenario.shortageQty)}</td><td class="small">${esc(p.scenario.supplier || '—')}${p.scenario.expedite ? ' · expedite' : ''}</td></tr>`).join('')}</tbody></table></div></section>`;
  }

  // ---------------- Copilot ----------------
  const history = [];
  V.copilot = async (el) => {
    A.setTitle('Inventory copilot');
    el.innerHTML = `<div class="split" style="grid-template-columns:minmax(0,2fr) minmax(0,1fr)">
      <section class="card card-pad"><div class="copilot-log" id="log">${history.join('') || '<p class="muted small">Ask about stock-outs, what to reorder, suppliers, forecasts, overstock or dispatch.</p>'}</div>
        <form id="qf" class="row" style="margin-top:12px;gap:8px;flex-wrap:nowrap"><input name="q" id="f-q" placeholder="e.g. Why is the speaker critical?" autocomplete="off" maxlength="300"><button class="btn">Ask</button></form>
        <div class="suggest" id="sug" style="margin-top:10px"></div></section>
      <section class="card card-pad"><b>About this assistant</b><p class="small muted" style="margin:6px 0 0">It is rule-based, not an AI model: it recognises a fixed set of questions and answers them from your stock, forecast, purchase order, supplier and dispatch records. It can suggest a draft purchase order, but only an admin can create one, and drafts still need approval.</p></section></div>`;
    const log = el.querySelector('#log');
    const ask = async (question) => {
      const qHtml = `<div class="cp-q">${esc(question)}</div>`;
      if (!history.length) log.innerHTML = '';
      history.push(qHtml); log.insertAdjacentHTML('beforeend', qHtml);
      try {
        const r = await ST.post(`${API}/copilot`, { question });
        const html = `<div class="cp-a">${r.answer.map((l) => `<p>${esc(l)}</p>`).join('')}
          ${r.table ? `<div class="table-wrap"><table class="table"><thead><tr>${r.table.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${r.table.rows.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
          ${(r.proposals || []).length && A.isAdmin() ? `<div class="row" style="gap:6px;margin-top:8px">${r.proposals.map((p) => `<button class="btn btn-sm btn-secondary" data-prop="${p.recommendationId}">${esc(p.label)}</button>`).join('')}</div>` : ''}
          ${r.suggestions ? `<div class="suggest" style="margin-top:6px">${r.suggestions.map((s) => `<button data-s="${esc(s)}">${esc(s)}</button>`).join('')}</div>` : ''}
          <div class="cp-src">${r.sources && r.sources.length ? `From: ${esc(r.sources.join(', '))} · ` : ''}rule-based answer</div></div>`;
        history.push(html); log.insertAdjacentHTML('beforeend', html);
      } catch (e) { log.insertAdjacentHTML('beforeend', `<div class="cp-a">${esc(ST.errorText(e))}</div>`); }
      log.scrollTop = log.scrollHeight;
    };
    el.querySelector('#qf').addEventListener('submit', (e) => { e.preventDefault(); const i = el.querySelector('#f-q'); if (i.value.trim()) { ask(i.value.trim()); i.value = ''; } });
    el.querySelector('#sug').innerHTML = ['Which products will run out soon?', 'What should I reorder this week?', 'Which supplier is most reliable?', 'Forecast for Wireless Mouse', 'Any overstock or dead stock?', 'How is dispatch doing?'].map((s) => `<button data-s="${esc(s)}">${esc(s)}</button>`).join('');
    el.addEventListener('click', async (e) => {
      const s = e.target.closest('[data-s]'); if (s) return ask(s.dataset.s);
      const p = e.target.closest('[data-prop]');
      if (p && await ST.confirm('Create draft purchase order', `${p.textContent}. It will be a draft: nothing is ordered until it is approved.`, 'Create draft')) {
        try { const r = await ST.post(`${API}/recommendations/${p.dataset.prop}/convert`, { source: 'COPILOT' }); ST.toast(`Draft ${r.poNumber} created`, 'ok'); p.disabled = true; } catch (ex) { err(ex); }
      }
      return null;
    });
  };

  // ---------------- Reports ----------------
  V.reports = async (el) => {
    A.setTitle('Reports');
    const rows = [['stock-risk', 'Stock & risk', 'Current position, forecast, safety stock, reorder point and risk for every product.'], ['inventory-ledger', 'Inventory ledger', 'Every stock movement with before/after quantities, reference and who made it (latest 5,000).', 'ledger'],
      ['purchase-orders', 'Purchase orders', 'All purchase orders with status, supplier, value and dates.'], ['suppliers', 'Supplier scorecard', 'Lead time, on-time, OTIF, fill rate, damage rate and reliability score.'],
      ['forecast-accuracy', 'Forecast accuracy', 'Backtest error of every method for every product, including the baseline.'], ['dispatch-decisions', 'Dispatch decisions', 'Every automatic and manual assignment with its explanation (latest 5,000).']];
    el.innerHTML = `<section class="card"><div class="table-wrap"><table class="table"><tbody>${rows.map(([id, name, text, file]) => `<tr><td><b>${esc(name)}</b><div class="small muted">${esc(text)}</div></td><td style="width:140px"><a class="btn btn-secondary btn-sm" href="${API}/reports/${file || id}.csv">${ST.icon('file', 14)}Download CSV</a></td></tr>`).join('')}
      <tr><td><b>Shipments</b><div class="small muted">Shipment report from Checkpoint 1 (filters on the Shipments screen).</div></td><td><a class="btn btn-secondary btn-sm" href="/api/admin/reports/shipments.csv">${ST.icon('file', 14)}Download CSV</a></td></tr></tbody></table></div></section>`;
  };
})();
