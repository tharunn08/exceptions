(function () {
  'use strict';
  const { esc, field } = ST;
  const main = document.getElementById('main');
  const next = (() => { const n = ST.qs('next') || '/'; return n.startsWith('/') && !n.startsWith('//') ? n : '/'; })();
  ST.storeChrome('login');
  let mode = ST.qs('mode') === 'register' ? 'register' : 'login';

  function render() {
    main.innerHTML = `<div class="card card-pad">
      <div class="row between" style="margin-bottom:16px"><h1 style="margin:0">${mode === 'login' ? 'Welcome back' : 'Create your account'}</h1>
      <div class="pill-tabs"><button type="button" data-m="login" class="${mode === 'login' ? 'on' : ''}">Sign in</button><button type="button" data-m="register" class="${mode === 'register' ? 'on' : ''}">Register</button></div></div>
      <form id="f" novalidate>
        ${mode === 'register' ? field('name', 'Full name', '<input id="f-name" name="name" autocomplete="name" required>') + field('phone', 'Mobile number', '<input id="f-phone" name="phone" inputmode="numeric" autocomplete="tel-national" maxlength="10" placeholder="10-digit mobile" required>') : ''}
        ${field('email', 'Email', '<input id="f-email" name="email" type="email" autocomplete="email" required>')}
        ${field('password', 'Password', `<input id="f-password" name="password" type="password" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}" required>`, mode === 'register' ? 'At least 8 characters with letters and numbers.' : '')}
        <div class="alert alert-bad hidden" id="err"></div>
        <button class="btn btn-lg btn-block" type="submit" style="margin-top:6px">${mode === 'login' ? 'Sign in' : 'Create account'}</button>
      </form>
      <div class="divider"></div>
      <div class="small muted">Demo customer account: <span class="mono">priya@shiptrack.demo</span> — password is in the project's deployment notes. Staff use the <a href="/admin/">operations portal</a> or <a href="/agent/">agent app</a>.</div>
    </div>`;
    main.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => { mode = b.dataset.m; render(); }));
    const f = document.getElementById('f');
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      const err = document.getElementById('err'); err.classList.add('hidden');
      f.querySelectorAll('.field').forEach((x) => { x.classList.remove('invalid'); x.querySelector('.err').textContent = ''; });
      const data = Object.fromEntries(new FormData(f));
      try {
        await ST.busy(btn, () => ST.post(mode === 'login' ? '/api/auth/login' : '/api/auth/register', mode === 'login' ? { ...data, portal: 'CUSTOMER' } : data));
        await ST.me(true);
        try { await ST.mergeGuestCart(); } catch (_) { /* cart merge best-effort */ }
        location.href = next;
      } catch (ex) {
        ST.showFieldErrors(f, ex);
        err.textContent = ST.errorText(ex); err.classList.remove('hidden');
      }
    });
  }
  ST.me().then((u) => { if (u && u.role === 'CUSTOMER') location.href = next; else render(); });
  void esc;
})();
