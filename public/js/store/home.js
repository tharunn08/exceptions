(function () {
  'use strict';
  const { esc, rupee } = ST;
  const state = { category: ST.qs('category') || '', q: ST.qs('q') || '' };
  ST.storeChrome('home');

  let products = [];
  async function load() {
    const grid = document.getElementById('grid');
    grid.innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton" style="height:380px"></div>').join('');
    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category) params.set('category', state.category);
    const sort = document.getElementById('sort').value; if (sort) params.set('sort', sort);
    const pr = document.getElementById('price').value; if (pr) { const [a, b] = pr.split('-'); params.set('min', a); params.set('max', b); }
    if (document.getElementById('instock').checked) params.set('inStock', '1');
    try {
      products = (await ST.get(`/api/products?${params}`)).products;
      document.getElementById('result-count').textContent = `${products.length} product${products.length === 1 ? '' : 's'}${state.q ? ` matching “${state.q}”` : ''}`;
      grid.innerHTML = products.length ? products.map(ST.productCard).join('') : ST.emptyState('search', 'No products found', 'Try a different search or clear the filters.', '<a class="btn btn-secondary" href="/">Clear filters</a>');
    } catch (e) {
      grid.innerHTML = `<div class="alert alert-bad">Could not load products. ${esc(ST.errorText(e))}</div>`;
    }
  }
  async function loadCats() {
    const { categories } = await ST.get('/api/categories');
    const host = document.getElementById('cats');
    const label = (slug) => (slug ? (categories.find((c) => c.slug === slug) || {}).name || 'Products' : 'All products');
    host.innerHTML = `<a href="/" class="${state.category ? '' : 'active'}" data-cat="">All products</a>` + categories.map((c) => `<a href="/?category=${encodeURIComponent(c.slug)}" class="${state.category === c.slug ? 'active' : ''}" data-cat="${esc(c.slug)}">${esc(c.name)}<span>${c.count}</span></a>`).join('');
    document.getElementById('list-title').textContent = state.q ? 'Search results' : label(state.category);
    host.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cat]'); if (!b) return;
      e.preventDefault();
      state.category = b.dataset.cat;
      history.replaceState(null, '', state.category ? `/?category=${encodeURIComponent(state.category)}` : '/');
      host.querySelectorAll('[data-cat]').forEach((c) => c.classList.toggle('active', c === b));
      document.getElementById('list-title').textContent = label(state.category);
      load();
    });
  }
  document.getElementById('grid').addEventListener('click', (e) => {
    const b = e.target.closest('[data-add]'); if (!b) return;
    const p = products.find((x) => x.id === Number(b.dataset.add));
    ST.busy(b, () => ST.addToCart(p, 1)).catch((err) => ST.toast(ST.errorText(err), 'bad'));
  });
  ['sort', 'price', 'instock'].forEach((id) => document.getElementById(id).addEventListener('change', load));
  loadCats(); load();
})();
