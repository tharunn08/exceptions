(function () {
  'use strict';
  const { esc, rupee } = ST;
  const main = document.getElementById('main');
  let user = null;

  async function guestView() {
    const items = ST.guestCart.read();
    if (!items.length) return { items: [], subtotalPaise: 0, shippingPaise: 0, totalPaise: 0 };
    const { products } = await ST.get('/api/products');
    const lines = items.map((i) => { const p = products.find((x) => x.id === i.productId); return p && { productId: p.id, slug: p.slug, name: p.name, image: p.image, quantity: i.quantity, unitPricePaise: p.pricePaise, lineTotalPaise: p.pricePaise * i.quantity, available: p.available, stockIssue: i.quantity > p.available }; }).filter(Boolean);
    const sub = lines.reduce((s, l) => s + l.lineTotalPaise, 0);
    const ship = sub === 0 || sub >= 99900 ? 0 : 4900;
    return { items: lines, subtotalPaise: sub, shippingPaise: ship, totalPaise: sub + ship };
  }

  async function setQty(productId, quantity) {
    if (user && user.role === 'CUSTOMER') await ST.api('PUT', `/api/cart/items/${productId}`, { quantity });
    else {
      let items = ST.guestCart.read();
      items = quantity ? items.map((i) => (i.productId === productId ? { ...i, quantity } : i)) : items.filter((i) => i.productId !== productId);
      ST.guestCart.write(items);
    }
    ST.refreshCartCount();
    render();
  }

  async function render() {
    let cart;
    try { cart = user && user.role === 'CUSTOMER' ? await ST.get('/api/cart') : await guestView(); } catch (e) { main.innerHTML = `<div class="alert alert-bad">${esc(ST.errorText(e))}</div>`; return; }
    if (!cart.items.length) { main.innerHTML = `<div class="card">${ST.emptyState('cart', 'Your cart is empty', 'Browse the store and add something you like.', '<a class="btn" href="/">Start shopping</a>')}</div>`; return; }
    const issues = cart.items.some((i) => i.stockIssue);
    main.innerHTML = `<div class="split">
      <div class="card card-pad">${cart.items.map((i) => `<div class="cart-line">
          <a href="/product.html?slug=${esc(i.slug)}"><img src="${esc(i.image)}" alt=""></a>
          <div><a href="/product.html?slug=${esc(i.slug)}"><b>${esc(i.name)}</b></a><div class="small muted">${rupee(i.unitPricePaise)} each</div>
            ${i.stockIssue ? `<div class="small" style="color:var(--bad)">Only ${i.available} available — reduce quantity</div>` : ''}
            <div class="row" style="margin-top:8px"><div class="qty"><button data-dec="${i.productId}" aria-label="Decrease">−</button><input value="${i.quantity}" readonly aria-label="Quantity"><button data-inc="${i.productId}" aria-label="Increase" ${i.quantity >= 10 ? 'disabled' : ''}>+</button></div><button class="linklike small" data-rm="${i.productId}">Remove</button></div></div>
          <div class="price" style="font-size:16px">${rupee(i.lineTotalPaise)}</div></div>`).join('')}</div>
      <div class="card card-pad">
        <h3>Order summary</h3>
        <div class="summary-line"><span>Subtotal</span><span>${rupee(cart.subtotalPaise)}</span></div>
        <div class="summary-line"><span>Delivery</span><span>${cart.shippingPaise ? rupee(cart.shippingPaise) : 'Free'}</span></div>
        ${cart.shippingPaise ? `<div class="small muted">Add ${rupee(99900 - cart.subtotalPaise)} more for free delivery</div>` : ''}
        <div class="summary-line total"><span>Total</span><span>${rupee(cart.totalPaise)}</span></div>
        <button class="btn btn-lg btn-block" id="checkout" style="margin-top:14px" ${issues ? 'disabled' : ''}>Proceed to checkout</button>
        <div class="small muted" style="margin-top:8px">Stock is reserved for you when the order is confirmed.</div>
      </div></div>`;
    main.querySelectorAll('[data-inc],[data-dec],[data-rm]').forEach((b) => b.addEventListener('click', () => {
      const id = Number(b.dataset.inc || b.dataset.dec || b.dataset.rm);
      const it = cart.items.find((i) => i.productId === id);
      const q = b.dataset.rm ? 0 : it.quantity + (b.dataset.inc ? 1 : -1);
      setQty(id, Math.max(0, Math.min(10, q))).catch((e) => ST.toast(ST.errorText(e), 'bad'));
    }));
    document.getElementById('checkout').addEventListener('click', () => {
      location.href = user && user.role === 'CUSTOMER' ? '/checkout.html' : '/login.html?next=/checkout.html';
    });
  }
  ST.storeChrome('cart').then((u) => { user = u; render(); });
})();
