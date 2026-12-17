(function () {
  'use strict';
  const { esc, rupee } = ST;
  function stockClass(p) { return p.available <= 0 ? 'out' : (p.stockLabel.startsWith('Only') ? 'low' : 'in'); }
  ST.productCard = function productCard(p) {
    const off = Math.round((1 - p.pricePaise / p.mrpPaise) * 100);
    return `<article class="product-card">
      <a class="img" href="/product.html?slug=${encodeURIComponent(p.slug)}"><img src="${esc(p.image)}" alt="${esc(p.name)}" loading="lazy" width="400" height="400"></a>
      <div class="body">
        <div class="row between"><span class="small muted">${esc(p.categoryName)}</span><span class="stars">★ ${p.rating.toFixed(1)}</span></div>
        <a class="name" href="/product.html?slug=${encodeURIComponent(p.slug)}">${esc(p.name)}</a>
        <div class="desc">${esc(p.shortDescription)}</div>
        <div><span class="price">${rupee(p.pricePaise)}</span><span class="mrp">${rupee(p.mrpPaise)}</span><span class="off">${off}% off</span></div>
        <div class="row between"><span class="stock ${stockClass(p)}">${esc(p.stockLabel)}</span>
        <button class="btn btn-sm" data-add="${p.id}" ${p.available <= 0 ? 'disabled' : ''}>Add to cart</button></div>
      </div></article>`;
  };

})();
