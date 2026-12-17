(function () {
  'use strict';
  const { esc, rupee } = ST;
  ST.storeChrome('');
  const main = document.getElementById('main');
  const slug = ST.qs('slug');

  async function render() {
    let data;
    try { data = await ST.get(`/api/products/${encodeURIComponent(slug || '')}`); } catch (e) {
      main.innerHTML = ST.emptyState('search', 'Product not found', 'It may have been removed.', '<a class="btn" href="/">Back to store</a>');
      return;
    }
    const p = data.product;
    document.title = `${p.name} · ShipTrack`;
    const off = Math.round((1 - p.pricePaise / p.mrpPaise) * 100);
    main.innerHTML = `
      <nav class="small muted" style="margin-bottom:14px"><a href="/">Store</a> › <a href="/?category=${esc(p.category)}">${esc(p.categoryName)}</a> › ${esc(p.name)}</nav>
      <div class="grid grid-2" style="align-items:start">
        <div class="card" style="overflow:hidden"><img src="${esc(p.image)}" alt="${esc(p.name)}" width="800" height="800"></div>
        <div class="stack">
          <div class="eyebrow">${esc(p.categoryName)}</div>
          <h1>${esc(p.name)}</h1>
          <div class="row"><span class="stars">Rated ${p.rating.toFixed(1)} / 5</span><span class="muted small">SKU ${esc(p.sku)}</span></div>
          <div><span class="price" style="font-size:28px">${rupee(p.pricePaise)}</span><span class="mrp">${rupee(p.mrpPaise)}</span><span class="off">${off}% off</span><div class="small muted">Inclusive of all taxes</div></div>
          <p>${esc(p.description)}</p>
          <div class="stock ${p.available <= 0 ? 'out' : (p.stockLabel.startsWith('Only') ? 'low' : 'in')}">${esc(p.stockLabel)}</div>
          <div class="row">
            <div class="qty"><button type="button" data-q="-1" aria-label="Decrease">−</button><input id="qty" type="number" min="1" max="10" value="1" aria-label="Quantity"><button type="button" data-q="1" aria-label="Increase">+</button></div>
            <button class="btn btn-lg" id="add" ${p.available <= 0 ? 'disabled' : ''}>Add to cart</button>
            <a class="btn btn-lg btn-secondary" href="/cart.html">View cart</a>
          </div>
          <div class="card card-pad small">
            <div>${ST.icon('truck', 15)} <b>Delivery:</b> Bengaluru next day, rest of India 2–3 days (estimates shown at checkout).</div>
            <div>${ST.icon('pin', 15)} <b>Live tracking</b> with agent location once your package is picked up.</div>
            <div>↩️ <b>Easy returns</b> within 7 days of delivery.</div>
          </div>
        </div>
      </div>
      ${data.related.length ? `<h2 style="margin-top:40px">You may also like</h2><div class="product-grid">${data.related.map(ST.productCard).join('')}</div>` : ''}`;
    const qty = document.getElementById('qty');
    main.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => { qty.value = Math.min(10, Math.max(1, Number(qty.value) + Number(b.dataset.q))); }));
    document.getElementById('add').addEventListener('click', (e) => ST.busy(e.currentTarget, () => ST.addToCart(p, Math.min(10, Math.max(1, Number(qty.value) || 1)))).catch((err) => ST.toast(ST.errorText(err), 'bad')));
    main.addEventListener('click', (e) => {
      const b = e.target.closest('[data-add]'); if (!b) return;
      const r = data.related.find((x) => x.id === Number(b.dataset.add));
      ST.busy(b, () => ST.addToCart(r, 1)).catch((err) => ST.toast(ST.errorText(err), 'bad'));
    });
  }
  render();
})();
