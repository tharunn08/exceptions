/* Inventory & supply screens: intelligence, stock-outs, replenishment, forecasting, accuracy, suppliers,
   purchase orders, reconciliation, ABC/XYZ, overstock. Every figure is read from the API. */
(function () {
  'use strict';
  const { esc, rupee } = ST;
  const A = window.Admin;
  const V = A.views;
  const API = '/api/admin/intel';
  const num = A.num;
  const go = (root) => root.querySelectorAll('[data-go]').forEach((r) => r.addEventListener('click', (e) => { if (!e.target.closest('a,button')) A.go(r.dataset.go); }));
  const isoDay = (d) => (d ? String(d).slice(0, 10) : '—');
  const dataNote = (sources) => {
    const src = (sources || []).map((s) => s.source);
    if (!src.length) return '<span class="note">No demand history recorded yet.</span>';
    if (src.includes('ACTUAL') && src.includes('DEMO')) return '<span class="note demo">Demand history mixes real orders with labelled demonstration data.</span>';
    if (src.includes('DEMO')) return '<span class="note demo">Demand history is demonstration data (180 days, generated for this demo) — not real sales.</span>';
    return '<span class="note">Demand history comes from real orders.</span>';
  };
  const lineStyle = (color, extra = {}) => ({ borderColor: color, backgroundColor: color, pointRadius: 0, borderWidth: 1.6, tension: 0.15, ...extra });

  // ---------------- Inventory intelligence ----------------
  V['inventory-intel'] = async (el, id) => {
    if (id) return productDetail(el, Number(id));
    A.setTitle('Inventory intelligence');
    const [ov, risk] = await Promise.all([ST.get(`${API}/overview`), ST.get(`${API}/risk`)]);
    const s = ov.stock;
    el.innerHTML = `
      <div class="page-tools"><div>${dataNote(ov.dataSources)}<div class="note">Last forecast run: ${ov.lastForecast ? `${ST.dt(ov.lastForecast.finished_at || ov.lastForecast.started_at)} (${esc(ov.lastForecast.status.toLowerCase())})` : 'never'}</div></div>
        <div class="row" style="gap:8px">${A.isAdmin() ? '<button class="btn btn-secondary btn-sm" id="run-fc">Run forecast now</button><button class="btn btn-secondary btn-sm" id="recalc">Recalculate risk</button>' : ''}<a class="btn btn-secondary btn-sm" href="${API}/reports/stock-risk.csv">Export CSV</a></div></div>
      <div class="kpi-grid">
        <div class="card kpi"><div class="label">On hand</div><div class="value">${num(s.onHandUnits)}</div><div class="hint">${num(s.reservedUnits)} reserved for orders</div></div>
        <div class="card kpi"><div class="label">Available to sell</div><div class="value">${num(s.availableUnits)}</div><div class="hint">on hand − reserved</div></div>
        <div class="card kpi"><div class="label">Quarantined</div><div class="value">${num(s.quarantinedUnits)}</div><div class="hint">damaged, not sellable</div></div>
        <div class="card kpi"><div class="label">Stock value at cost</div><div class="value">${rupee(s.valueAtCostPaise)}</div><div class="hint">${rupee(s.excessValuePaise)} above target</div></div>
        <div class="card kpi ${s.lostSalesRiskPaise ? 'alertish' : ''}"><div class="label">Sales at risk</div><div class="value">${rupee(s.lostSalesRiskPaise)}</div><div class="hint">forecast shortfall × price</div></div>
        <div class="card kpi"><div class="label">Need action</div><div class="value">${(ov.risk.CRITICAL || 0) + (ov.risk.HIGH || 0)}</div><div class="hint">${ov.risk.CRITICAL || 0} critical · ${ov.risk.HIGH || 0} high</div></div>
      </div>
      <section class="card" style="margin-top:14px"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Risk</th><th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th class="num">Incoming</th><th class="num">Demand/day</th><th class="num">Cover</th><th>Runs out</th><th class="num">Reorder pt</th><th class="num">Safety</th><th>Class</th></tr></thead>
      <tbody>${risk.items.map((r) => `<tr class="clickable" data-go="#/inventory-intel/${r.id}"><td><b>${esc(r.name)}</b><div class="small muted mono">${esc(r.sku)}</div></td><td>${A.lvl(r.risk_level)}</td>
        <td class="num">${num(r.onHand)}</td><td class="num">${num(r.reserved)}</td><td class="num"><b>${num(r.available)}</b></td><td class="num">${num(r.incoming)}</td><td class="num">${num(r.forecastDaily, 1)}</td>
        <td class="num">${r.coverageDays != null ? `${num(r.coverageDays)} d` : '—'}</td><td>${r.depletionDate ? esc(r.depletionDate) : '<span class="muted">not in 90 d</span>'}</td><td class="num">${num(r.reorderPoint)}</td><td class="num">${num(r.safetyStock)}</td><td class="mono">${esc(r.abc || '–')}${esc(r.xyz || '')}</td></tr>`).join('')}</tbody></table></div></section>`;
    go(el);
    const rf = el.querySelector('#run-fc'); if (rf) rf.addEventListener('click', () => ST.busy(rf, async () => { const r = await ST.post(`${API}/forecasts/run`); ST.toast(`Forecast updated for ${r.products} products`, 'ok'); A.refresh(); }).catch((e) => ST.toast(ST.errorText(e), 'bad')));
    const rc = el.querySelector('#recalc'); if (rc) rc.addEventListener('click', () => ST.busy(rc, async () => { await ST.post(`${API}/risk/recompute`); ST.toast('Risk recalculated', 'ok'); A.refresh(); }).catch((e) => ST.toast(ST.errorText(e), 'bad')));
  };

  async function productDetail(el, id) {
    const d = await ST.get(`${API}/risk/${id}`);
    const p = d.product; const r = d.risk || {}; const f = d.forecast; const rec = d.recommendation;
    A.setTitle(p.name);
    el.innerHTML = `
      <div class="page-tools"><div><a href="#/inventory-intel" class="small">← Inventory intelligence</a><h2>${esc(p.name)} ${A.lvl(r.level)}</h2><div class="sub mono">${esc(p.sku)} · barcode ${esc(p.barcode || '—')} · ${esc(p.category)}${p.launched_on ? ` · launched ${esc(p.launched_on)}` : ''}</div></div>
        ${A.isAdmin() ? '<div class="row" style="gap:8px"><button class="btn btn-secondary btn-sm" id="loss">Record damage / loss</button><button class="btn btn-secondary btn-sm" id="quar">Quarantine…</button><a class="btn btn-secondary btn-sm" href="#/reconciliation">Count stock</a></div>' : ''}</div>
      <div class="split">
        <div class="stack">
          <section class="card card-pad"><b>Why ${esc(ST.human(r.level || 'not scored').toLowerCase())}</b><ul class="reasons">${(r.reasons || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
            ${(r.actions || []).length ? `<ul class="actions-list">${r.actions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</section>
          <section class="card"><div class="card-head"><h3>Projected stock</h3><span class="small muted">forecast demand, open POs on expected dates</span></div><div class="card-body"><div class="chart-box"><canvas id="c-proj"></canvas></div></div></section>
          <section class="card"><div class="card-head"><h3>Demand: last 90 days and forecast</h3><span class="small muted">${f ? `${esc(f.forecast.method)} · ${esc(f.forecast.history_source.toLowerCase())} data · ${esc(f.forecast.sufficiency.toLowerCase())} history` : 'no forecast yet'}</span></div><div class="card-body"><div class="chart-box"><canvas id="c-dem"></canvas></div>
            ${f ? `<ul class="reasons small">${(f.forecast.drivers || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div></section>
          <section class="card"><div class="card-head"><h3>Stock ledger</h3><a class="small" href="#/inventory">All movements →</a></div><div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Movement</th><th class="num">On hand</th><th class="num">Reserved</th><th>Reference</th><th>By</th></tr></thead>
            <tbody>${d.ledger.map((m) => `<tr><td class="small">${ST.dt(m.created_at)}</td><td>${esc(ST.human(m.movement_type))}${m.note ? `<div class="small muted">${esc(m.note)}</div>` : ''}</td>
              <td class="num">${m.on_hand_before != null ? `${m.on_hand_before} → <b>${m.on_hand_after}</b>` : (m.qty_on_hand_delta ? (m.qty_on_hand_delta > 0 ? '+' : '') + m.qty_on_hand_delta : '')}${m.quarantined_delta ? `<div class="small muted">quarantine ${m.quarantined_delta > 0 ? '+' : ''}${m.quarantined_delta}</div>` : ''}</td>
              <td class="num">${m.reserved_before != null ? `${m.reserved_before} → ${m.reserved_after}` : (m.qty_reserved_delta || '')}</td><td class="small mono">${esc(m.reference_type || '')} ${esc(m.reference_id || '')}</td><td class="small">${esc(m.actor || ST.human(m.actor_type))}</td></tr>`).join('')}</tbody></table></div></section>
        </div>
        <div class="stack">
          <section class="card card-pad"><b>Position</b><dl class="kv-tight" style="margin-top:8px">
            <dt>On hand</dt><dd>${num(p.on_hand)}</dd><dt>Reserved</dt><dd>${num(p.reserved)}</dd><dt>Available</dt><dd><b>${num(r.available)}</b></dd><dt>Quarantined</dt><dd>${num(p.quarantined)}</dd><dt>Incoming (open POs)</dt><dd>${num(r.incoming)}</dd>
            <dt>Demand / day</dt><dd>${num(r.forecastDaily, 1)} (90-day avg ${num(r.avgDaily, 1)})</dd><dt>Lead time</dt><dd>${num(r.leadTimeDays)} days ± ${num(r.leadTimeSd, 1)}</dd>
            <dt>Safety stock</dt><dd>${num(r.safetyStock)}</dd><dt>Reorder point</dt><dd>${num(r.reorderPoint)}</dd><dt>Target level</dt><dd>${num(r.targetLevel)}</dd>
            <dt>Runs out</dt><dd>${esc(r.depletionDate || 'not within 90 days')}</dd><dt>Replenishment by</dt><dd>${esc(r.replenishmentDate || '—')}</dd><dt>Shortfall</dt><dd>${num(r.shortageQty)} units (${rupee(r.lostSalesPaise)})</dd>
            <dt>Class</dt><dd>${esc(r.abc || '–')}${esc(r.xyz || '')}</dd><dt>Last counted</dt><dd>${p.last_counted_at ? ST.dt(p.last_counted_at) : 'never'}</dd></dl>
            <p class="note" style="margin:10px 0 0">${esc(r.safetyMethod || '')}</p></section>
          <section class="card card-pad" id="rec-box"><b>Reorder</b>${rec ? `<dl class="kv-tight" style="margin-top:8px"><dt>Suggested</dt><dd><b>${num(rec.qty)} units</b> from ${esc(rec.supplier || '—')}</dd><dt>Order by</dt><dd>${esc(rec.order_by)}</dd><dt>Expected arrival</dt><dd>${esc(rec.expected_arrival || '—')}</dd><dt>Estimated cost</dt><dd>${rupee(rec.est_cost_paise)}</dd><dt>Urgency</dt><dd>${A.lvl(rec.urgency)}${rec.expedite ? ' · expedite' : ''}</dd></dl>
            ${A.isAdmin() ? `<div class="row" style="gap:8px;margin-top:10px"><button class="btn btn-sm" data-convert="${rec.id}">Create draft PO</button><button class="btn btn-sm btn-secondary" data-dismiss="${rec.id}">Dismiss</button></div>` : ''}` : '<p class="small muted" style="margin:6px 0 0">No reorder needed: stock plus open orders cover the target level.</p>'}</section>
          <section class="card"><div class="card-head"><h3>Supplier options</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Supplier</th><th class="num">Lead</th><th class="num">Unit cost</th><th class="num">MOQ / pack</th><th class="num">Score</th></tr></thead>
            <tbody>${(r.alternatives || []).map((a) => `<tr><td>${esc(a.name)}${a.arrivesBeforeStockout === false ? '<div class="small" style="color:var(--bad)">arrives after stock-out</div>' : ''}</td><td class="num">${a.leadDays} d</td><td class="num">${rupee(a.unitCostPaise)}</td><td class="num">${a.moq} / ${a.packSize}</td><td class="num">${a.reliability != null ? a.reliability : '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No supplier lists this product.</td></tr>'}</tbody></table></div></section>
          <section class="card"><div class="card-head"><h3>Purchase orders</h3></div><div class="table-wrap"><table class="table"><tbody>${d.purchaseOrders.map((o) => `<tr class="clickable" data-go="#/purchase-orders/${esc(o.po_number)}"><td class="mono">${esc(o.po_number)}</td><td>${esc(ST.human(o.status))}</td><td class="num">${o.qty_received}/${o.qty_ordered}</td><td class="small">${esc(o.expected_delivery_date || '')}</td></tr>`).join('') || '<tr><td class="muted">None yet</td></tr>'}</tbody></table></div></section>
          <section class="card"><div class="card-head"><h3>Counts</h3></div><div class="table-wrap"><table class="table"><tbody>${d.counts.map((c) => `<tr><td class="mono small">${esc(c.count_number)}</td><td>${c.recorded_qty} → ${c.counted_qty}</td><td>${esc(ST.human(c.status))}</td><td class="small muted">${ST.rel(c.created_at)}</td></tr>`).join('') || '<tr><td class="muted">Never counted</td></tr>'}</tbody></table></div></section>
        </div></div>`;
    go(el);
    wireRecButtons(el, () => A.refresh(), r.alternatives || []);
    const loss = el.querySelector('#loss');
    if (loss) loss.addEventListener('click', () => ST.modal({ title: `Record damage or loss · ${p.name}`, submitLabel: 'Record',
      body: `${ST.field('kind', 'What happened', '<select name="kind" id="f-kind"><option value="DAMAGE">Damaged (moves to quarantine)</option><option value="LOSS">Lost / missing (removed)</option></select>')}${ST.field('qty', 'Units', '<input name="qty" id="f-qty" type="number" min="1" required>')}${ST.field('note', 'Reason', '<input name="note" id="f-note" required placeholder="e.g. Carton crushed in aisle 3">')}`,
      onSubmit: async (fd) => { await ST.post(`${API}/inventory/${id}/loss`, { kind: fd.get('kind'), qty: Number(fd.get('qty')), note: fd.get('note') }); ST.toast('Recorded in the ledger', 'ok'); A.refresh(); } }));
    const quar = el.querySelector('#quar');
    if (quar) quar.addEventListener('click', () => ST.modal({ title: `Quarantined stock · ${p.name}`, submitLabel: 'Apply',
      body: `<p class="small muted">${p.quarantined} unit(s) in quarantine.</p>${ST.field('action', 'Decision', '<select name="action" id="f-action"><option value="RESTOCK">Inspected OK — return to sellable stock</option><option value="WRITE_OFF">Write off</option></select>')}${ST.field('qty', 'Units', `<input name="qty" id="f-qty" type="number" min="1" max="${p.quarantined}" required>`)}${ST.field('note', 'Reason', '<input name="note" id="f-note" required>')}`,
      onSubmit: async (fd) => { await ST.post(`${API}/inventory/${id}/quarantine`, { action: fd.get('action'), qty: Number(fd.get('qty')), note: fd.get('note') }); ST.toast('Updated', 'ok'); A.refresh(); } }));
    // Charts
    const proj = r.projection || [];
    if (proj.length) {
      const today = new Date(Date.now() + 330 * 60000);
      const labels = proj.map((_, i) => new Date(today.getTime() + i * 86400000).toISOString().slice(5, 10));
      A.chart(el.querySelector('#c-proj'), { type: 'line', data: { labels, datasets: [
        { label: 'Projected available', data: proj, ...lineStyle('#0b6e4f', { fill: { target: { value: 0 }, below: 'rgba(198,40,40,.12)', above: 'rgba(11,110,79,.06)' } }) },
        { label: 'Reorder point', data: proj.map(() => r.reorderPoint), ...lineStyle('#b35900', { borderDash: [5, 4], borderWidth: 1.2 }) },
        { label: 'Safety stock', data: proj.map(() => r.safetyStock), ...lineStyle('#848d97', { borderDash: [2, 3], borderWidth: 1.2 }) },
      ] }, options: { scales: { x: { ticks: { maxTicksLimit: 10 } } }, plugins: { legend: { position: 'bottom' } } } });
    }
    if (f) {
      const hist = f.history.days.map((_, i) => f.history.actual[i] + f.history.demo[i]);
      const n = f.history.days.length; const fd = f.forecast.daily.slice(0, 60);
      const labels = [...f.history.days, ...f.forecastDays.slice(0, fd.length)].map((x) => x.slice(5));
      const isDemo = f.history.demo.some((v) => v > 0);
      A.chart(el.querySelector('#c-dem'), { type: 'line', data: { labels, datasets: [
        { label: isDemo ? 'Units sold (demo history)' : 'Units sold', data: [...hist, ...fd.map(() => null)], ...lineStyle('#3b424a', { borderWidth: 1.2 }) },
        { label: 'Forecast', data: [...hist.map(() => null), ...fd], ...lineStyle('#0b6e4f', { borderWidth: 2 }) },
        { label: 'Stock-out day', data: f.history.days.map((x) => (f.history.stockoutDays.includes(x) ? 0 : null)).concat(fd.map(() => null)), type: 'scatter', pointRadius: 4, pointStyle: 'crossRot', borderColor: '#c62828', backgroundColor: '#c62828' },
      ] }, options: { scales: { x: { ticks: { maxTicksLimit: 12 } }, y: { beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } } });
      if (!n) el.querySelector('#c-dem').parentElement.insertAdjacentHTML('beforeend', '<div class="note">No history yet.</div>');
    }
  }

  // Shared: convert / dismiss recommendation buttons
  function wireRecButtons(root, after, alternatives) {
    root.querySelectorAll('[data-convert]').forEach((b) => b.addEventListener('click', async () => {
      const recs = await ST.get(`${API}/recommendations`);
      const rec = recs.items.find((x) => x.id === Number(b.dataset.convert));
      if (!rec) { ST.toast('This suggestion is no longer open', 'bad'); return after(); }
      const alts = (rec.alternatives && rec.alternatives.length ? rec.alternatives : alternatives);
      ST.modal({ title: `Draft purchase order · ${rec.name}`, submitLabel: 'Create draft',
        body: `<p class="small muted">Suggested ${rec.qty} units from ${esc(rec.supplier || '—')}, cost about ${rupee(rec.est_cost_paise)}. The draft still needs approval before anything is ordered.</p>
          <div class="form-grid">${ST.field('qty', 'Quantity', `<input name="qty" id="f-qty" type="number" min="1" value="${rec.qty}">`)}
          ${ST.field('supplierId', 'Supplier', `<select name="supplierId" id="f-supplierId">${alts.map((a) => `<option value="${a.supplierId}" ${a.supplierId === rec.supplier_id ? 'selected' : ''}>${esc(a.name)} · ${a.leadDays} d · ${rupee(a.unitCostPaise)} (MOQ ${a.moq})</option>`).join('')}</select>`)}</div>
          ${ST.field('reason', 'Reason for changing quantity or supplier', '<input name="reason" id="f-reason" placeholder="Only needed if you change the suggestion">')}
          <label class="check"><input type="checkbox" name="submit" checked> Submit for approval straight away</label>`,
        onSubmit: async (fd) => {
          const qty = Number(fd.get('qty')); const supplierId = Number(fd.get('supplierId'));
          const body = { submit: fd.get('submit') === 'on' };
          if (qty !== rec.qty) body.qty = qty;
          if (supplierId && supplierId !== rec.supplier_id) body.supplierId = supplierId;
          if (fd.get('reason')) body.reason = fd.get('reason');
          const r = await ST.post(`${API}/recommendations/${rec.id}/convert`, body);
          ST.toast(`Draft ${r.poNumber} created`, 'ok'); A.go(`#/purchase-orders/${r.poNumber}`);
        } });
    }));
    root.querySelectorAll('[data-dismiss]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: 'Dismiss suggestion', submitLabel: 'Dismiss',
      body: ST.field('reason', 'Why is this not needed?', '<input name="reason" id="f-reason" required placeholder="e.g. Product being discontinued">'),
      onSubmit: async (fd) => { await ST.post(`${API}/recommendations/${b.dataset.dismiss}/dismiss`, { reason: fd.get('reason') }); ST.toast('Dismissed and recorded', 'ok'); after(); } })));
  }

  // ---------------- Stock-out predictions ----------------
  V.stockouts = async (el) => {
    A.setTitle('Stock-out predictions');
    const r = await ST.get(`${API}/risk`);
    let filter = 'ACTION';
    const draw = () => {
      const rows = r.items.filter((x) => (filter === 'ACTION' ? ['CRITICAL', 'HIGH', 'MEDIUM'].includes(x.risk_level) : (filter === 'ALL' ? true : x.risk_level === filter)));
      el.innerHTML = `<div class="page-tools"><div class="seg-ctl">${[['ACTION', 'Needs action'], ['CRITICAL', 'Critical'], ['HIGH', 'High'], ['MEDIUM', 'Medium'], ['ALL', 'All products']].map(([k, l]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l}</button>`).join('')}</div><span class="note">Computed ${r.items[0] && r.items[0].computed_at ? ST.rel(r.items[0].computed_at) : '—'} · refreshes on every stock movement</span></div>
        ${rows.length ? `<section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Risk</th><th class="num">Available</th><th class="num">Demand/day</th><th>Runs out</th><th>New stock earliest</th><th class="num">Shortfall</th><th class="num">Sales at risk</th><th>What to do</th></tr></thead>
        <tbody>${rows.map((x) => `<tr class="clickable" data-go="#/inventory-intel/${x.id}"><td><b>${esc(x.name)}</b></td><td>${A.lvl(x.risk_level)}<div class="small muted">score ${x.risk_score}</div></td><td class="num">${num(x.available)}</td><td class="num">${num(x.forecastDaily, 1)}</td>
          <td>${esc(x.depletionDate || '—')}${x.daysToDepletion != null ? `<div class="small muted">in ${x.daysToDepletion} d</div>` : ''}</td><td>${esc(x.replenishmentDate || '—')}<div class="small muted">${x.leadTimeDays} d lead</div></td>
          <td class="num">${x.shortageQty ? `<b style="color:var(--bad)">${num(x.shortageQty)}</b>` : '0'}</td><td class="num">${rupee(x.lostSalesPaise)}</td><td class="small">${esc((x.actions || [])[0] || (x.reasons || [])[0] || '')}${x.expedite ? '<div><span class="lvl lvl-HIGH">expedite</span></div>' : ''}</td></tr>`).join('')}</tbody></table></div></section>`
        : `<div class="card">${ST.emptyState('check', 'Nothing at risk', 'No product is projected to run short within its lead time and review period.')}</div>`}`;
      el.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.f; draw(); }));
      go(el);
    };
    draw();
  };

  // ---------------- Smart replenishment ----------------
  V.replenishment = async (el) => {
    A.setTitle('Smart replenishment');
    const status = (location.hash.split('?')[1] || '').replace('status=', '') || 'OPEN';
    const r = await ST.get(`${API}/recommendations?status=${encodeURIComponent(status)}`);
    const b = r.budget; const usedPct = b.monthlyPaise ? Math.min(100, Math.round((b.committedPaise / b.monthlyPaise) * 100)) : 0;
    const total = r.items.reduce((a, x) => a + Number(x.est_cost_paise), 0);
    el.innerHTML = `<div class="tabs">${['OPEN', 'CONVERTED', 'DISMISSED', 'SUPERSEDED'].map((s) => `<a href="#/replenishment?status=${s}" class="${status === s ? 'on' : ''}">${ST.human(s)}</a>`).join('')}</div>
      <div class="grid grid-2" style="margin-bottom:14px"><section class="card card-pad"><div class="row between"><b>Purchasing budget this month</b><span class="small muted">${rupee(b.committedPaise)} of ${rupee(b.monthlyPaise)} approved</span></div><div class="bar" style="margin-top:8px"><i style="width:${usedPct}%"></i></div>
        <p class="small muted" style="margin:8px 0 0">Open suggestions total ${rupee(total)}${total > b.remainingPaise ? ` — <b style="color:var(--bad)">${rupee(total - b.remainingPaise)} over the remaining budget</b>; prioritise critical items` : ''}. Budget is set in Assignment rules → Inventory settings.</p></section>
        <section class="card card-pad"><b>How quantities are worked out</b><p class="small muted" style="margin:6px 0 0">Order up to: lead-time demand + one review period + safety stock, minus stock on hand and on order. Rounded up to the supplier's minimum order and pack size. Nothing is ordered until a person approves the purchase order.</p></section></div>
      ${r.items.length ? `<section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Urgency</th><th class="num">Qty</th><th>Supplier</th><th>Order by</th><th>Arrives</th><th class="num">Est. cost</th><th>Why</th>${status === 'OPEN' && A.isAdmin() ? '<th></th>' : ''}${status === 'CONVERTED' ? '<th>PO</th>' : ''}</tr></thead>
        <tbody>${r.items.map((x) => `<tr><td><a href="#/inventory-intel/${x.product_id}"><b>${esc(x.name)}</b></a><div class="small muted mono">${esc(x.sku)}</div></td><td>${A.lvl(x.urgency)}${x.expedite ? '<div class="small" style="color:var(--bad)">expedite</div>' : ''}</td><td class="num"><b>${num(x.qty)}</b></td>
          <td>${esc(x.supplier || '—')}${A.demoTag(x.supplier_demo)}</td><td>${esc(x.order_by)}</td><td>${esc(x.expected_arrival || '—')}</td><td class="num">${rupee(x.est_cost_paise)}</td><td class="small">${esc((x.reasons.reasons || [])[0] || '')}</td>
          ${status === 'OPEN' && A.isAdmin() ? `<td><div class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn btn-sm" data-convert="${x.id}">Create PO</button><button class="btn btn-sm btn-ghost" data-dismiss="${x.id}">Dismiss</button></div></td>` : ''}
          ${status === 'CONVERTED' ? `<td>${x.po_number ? `<a class="mono" href="#/purchase-orders/${esc(x.po_number)}">${esc(x.po_number)}</a>` : ''}</td>` : ''}</tr>`).join('')}</tbody></table></div></section>`
        : `<div class="card">${ST.emptyState('check', 'No suggestions', status === 'OPEN' ? 'Current stock and open orders cover every target level.' : 'Nothing here yet.')}</div>`}`;
    wireRecButtons(el, () => A.refresh(), []);
  };

  // ---------------- Demand forecasting ----------------
  V.forecasting = async (el, id) => {
    if (id) return A.go(`#/inventory-intel/${id}`);
    A.setTitle('Demand forecasting');
    const [r, promos, ov] = await Promise.all([ST.get(`${API}/forecasts`), ST.get(`${API}/promotions`), ST.get(`${API}/overview`)]);
    const lastRun = r.runs[0];
    el.innerHTML = `<div class="page-tools"><div>${dataNote(ov.dataSources)}<div class="note">${lastRun ? `Last run ${ST.dt(lastRun.started_at)} · ${esc(lastRun.trigger_source.toLowerCase())} · ${lastRun.products} products in ${num(lastRun.duration_ms)} ms` : 'Not run yet'} · refreshes automatically</div></div>
        ${A.isAdmin() ? '<button class="btn btn-sm" id="run">Run forecast now</button>' : ''}</div>
      <section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Method</th><th>History</th><th class="num">Per day</th><th class="num">7 days</th><th class="num">14 days</th><th class="num">30 days (80% range)</th><th class="num">60 days</th><th class="num">90 days</th><th class="num">Trend / wk</th></tr></thead>
      <tbody>${r.items.map((f) => `<tr class="clickable" data-go="#/inventory-intel/${f.product_id}"><td><b>${esc(f.name)}</b></td><td class="small mono">${esc(f.method)}</td><td class="small">${f.history_days} d · ${esc(f.history_source.toLowerCase())}<div>${f.sufficiency === 'SUFFICIENT' ? '' : `<span class="lvl lvl-MEDIUM">${esc(f.sufficiency.toLowerCase())}</span>`}</div></td>
        <td class="num">${num(f.forecast_daily, 2)}</td><td class="num">${num(f.h7)}</td><td class="num">${num(f.h14)}</td><td class="num"><b>${num(f.h30)}</b>${f.h30_low != null ? `<div class="small muted">${num(f.h30_low)}–${num(f.h30_high)}</div>` : '<div class="small muted">range n/a</div>'}</td>
        <td class="num">${num(f.h60)}</td><td class="num">${f.h90 != null ? num(f.h90) : '<span class="muted" title="Needs 90+ days of history">—</span>'}</td><td class="num">${f.trend_per_week != null ? num(f.trend_per_week, 2) : '—'}</td></tr>`).join('')}</tbody></table></div></section>
      <div class="grid grid-2" style="margin-top:14px">
        <section class="card"><div class="card-head"><h3>Promotions & events</h3><span class="small muted">applied as a demand change in the forecast window</span></div>
          <div class="table-wrap"><table class="table"><tbody>${promos.items.map((p) => `<tr><td><b>${esc(p.name)}</b>${A.demoTag(p.is_demo)}<div class="small muted">${esc(p.product || p.category || 'All products')} · ${esc(ST.human(p.kind))}</div></td><td class="small">${esc(isoDay(p.starts_on))} → ${esc(isoDay(p.ends_on))}</td><td class="num">${p.uplift_pct > 0 ? '+' : ''}${p.uplift_pct}%</td>${A.isAdmin() ? `<td><button class="btn btn-ghost btn-sm" data-del="${p.id}">Remove</button></td>` : ''}</tr>`).join('') || '<tr><td class="muted">None planned</td></tr>'}</tbody></table></div>
          ${A.isAdmin() ? '<div class="card-body"><button class="btn btn-secondary btn-sm" id="add-promo">Add promotion or event</button></div>' : ''}</section>
        <section class="card"><div class="card-head"><h3>Recent runs</h3></div><div class="table-wrap"><table class="table"><tbody>${r.runs.map((x) => `<tr><td class="small">${ST.dt(x.started_at)}</td><td>${esc(x.trigger_source.toLowerCase())}</td><td>${esc(x.status.toLowerCase())}${x.error ? `<div class="small" style="color:var(--bad)">${esc(x.error)}</div>` : ''}</td><td class="num small">${num(x.duration_ms)} ms</td></tr>`).join('')}</tbody></table></div>
          <div class="card-body note">Each product is tested with eight methods on its own past weeks (rolling backtest). The one with the lowest weighted error is used. See Forecast accuracy for the scores.</div></section></div>`;
    go(el);
    const run = el.querySelector('#run'); if (run) run.addEventListener('click', () => ST.busy(run, async () => { const x = await ST.post(`${API}/forecasts/run`); ST.toast(`Forecast updated for ${x.products} products`, 'ok'); A.refresh(); }).catch((e) => ST.toast(ST.errorText(e), 'bad')));
    el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { if (await ST.confirm('Remove event', 'It will no longer affect forecasts after the next run.', 'Remove', 'btn-danger')) { await ST.post(`${API}/promotions/${b.dataset.del}/delete`); A.refresh(); } }));
    const add = el.querySelector('#add-promo');
    if (add) add.addEventListener('click', () => ST.modal({ title: 'Add promotion or event', submitLabel: 'Add',
      body: `${ST.field('name', 'Name', '<input name="name" id="f-name" required placeholder="e.g. Pongal sale">')}<div class="form-grid">${ST.field('kind', 'Type', '<select name="kind" id="f-kind"><option value="PROMOTION">Promotion</option><option value="FESTIVAL">Festival</option><option value="PRICE_CHANGE">Price change</option></select>')}
        ${ST.field('productId', 'Product (optional)', `<select name="productId" id="f-productId"><option value="">All products / category</option>${r.items.map((f) => `<option value="${f.product_id}">${esc(f.name)}</option>`).join('')}</select>`)}
        ${ST.field('startsOn', 'Starts', '<input type="date" name="startsOn" id="f-startsOn" required>')}${ST.field('endsOn', 'Ends', '<input type="date" name="endsOn" id="f-endsOn" required>')}
        ${ST.field('upliftPct', 'Expected demand change %', '<input type="number" name="upliftPct" id="f-upliftPct" value="30" min="-90" max="500" required>')}</div><p class="note">Your own estimate; the forecast multiplies its daily figures by this for the event dates.</p>`,
      onSubmit: async (fd) => { await ST.post(`${API}/promotions`, { name: fd.get('name'), kind: fd.get('kind'), productId: fd.get('productId') ? Number(fd.get('productId')) : undefined, startsOn: fd.get('startsOn'), endsOn: fd.get('endsOn'), upliftPct: Number(fd.get('upliftPct')) }); ST.toast('Added — run the forecast to apply it', 'ok'); A.refresh(); } }));
  };

  // ---------------- Forecast accuracy ----------------
  V['forecast-accuracy'] = async (el) => {
    A.setTitle('Forecast accuracy');
    const r = await ST.get(`${API}/forecast-accuracy`);
    if (!r.run) { el.innerHTML = `<div class="card">${ST.emptyState('chart', 'No forecast run yet', 'Run the forecast first.')}</div>`; return; }
    const s = r.summary;
    el.innerHTML = `<div class="page-tools"><div><span class="note ${/Demo/.test(s ? s.dataLabel : '') ? 'demo' : ''}">${esc(s ? s.dataLabel : '')}</span><div class="note">${esc(s ? s.note : '')}</div></div><a class="btn btn-secondary btn-sm" href="${API}/reports/forecast-accuracy.csv">Export CSV</a></div>
      ${s ? `<div class="kpi-grid"><div class="card kpi"><div class="label">Chosen models, avg WAPE</div><div class="value">${s.selectedWapePct}%</div><div class="hint">weighted absolute % error</div></div>
        <div class="card kpi"><div class="label">Baseline (28-day average)</div><div class="value">${s.baselineWapePct}%</div><div class="hint">same backtest weeks</div></div>
        <div class="card kpi"><div class="label">Products improved</div><div class="value">${s.beatBaseline} / ${s.products}</div><div class="hint">others: baseline was already best</div></div></div>` : ''}
      <section class="card" style="margin-top:14px"><div class="card-head"><h3>Error by product (lower is better)</h3></div><div class="card-body"><div class="chart-box"><canvas id="c-acc"></canvas></div></div></section>
      <section class="card" style="margin-top:14px"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Chosen method</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">WAPE</th><th class="num">Bias</th><th class="num">Baseline WAPE</th><th class="num">Points</th><th></th></tr></thead>
      <tbody>${r.items.map((i) => `<tr><td><b>${esc(i.name)}</b><div class="small muted">${esc((i.source || '').toLowerCase())} · ${esc((i.sufficiency || '').toLowerCase())}</div></td><td class="mono small">${esc(i.selected ? i.selected.method : '—')}</td>
        <td class="num">${i.selected ? num(i.selected.mae, 2) : '—'}</td><td class="num">${i.selected ? num(i.selected.rmse, 2) : '—'}</td><td class="num"><b>${i.selected && i.selected.wape != null ? `${num(i.selected.wape * 100, 1)}%` : '—'}</b></td>
        <td class="num">${i.selected ? num(i.selected.bias, 2) : '—'}</td><td class="num">${i.baseline && i.baseline.wape != null ? `${num(i.baseline.wape * 100, 1)}%` : '—'}</td><td class="num">${i.selected ? i.selected.points : ''}</td>
        <td><button class="btn btn-ghost btn-sm" data-models="${i.productId}">All models</button></td></tr>`).join('')}</tbody></table></div></section>`;
    const rows = r.items.filter((i) => i.selected && i.baseline && i.selected.wape != null);
    A.chart(el.querySelector('#c-acc'), { type: 'bar', data: { labels: rows.map((i) => i.name), datasets: [
      { label: 'Chosen model', data: rows.map((i) => Math.round(i.selected.wape * 1000) / 10), backgroundColor: '#0b6e4f' },
      { label: 'Baseline', data: rows.map((i) => Math.round(i.baseline.wape * 1000) / 10), backgroundColor: '#c9d0d6' },
    ] }, options: { scales: { y: { title: { display: true, text: 'WAPE %' }, beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } } });
    el.querySelectorAll('[data-models]').forEach((b) => b.addEventListener('click', () => {
      const i = r.items.find((x) => x.productId === Number(b.dataset.models));
      ST.modal({ title: `Backtest results · ${i.name}`, wide: true, cancelLabel: 'Close',
        body: `<div class="table-wrap"><table class="table"><thead><tr><th>Method</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">WAPE</th><th class="num">Bias</th></tr></thead><tbody>${i.models.map((m) => `<tr><td class="mono">${esc(m.method)}${m.selected ? ' <span class="lvl lvl-HEALTHY">chosen</span>' : ''}${m.baseline ? ' <span class="lvl lvl-LOW">baseline</span>' : ''}</td><td class="num">${num(m.mae, 2)}</td><td class="num">${num(m.rmse, 2)}</td><td class="num">${m.wape != null ? `${num(m.wape * 100, 1)}%` : '—'}</td><td class="num">${num(m.bias, 2)}</td></tr>`).join('')}</tbody></table></div>` });
    }));
  };

  // ---------------- Suppliers ----------------
  V.suppliers = async (el, id) => {
    if (id) return supplierDetail(el, Number(id));
    A.setTitle('Supplier intelligence');
    const r = await ST.get(`${API}/suppliers`);
    el.innerHTML = `<div class="page-tools"><span class="note">Score = 40% on-time-in-full + 30% on-time + 20% fill rate + 10% (100 − damage rate). Needs at least 3 completed deliveries.${r.items.some((s) => s.is_demo) ? ' <span class="note demo">Suppliers and their past orders are demonstration data.</span>' : ''}</span><a class="btn btn-secondary btn-sm" href="${API}/reports/suppliers.csv">Export CSV</a></div>
      <section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Supplier</th><th class="num">Score</th><th class="num">On time</th><th class="num">OTIF</th><th class="num">Fill rate</th><th class="num">Lead time</th><th class="num">Damage</th><th>Delay risk</th><th class="num">Products</th></tr></thead>
      <tbody>${r.items.map((s) => `<tr class="clickable" data-go="#/suppliers/${s.id}"><td><b>${esc(s.name)}</b>${A.demoTag(s.is_demo)}<div class="small muted">${esc(s.city || '')} · ${esc(s.scoreBasis)}</div></td>
        <td class="num"><b>${s.reliabilityScore != null ? s.reliabilityScore : '—'}</b></td><td class="num">${s.metrics.onTimePct != null ? `${s.metrics.onTimePct}%` : '—'}</td><td class="num">${s.metrics.otifPct != null ? `${s.metrics.otifPct}%` : '—'}</td><td class="num">${s.metrics.fillRatePct != null ? `${s.metrics.fillRatePct}%` : '—'}</td>
        <td class="num">${s.metrics.avgLeadDays != null ? `${s.metrics.avgLeadDays} ± ${s.metrics.leadSdDays ?? 0} d` : '—'}</td><td class="num">${s.metrics.damageRatePct != null ? `${s.metrics.damageRatePct}%` : '—'}</td>
        <td>${A.lvl(s.delayRisk === 'UNKNOWN' ? 'NOT_SCORED' : s.delayRisk)}${s.extraDelayDays ? `<div class="small" style="color:var(--bad)">+${s.extraDelayDays} d disruption</div>` : ''}</td><td class="num">${s.products.length}</td></tr>`).join('')}</tbody></table></div></section>`;
    go(el);
  };

  async function supplierDetail(el, id) {
    const s = await ST.get(`${API}/suppliers/${id}`);
    A.setTitle(s.name);
    const m = s.metrics;
    el.innerHTML = `<div class="page-tools"><div><a href="#/suppliers" class="small">← Suppliers</a><h2>${esc(s.name)}${A.demoTag(s.is_demo)}</h2><div class="sub">${esc(s.contact_name || '')} · ${esc(s.email || '')} · ${esc(s.phone || '')} · ${esc(s.city || '')}</div></div>
        ${A.isAdmin() ? '<button class="btn btn-secondary btn-sm" id="disrupt">Record disruption</button>' : ''}</div>
      <div class="kpi-grid"><div class="card kpi"><div class="label">Reliability score</div><div class="value">${s.reliabilityScore ?? '—'}</div><div class="hint">${esc(s.scoreBasis)}</div></div>
        <div class="card kpi"><div class="label">On time</div><div class="value">${m.onTimePct ?? '—'}${m.onTimePct != null ? '%' : ''}</div><div class="hint">${m.late} late of ${m.deliveries}</div></div>
        <div class="card kpi"><div class="label">On time in full</div><div class="value">${m.otifPct ?? '—'}${m.otifPct != null ? '%' : ''}</div><div class="hint">${m.partial} partial deliveries</div></div>
        <div class="card kpi"><div class="label">Fill rate</div><div class="value">${m.fillRatePct ?? '—'}${m.fillRatePct != null ? '%' : ''}</div><div class="hint">units received / ordered</div></div>
        <div class="card kpi"><div class="label">Lead time</div><div class="value">${m.avgLeadDays ?? '—'}</div><div class="hint">days avg, ± ${m.leadSdDays ?? '—'}</div></div>
        <div class="card kpi"><div class="label">Cancelled POs</div><div class="value">${m.cancelled}</div><div class="hint">damage rate ${m.damageRatePct ?? '—'}%</div></div></div>
      ${s.disruptions.length ? `<div class="alert alert-warn" style="margin-top:14px"><div><strong>Active disruption</strong>${s.disruptions.map((d) => `+${d.extra_delay_days} days: ${esc(d.reason)} ${A.isAdmin() ? `<button class="btn btn-sm btn-secondary" data-end="${d.id}" style="margin-left:8px">End</button>` : ''}`).join('<br>')}</div></div>` : ''}
      <div class="grid grid-2" style="margin-top:14px">
        <section class="card"><div class="card-head"><h3>Price list & terms</h3></div><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th class="num">Unit cost</th><th class="num">MOQ</th><th class="num">Pack</th><th class="num">Lead</th><th>Preferred</th>${A.isAdmin() ? '<th></th>' : ''}</tr></thead>
          <tbody>${s.products.map((p) => `<tr><td>${esc(p.product)}</td><td class="num">${rupee(p.unit_cost_paise)}</td><td class="num">${p.moq}</td><td class="num">${p.pack_size}</td><td class="num">${p.lead_time_days} d</td><td>${p.is_preferred ? 'Yes' : ''}</td>${A.isAdmin() ? `<td><button class="btn btn-ghost btn-sm" data-edit="${p.product_id}">Edit</button></td>` : ''}</tr>`).join('')}</tbody></table></div></section>
        <section class="card"><div class="card-head"><h3>Purchase orders</h3></div><div class="table-wrap"><table class="table"><tbody>${s.purchaseOrders.map((o) => `<tr ${o.is_demo ? '' : `class="clickable" data-go="#/purchase-orders/${esc(o.po_number)}"`}><td class="mono">${esc(o.po_number)}${A.demoTag(o.is_demo)}</td><td>${esc(ST.human(o.status))}</td><td class="small">exp ${esc(isoDay(o.expected_delivery_date))}<br>got ${esc(isoDay(o.actual_delivery_date))}</td><td class="num">${rupee(o.total_paise)}</td></tr>`).join('')}</tbody></table></div></section></div>`;
    go(el);
    el.querySelectorAll('[data-end]').forEach((b) => b.addEventListener('click', async () => { await ST.post(`${API}/disruptions/${b.dataset.end}/end`); ST.toast('Disruption ended', 'ok'); A.refresh(); }));
    const dis = el.querySelector('#disrupt');
    if (dis) dis.addEventListener('click', () => ST.modal({ title: `Disruption · ${s.name}`, submitLabel: 'Record',
      body: `${ST.field('extraDelayDays', 'Extra delay (days)', '<input type="number" name="extraDelayDays" id="f-extraDelayDays" min="1" max="90" required>')}${ST.field('reason', 'What happened', '<input name="reason" id="f-reason" required placeholder="e.g. Port congestion at Chennai">')}${ST.field('endsOn', 'Expected to end (optional)', '<input type="date" name="endsOn" id="f-endsOn">')}<p class="note">Lead times for this supplier are increased in every risk calculation until you end it.</p>`,
      onSubmit: async (fd) => { await ST.post(`${API}/suppliers/${id}/disruptions`, { extraDelayDays: Number(fd.get('extraDelayDays')), reason: fd.get('reason'), endsOn: fd.get('endsOn') || undefined }); ST.toast('Recorded; risk is being recalculated', 'ok'); A.refresh(); } }));
    el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      const p = s.products.find((x) => x.product_id === Number(b.dataset.edit));
      ST.modal({ title: `Terms · ${p.product}`, submitLabel: 'Save',
        body: `<div class="form-grid">${ST.field('unitCost', 'Unit cost (₹)', `<input type="number" step="0.01" name="unitCost" id="f-unitCost" value="${p.unit_cost_paise / 100}">`)}${ST.field('leadTimeDays', 'Lead time (days)', `<input type="number" name="leadTimeDays" id="f-leadTimeDays" value="${p.lead_time_days}">`)}
          ${ST.field('moq', 'Minimum order', `<input type="number" name="moq" id="f-moq" value="${p.moq}">`)}${ST.field('packSize', 'Pack size', `<input type="number" name="packSize" id="f-packSize" value="${p.pack_size}">`)}</div><label class="check"><input type="checkbox" name="isPreferred" ${p.is_preferred ? 'checked' : ''}> Preferred supplier for this product</label>`,
        onSubmit: async (fd) => { await ST.api('PATCH', `${API}/suppliers/${id}/products/${p.product_id}`, { unitCostPaise: Math.round(Number(fd.get('unitCost')) * 100), leadTimeDays: Number(fd.get('leadTimeDays')), moq: Number(fd.get('moq')), packSize: Number(fd.get('packSize')), isPreferred: fd.get('isPreferred') === 'on' }); ST.toast('Saved', 'ok'); A.refresh(); } });
    }));
  }

  // ---------------- Purchase orders ----------------
  const PO_TONE = { DRAFT: 'LOW', PENDING_APPROVAL: 'MEDIUM', APPROVED: 'OVERSTOCKED', ORDERED: 'OVERSTOCKED', IN_TRANSIT: 'OVERSTOCKED', PARTIALLY_RECEIVED: 'MEDIUM', RECEIVED: 'HEALTHY', CLOSED: 'LOW', REJECTED: 'HIGH', CANCELLED: 'LOW' };
  const poBadge = (s, label) => `<span class="lvl lvl-${PO_TONE[s] || 'LOW'}">${esc(label || ST.human(s))}</span>`;
  V['purchase-orders'] = async (el, number) => {
    if (number) return poDetail(el, number);
    A.setTitle('Purchase orders');
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const status = q.get('status') || ''; const demo = q.get('demo') === '1';
    const r = await ST.get(`${API}/purchase-orders?${new URLSearchParams({ ...(status ? { status } : {}), ...(demo ? { demo: '1' } : {}) })}`);
    el.innerHTML = `<div class="page-tools"><div class="tabs" style="margin:0;border:0">${[['', 'All'], ['PENDING_APPROVAL', 'Needs approval'], ['ORDERED', 'Ordered'], ['PARTIALLY_RECEIVED', 'Part received'], ['RECEIVED', 'Received'], ['DRAFT', 'Drafts']].map(([k, l]) => `<a href="#/purchase-orders${k ? `?status=${k}` : ''}" class="${status === k ? 'on' : ''}">${l}</a>`).join('')}</div>
        <div class="row" style="gap:8px"><label class="check small" style="margin:0"><input type="checkbox" id="demo" ${demo ? 'checked' : ''}> Show demo history</label>${A.isAdmin() ? '<button class="btn btn-sm" id="new-po">New purchase order</button>' : ''}</div></div>
      ${r.items.length ? `<section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>PO</th><th>Supplier</th><th>Status</th><th>Source</th><th class="num">Lines</th><th class="num">Total</th><th>Expected</th><th>Created</th></tr></thead>
      <tbody>${r.items.map((o) => `<tr ${o.is_demo ? '' : `class="clickable" data-go="#/purchase-orders/${esc(o.po_number)}"`}><td class="mono"><b>${esc(o.po_number)}</b>${A.demoTag(o.is_demo)}</td><td>${esc(o.supplier)}</td><td>${poBadge(o.status, o.label)}${o.expedite ? ' <span class="small" style="color:var(--bad)">expedite</span>' : ''}</td><td class="small">${esc(ST.human(o.source))}</td>
        <td class="num">${o.line_count}</td><td class="num">${rupee(o.total_paise)}</td><td>${esc(isoDay(o.expected_delivery_date))}</td><td class="small muted">${ST.rel(o.created_at)}</td></tr>`).join('')}</tbody></table></div></section>`
        : `<div class="card">${ST.emptyState('clipboard', 'No purchase orders', 'Create one from a reorder suggestion or start a new order.')}</div>`}`;
    go(el);
    el.querySelector('#demo').addEventListener('change', (e) => A.go(`#/purchase-orders?${new URLSearchParams({ ...(status ? { status } : {}), ...(e.target.checked ? { demo: '1' } : {}) })}`));
    const np = el.querySelector('#new-po');
    if (np) np.addEventListener('click', async () => {
      const sup = await ST.get(`${API}/suppliers`);
      const m = ST.modal({ title: 'New purchase order', submitLabel: 'Create draft', wide: true,
        body: `${ST.field('supplierId', 'Supplier', `<select name="supplierId" id="f-supplierId">${sup.items.filter((s) => s.is_active).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>`)}<div id="lines"></div>${ST.field('notes', 'Notes (optional)', '<input name="notes" id="f-notes">')}`,
        onSubmit: async (fd) => {
          const sid = Number(fd.get('supplierId'));
          const lines = [...m.el.querySelectorAll('[data-line]')].map((i) => ({ productId: Number(i.dataset.line), qty: Number(i.value) })).filter((l) => l.qty > 0);
          const r2 = await ST.post(`${API}/purchase-orders`, { supplierId: sid, lines, notes: fd.get('notes') || undefined, idempotencyKey: ST.idemKey() });
          ST.toast(`Draft ${r2.poNumber} created`, 'ok'); A.go(`#/purchase-orders/${r2.poNumber}`);
        } });
      const drawLines = () => {
        const s = sup.items.find((x) => x.id === Number(m.el.querySelector('#f-supplierId').value));
        m.el.querySelector('#lines').innerHTML = `<table class="table"><thead><tr><th>Product</th><th class="num">Cost</th><th class="num">MOQ / pack</th><th>Qty</th></tr></thead><tbody>${s.products.map((p) => `<tr><td>${esc(p.product)}</td><td class="num">${rupee(p.unit_cost_paise)}</td><td class="num">${p.moq} / ${p.pack_size}</td><td><input type="number" class="small-input" min="0" step="${p.pack_size}" data-line="${p.product_id}" placeholder="0"></td></tr>`).join('')}</tbody></table>`;
      };
      m.el.querySelector('#f-supplierId').addEventListener('change', drawLines); drawLines();
    });
  };

  async function poDetail(el, number) {
    const po = await ST.get(`${API}/purchase-orders/${encodeURIComponent(number)}`);
    A.setTitle(`Purchase order ${po.po_number}`);
    const canEdit = A.isAdmin() && ['DRAFT', 'PENDING_APPROVAL'].includes(po.status);
    const canReceive = A.isAdmin() && ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'].includes(po.status);
    const nextBtns = A.isAdmin() ? po.next.filter((n) => !['RECEIVED', 'PARTIALLY_RECEIVED'].includes(n)).map((n) => {
      const label = { PENDING_APPROVAL: po.status === 'DRAFT' ? 'Submit for approval' : '', APPROVED: 'Approve', REJECTED: 'Reject', DRAFT: 'Back to draft', ORDERED: 'Mark as sent to supplier', IN_TRANSIT: 'Mark in transit', CANCELLED: 'Cancel order', CLOSED: 'Close' }[n];
      return label ? `<button class="btn btn-sm ${['REJECTED', 'CANCELLED'].includes(n) ? 'btn-secondary' : ''}" data-to="${n}">${label}</button>` : '';
    }).join('') : '';
    el.innerHTML = `<div class="page-tools"><div><a href="#/purchase-orders" class="small">← Purchase orders</a><h2 class="mono">${esc(po.po_number)} ${poBadge(po.status, po.label)}</h2><div class="sub">${esc(po.supplier_name)}${A.demoTag(po.supplier_demo)} · ${esc(ST.human(po.source))}${po.expedite ? ' · expedite requested' : ''}</div></div>
        <div class="row" style="gap:8px">${canEdit ? '<button class="btn btn-secondary btn-sm" id="edit">Edit</button>' : ''}${canReceive ? '<button class="btn btn-sm btn-ok" id="receive">Record goods receipt</button>' : ''}${nextBtns}</div></div>
      ${po.status === 'ORDERED' || po.status === 'APPROVED' ? '<div class="alert alert-info" style="margin-bottom:14px"><div>No supplier system is connected: send this order to the supplier yourself (email or phone), then record their confirmation number with “Mark as sent”.</div></div>' : ''}
      <div class="split"><div class="stack">
        <section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th class="num">Ordered</th><th class="num">Suggested</th><th class="num">Received</th><th class="num">Damaged</th><th class="num">Rejected</th><th class="num">Outstanding</th><th class="num">Unit cost</th><th class="num">Line total</th></tr></thead>
          <tbody>${po.items.map((i) => `<tr><td><a href="#/inventory-intel/${i.product_id}">${esc(i.name)}</a><div class="small muted mono">${esc(i.sku)}</div></td><td class="num">${i.qty_ordered}</td><td class="num">${i.recommended_qty ?? '—'}</td><td class="num">${i.qty_received}</td><td class="num">${i.qty_damaged}</td><td class="num">${i.qty_rejected}</td>
            <td class="num"><b>${Math.max(0, i.qty_ordered - i.qty_received - i.qty_damaged - i.qty_rejected)}</b></td><td class="num">${rupee(i.unit_cost_paise)}</td><td class="num">${rupee(i.unit_cost_paise * i.qty_ordered)}</td></tr>`).join('')}
            <tr><td colspan="8" class="num"><b>Total</b></td><td class="num"><b>${rupee(po.total_paise)}</b></td></tr></tbody></table></div></section>
        ${po.receipts.length ? `<section class="card"><div class="card-head"><h3>Goods receipts</h3></div><div class="table-wrap"><table class="table"><tbody>${po.receipts.map((g) => `<tr><td class="mono">${esc(g.grn_number)}</td><td class="small">${ST.dt(g.received_at)}</td><td>${g.qty_received} usable · ${g.qty_damaged} damaged · ${g.qty_rejected} rejected</td><td class="small">${esc(g.receiver || '')}${g.note ? ` — ${esc(g.note)}` : ''}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
        ${po.overrides.length ? `<section class="card card-pad"><b>Changes to the suggestion</b>${po.overrides.map((o) => `<p class="small" style="margin:6px 0 0">${ST.dt(o.created_at)} — ${esc(o.reason)}</p>`).join('')}</section>` : ''}
      </div>
      <div class="stack"><section class="card card-pad"><dl class="kv-tight"><dt>Created</dt><dd>${ST.dt(po.created_at)}</dd><dt>Approved</dt><dd>${po.approved_at ? ST.dt(po.approved_at) : '—'}</dd><dt>Sent to supplier</dt><dd>${po.ordered_at ? ST.dt(po.ordered_at) : '—'}</dd><dt>Supplier ref.</dt><dd>${esc(po.supplier_reference || '—')}</dd><dt>Expected</dt><dd>${esc(isoDay(po.expected_delivery_date))}</dd><dt>Delivered</dt><dd>${esc(isoDay(po.actual_delivery_date))}</dd>${po.cancel_reason ? `<dt>Cancelled</dt><dd>${esc(po.cancel_reason)}</dd>` : ''}</dl></section>
        <section class="card"><div class="card-head"><h3>History</h3></div><div class="card-body"><ul class="feed">${po.events.map((e) => `<li><b>${esc(ST.human(e.to_status))}</b> <span class="muted small">${ST.dt(e.created_at)}${e.actor ? ` · ${esc(e.actor)}` : ''}</span>${e.note ? `<div class="small">${esc(e.note)}</div>` : ''}</li>`).join('')}</ul></div></section></div></div>`;
    el.querySelectorAll('[data-to]').forEach((b) => b.addEventListener('click', () => {
      const to = b.dataset.to; const needs = ['REJECTED', 'CANCELLED'].includes(to); const ordered = to === 'ORDERED';
      ST.modal({ title: b.textContent, submitLabel: b.textContent, submitClass: needs ? 'btn-danger' : '',
        body: `${to === 'APPROVED' ? `<p>Approve a commitment of <b>${rupee(po.total_paise)}</b> to ${esc(po.supplier_name)}?</p>` : ''}${ordered ? ST.field('supplierReference', 'Supplier confirmation number', '<input name="supplierReference" id="f-supplierReference" placeholder="optional">') : ''}${ST.field('note', needs ? 'Reason (required)' : 'Note (optional)', `<input name="note" id="f-note" ${needs ? 'required' : ''}>`)}`,
        onSubmit: async (fd) => { await ST.post(`${API}/purchase-orders/${encodeURIComponent(po.po_number)}/status`, { to, note: fd.get('note') || undefined, supplierReference: fd.get('supplierReference') || undefined }); ST.toast('Updated', 'ok'); A.refresh(); } });
    }));
    const rc = el.querySelector('#receive');
    if (rc) rc.addEventListener('click', () => ST.modal({ title: `Goods receipt · ${po.po_number}`, submitLabel: 'Record receipt', wide: true,
      body: `<p class="small muted">Usable units go straight into sellable stock. Damaged units are quarantined. Rejected units are not stocked.</p><table class="table"><thead><tr><th>Product</th><th class="num">Outstanding</th><th>Usable</th><th>Damaged</th><th>Rejected</th></tr></thead><tbody>${po.items.map((i) => { const out = Math.max(0, i.qty_ordered - i.qty_received - i.qty_damaged - i.qty_rejected); return `<tr><td>${esc(i.name)}</td><td class="num">${out}</td><td><input type="number" class="small-input" min="0" max="${out}" data-rec="${i.id}" value="${out}"></td><td><input type="number" class="small-input" min="0" data-dmg="${i.id}" value="0"></td><td><input type="number" class="small-input" min="0" data-rej="${i.id}" value="0"></td></tr>`; }).join('')}</tbody></table>${ST.field('note', 'Note', '<input name="note" id="f-note" placeholder="e.g. 2 cartons wet on arrival">')}`,
      onSubmit: async (fd, wrap) => {
        const v = (sel) => Number((wrap.querySelector(sel) || {}).value || 0);
        const lines = po.items.map((i) => ({ poItemId: i.id, received: v(`[data-rec="${i.id}"]`), damaged: v(`[data-dmg="${i.id}"]`), rejected: v(`[data-rej="${i.id}"]`) })).filter((l) => l.received + l.damaged + l.rejected > 0);
        const r = await ST.post(`${API}/purchase-orders/${encodeURIComponent(po.po_number)}/receive`, { lines, note: fd.get('note') || undefined, idempotencyKey: ST.idemKey() });
        ST.toast(`${r.grnNumber} recorded`, 'ok'); A.refresh();
      } }));
    const ed = el.querySelector('#edit');
    if (ed) ed.addEventListener('click', () => ST.modal({ title: `Edit ${po.po_number}`, submitLabel: 'Save changes',
      body: `<table class="table"><tbody>${po.items.map((i) => `<tr><td>${esc(i.name)}</td><td><input type="number" class="small-input" min="1" data-q="${i.product_id}" value="${i.qty_ordered}"></td></tr>`).join('')}</tbody></table>${ST.field('reason', 'Reason for the change', '<input name="reason" id="f-reason" required>')}`,
      onSubmit: async (fd, wrap) => { await ST.post(`${API}/purchase-orders/${encodeURIComponent(po.po_number)}/edit`, { reason: fd.get('reason'), lines: [...wrap.querySelectorAll('[data-q]')].map((i) => ({ productId: Number(i.dataset.q), qty: Number(i.value) })) }); ST.toast('Saved', 'ok'); A.refresh(); } }));
  }

  // ---------------- Stock reconciliation ----------------
  V.reconciliation = async (el) => {
    A.setTitle('Stock reconciliation');
    const tab = (location.hash.split('?')[1] || '').replace('tab=', '') || 'pending';
    const r = await ST.get(`${API}/counts`);
    const pending = r.items.filter((c) => c.status === 'PENDING_APPROVAL');
    el.innerHTML = `<div class="grid grid-2" style="align-items:start">
      <section class="card card-pad"><b>Record a count</b><p class="small muted" style="margin:4px 0 10px">Scan the shelf barcode or type the SKU, then enter what you physically counted. Differences wait for an admin's approval before stock changes.</p>
        <form id="cf" novalidate><div class="form-grid">${ST.field('productRef', 'Barcode or SKU', '<div class="row" style="gap:6px;flex-wrap:nowrap"><input name="productRef" id="f-productRef" required autocomplete="off"><button type="button" class="btn btn-secondary btn-sm" id="scan">Scan</button></div>')}
          ${ST.field('countedQty', 'Counted quantity', '<input type="number" min="0" name="countedQty" id="f-countedQty" required>')}
          ${ST.field('reason', 'Reason', '<select name="reason" id="f-reason"><option value="CYCLE_COUNT">Routine cycle count</option><option value="MISSING">Units missing</option><option value="DAMAGED">Units damaged</option><option value="FOUND">Extra units found</option><option value="OTHER">Other</option></select>')}
          ${ST.field('note', 'Note', '<input name="note" id="f-note" placeholder="e.g. Rack B2">')}</div><div class="small muted" id="lookup"></div><div id="scanner" class="hidden"><video class="scan-video" id="vid" playsinline muted></video><div class="small muted" id="scanmsg"></div></div>
          <div class="alert alert-bad hidden" id="cerr"></div><button class="btn btn-sm" style="margin-top:8px">Submit count</button></form></section>
      <section class="card"><div class="card-head"><h3>What to count next</h3><span class="small muted">value, speed, risk and past discrepancies</span></div><div class="table-wrap"><table class="table"><tbody>${r.plan.slice(0, 6).map((p) => `<tr><td><b>${esc(p.name)}</b><div class="small muted">${esc(p.why.join(' · '))}</div></td><td class="num">${p.score}</td><td><button class="btn btn-ghost btn-sm" data-fill="${esc(p.sku)}">Count</button></td></tr>`).join('')}</tbody></table></div></section></div>
      <div class="tabs" style="margin-top:16px"><a href="#/reconciliation?tab=pending" class="${tab === 'pending' ? 'on' : ''}">Awaiting approval (${pending.length})</a><a href="#/reconciliation?tab=history" class="${tab === 'history' ? 'on' : ''}">All counts</a></div>
      <section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Count</th><th>Product</th><th class="num">System</th><th class="num">Counted</th><th class="num">Difference</th><th>Reason</th><th>By</th><th>Status</th>${tab === 'pending' && A.isAdmin() ? '<th></th>' : ''}</tr></thead>
      <tbody>${(tab === 'pending' ? pending : r.items).map((c) => `<tr><td class="mono small">${esc(c.count_number)}<div class="muted">${ST.rel(c.created_at)}</div></td><td>${esc(c.name)}</td><td class="num">${c.recorded_qty}</td><td class="num">${c.counted_qty}</td>
        <td class="num"><b class="${c.discrepancy < 0 ? 'delta-up' : (c.discrepancy > 0 ? 'delta-down' : '')}">${c.discrepancy > 0 ? '+' : ''}${c.discrepancy}</b></td><td class="small">${esc(ST.human(c.reason))}${c.note ? `<div class="muted">${esc(c.note)}</div>` : ''}<div class="muted">${esc(ST.human(c.method))}</div></td><td class="small">${esc(c.counted_by_name || '')}</td>
        <td class="small">${esc(ST.human(c.status))}${c.decided_by_name ? `<div class="muted">${esc(c.decided_by_name)}${c.decision_note ? `: ${esc(c.decision_note)}` : ''}</div>` : ''}</td>
        ${tab === 'pending' && A.isAdmin() ? `<td><div class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn btn-sm" data-ok="${esc(c.count_number)}">Approve</button><button class="btn btn-sm btn-ghost" data-no="${esc(c.count_number)}">Reject</button></div></td>` : ''}</tr>`).join('') || `<tr><td colspan="9" class="muted">Nothing here.</td></tr>`}</tbody></table></div></section>`;
    const form = el.querySelector('#cf'); let method = 'MANUAL';
    const ref = el.querySelector('#f-productRef'); const look = el.querySelector('#lookup');
    const lookup = async () => { if (!ref.value.trim()) return; try { const p = await ST.get(`${API}/products/lookup?code=${encodeURIComponent(ref.value.trim())}`); look.textContent = `${p.name} — system shows ${p.on_hand} on hand (${p.reserved} reserved).`; } catch (e) { look.textContent = ST.errorText(e); } };
    ref.addEventListener('change', lookup);
    el.querySelectorAll('[data-fill]').forEach((b) => b.addEventListener('click', () => { ref.value = b.dataset.fill; method = 'MANUAL'; lookup(); el.querySelector('#f-countedQty').focus(); }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); const err = el.querySelector('#cerr'); err.classList.add('hidden');
      const fd = new FormData(form);
      try {
        const out = await ST.busy(form.querySelector('button:last-of-type'), () => ST.post(`${API}/counts`, { productRef: fd.get('productRef'), countedQty: Number(fd.get('countedQty')), reason: fd.get('reason'), note: fd.get('note') || undefined, method }));
        ST.toast(out.status === 'NO_DISCREPANCY' ? 'Count matches the system' : `Difference of ${out.discrepancy} sent for approval`, out.status === 'NO_DISCREPANCY' ? 'ok' : 'info');
        A.refresh();
      } catch (ex) { ST.showFieldErrors(form, ex); err.textContent = ST.errorText(ex); err.classList.remove('hidden'); }
    });
    // Barcode scanning with the device camera (BarcodeDetector), manual entry otherwise
    el.querySelector('#scan').addEventListener('click', async () => {
      const box = el.querySelector('#scanner'); const msg = el.querySelector('#scanmsg'); const vid = el.querySelector('#vid');
      if (!('BarcodeDetector' in window) || !navigator.mediaDevices) { box.classList.remove('hidden'); vid.classList.add('hidden'); msg.textContent = 'This browser cannot read barcodes from the camera. Type the code printed under the barcode instead.'; return; }
      box.classList.remove('hidden'); vid.classList.remove('hidden'); msg.textContent = 'Point the camera at the barcode…';
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        vid.srcObject = stream; await vid.play();
        const det = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'code_128', 'upc_a', 'qr_code'] });
        const stopAt = Date.now() + 30000;
        const loop = async () => {
          if (!document.body.contains(vid) || Date.now() > stopAt) { stream.getTracks().forEach((t) => t.stop()); if (document.body.contains(msg)) msg.textContent = 'Scanning stopped. Type the code instead.'; return; }
          const codes = await det.detect(vid).catch(() => []);
          if (codes.length) { ref.value = codes[0].rawValue; method = 'BARCODE'; stream.getTracks().forEach((t) => t.stop()); box.classList.add('hidden'); lookup(); return; }
          requestAnimationFrame(loop);
        };
        loop();
      } catch (e2) { msg.textContent = 'Camera not available or permission denied. Type the code instead.'; if (stream) stream.getTracks().forEach((t) => t.stop()); }
    });
    el.querySelectorAll('[data-ok]').forEach((b) => b.addEventListener('click', async () => {
      try { await ST.busy(b, () => ST.post(`${API}/counts/${b.dataset.ok}/decision`, { approve: true })); ST.toast('Stock corrected and ledgered', 'ok'); A.refresh(); } catch (e) { ST.toast(ST.errorText(e), 'bad'); }
    }));
    el.querySelectorAll('[data-no]').forEach((b) => b.addEventListener('click', () => ST.modal({ title: 'Reject count', submitLabel: 'Reject', body: ST.field('note', 'Reason', '<input name="note" id="f-note" required placeholder="e.g. Recount — wrong rack">'),
      onSubmit: async (fd) => { await ST.post(`${API}/counts/${b.dataset.no}/decision`, { approve: false, note: fd.get('note') }); A.refresh(); } })));
  };

  // ---------------- ABC / XYZ ----------------
  V['abc-xyz'] = async (el) => {
    A.setTitle('ABC / XYZ classification');
    const r = await ST.get(`${API}/abc-xyz`);
    const cols = ['X', 'Y', 'Z', 'N'];
    el.innerHTML = `<div class="page-tools"><span class="note">ABC by 90-day consumption value: A = first ${Math.round(r.thresholds.abc.A * 100)}% of value, B = next ${Math.round((r.thresholds.abc.B - r.thresholds.abc.A) * 100)}%, C = the rest. XYZ by demand variability (coefficient of variation): X &lt; ${r.thresholds.xyz.X}, Y &lt; ${r.thresholds.xyz.Y}, Z above, N = no demand.</span></div>
      <section class="card card-pad"><div class="matrix"><div></div>${cols.map((c) => `<div class="hd">${c}</div>`).join('')}
        ${['A', 'B', 'C'].map((a) => `<div class="hd">${a}</div>${cols.map((x) => { const items = r.matrix[`${a}${x}`]; return `<div class="cell ${a === 'A' && x !== 'X' && items.length ? 'hot' : ''}"><b>${a}${x} · ${items.length}</b>${items.map((i) => `<a href="#/inventory-intel/${i.id}">${esc(i.name)}</a>`).join('')}<div class="small muted" style="margin-top:4px">${esc(r.guidance[`${a}${x}`] || '')}</div></div>`; }).join('')}`).join('')}
      </div></section>`;
  };

  // ---------------- Overstock ----------------
  V.overstock = async (el) => {
    A.setTitle('Overstock & dead stock');
    const r = await ST.get(`${API}/overstock`);
    el.innerHTML = `<div class="page-tools"><span class="note">Overstock: more than ${r.thresholds.overstockCoverageDays} days of cover. Slow: no sale for ${r.thresholds.slowMovingDays}+ days. Dead: none for ${r.thresholds.slowMovingDays * 3}+ days.</span><b>${rupee(r.totalExcessPaise)} above target (at cost)</b></div>
      ${r.items.length ? `<section class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Product</th><th>Status</th><th class="num">Available</th><th class="num">Days of cover</th><th>Last sale</th><th class="num">Excess units</th><th class="num">Excess value</th><th>Suggestion</th></tr></thead>
      <tbody>${r.items.map((i) => `<tr class="clickable" data-go="#/inventory-intel/${i.id}"><td><b>${esc(i.name)}</b><div class="small muted">${esc(i.category)}</div></td><td><span class="lvl lvl-${i.kind === 'OVERSTOCK' ? 'OVERSTOCKED' : (i.kind === 'DEAD' ? 'HIGH' : 'MEDIUM')}">${esc(ST.human(i.kind))}</span></td>
        <td class="num">${num(i.available)}</td><td class="num">${i.coverageDays != null ? num(i.coverageDays) : 'no sales'}</td><td>${esc(i.lastSale || 'never')}${i.daysSinceSale != null ? `<div class="small muted">${i.daysSinceSale} d ago</div>` : ''}</td><td class="num">${num(i.excessUnits)}</td><td class="num">${rupee(i.excessValuePaise)}</td><td class="small">${esc(i.actions.slice(-1)[0] || 'Pause reorders')}</td></tr>`).join('')}</tbody></table></div></section>`
        : `<div class="card">${ST.emptyState('check', 'No excess stock', 'Every product is within its cover target and selling.')}</div>`}`;
    go(el);
  };
})();
