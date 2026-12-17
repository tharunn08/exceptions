(function () {
  'use strict';
  const { esc, rupee } = ST;
  const main = document.getElementById('main');
  let page = 1;
  async function load() {
    main.innerHTML = '<div class="spinner"></div>';
    try {
      const r = await ST.get(`/api/orders?page=${page}&pageSize=10`);
      if (!r.orders.length) { main.innerHTML = `<div class="card">${ST.emptyState('box', 'No orders yet', 'When you place an order it will appear here with live tracking.', '<a class="btn" href="/">Start shopping</a>')}</div>`; return; }
      const pages = Math.ceil(r.total / r.pageSize);
      main.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Order</th><th>Items</th><th>Status</th><th>Next delivery</th><th class="num">Total</th><th></th></tr></thead><tbody>
        ${r.orders.map((o) => `<tr class="clickable" data-o="${esc(o.order_number)}"><td><b class="mono">${esc(o.order_number)}</b><div class="small muted">${ST.dt(o.created_at)}</div></td>
          <td class="small" style="max-width:320px">${esc(o.items)}${o.shipments > 1 ? `<div class="muted">${o.shipments} shipments</div>` : ''}</td>
          <td>${ST.badge(o.status)}</td><td class="small">${o.next_eta ? `Est. ${ST.date(o.next_eta)}` : '—'}</td>
          <td class="num"><b>${rupee(o.total_paise)}</b><div class="small muted">${o.payment_method === 'COD' ? 'COD' : 'Demo prepaid'}</div></td><td><a class="btn btn-sm btn-secondary" href="/order.html?o=${esc(o.order_number)}">Track</a></td></tr>`).join('')}
      </tbody></table></div>${pages > 1 ? `<div class="pager"><button class="btn btn-sm btn-secondary" id="prev" ${page <= 1 ? 'disabled' : ''}>Previous</button><span class="small muted">Page ${page} of ${pages}</span><button class="btn btn-sm btn-secondary" id="next" ${page >= pages ? 'disabled' : ''}>Next</button></div>` : ''}</div>`;
      main.querySelectorAll('tr[data-o]').forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a')) location.href = `/order.html?o=${encodeURIComponent(tr.dataset.o)}`; }));
      const p = document.getElementById('prev'); const n = document.getElementById('next');
      if (p) p.addEventListener('click', () => { page--; load(); }); if (n) n.addEventListener('click', () => { page++; load(); });
    } catch (e) { main.innerHTML = `<div class="alert alert-bad">${esc(ST.errorText(e))}</div>`; }
  }
  ST.storeChrome('orders').then((u) => { if (!u || u.role !== 'CUSTOMER') { location.href = '/login.html?next=/orders.html'; return; } load(); });
})();
