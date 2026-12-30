/* =============================================================================
   Holiday decoration: a little snow, a string of lights, bells, a Santa hat on
   the logo and a bear in the menu. It shows itself from 1 December to 6 January
   and does nothing the rest of the year. Only the bear and the bells react to the
   mouse; everything else lets clicks through to the page.
   To drop it, delete this file, festive.css and their two tags in index.html.
   ========================================================================== */
(function () {
  'use strict';

  const now = new Date();
  const month = now.getMonth() + 1;
  if (!(month === 12 || (month === 1 && now.getDate() <= 6))) return;

  const HAT = '<svg viewBox="0 0 40 30"><path d="M5 23C7 9 17 2 25 4c6 1 9 7 10 13l-4 1c-1-4-3-6-6-7 3 4 4 8 4 12z" fill="#d8434a"/><rect x="2" y="21" width="30" height="7" rx="3.5" fill="#f4f4f5"/><circle cx="33.5" cy="19" r="4" fill="#f4f4f5"/></svg>';

  const BELL = '<path d="M0 0c-9 0-13 7-13 16 0 8-2 11-5 14h36c-3-3-5-6-5-14C13 7 9 0 0 0z" fill="#e2b65a"/><path d="M-7 7c-3 4-3 9-3 13" stroke="#f6dfa4" stroke-width="2" fill="none" stroke-linecap="round"/><rect x="-19" y="29" width="38" height="4" rx="2" fill="#c99a3e"/><circle cx="0" cy="36" r="4" fill="#c99a3e"/>';
  const BELLS = '<svg viewBox="0 0 110 84">'
    + '<g transform="translate(38 20)"><g class="festive-bell"><g transform="rotate(14)">' + BELL + '</g></g></g>'
    + '<g transform="translate(72 20)"><g class="festive-bell festive-bell--b"><g transform="rotate(-14)">' + BELL + '</g></g></g>'
    + '<path d="M55 17C44 4 30 6 31 14s14 9 24 3zM55 17C66 4 80 6 79 14s-14 9-24 3z" fill="#d8434a"/><path d="M53 18l-8 17 6-2 4 5zM57 18l8 17-6-2-4 5z" fill="#b5343b"/><circle cx="55" cy="17" r="4.5" fill="#ec6a70"/></svg>';

  const BEAR = '<svg viewBox="0 0 100 104">'
    + '<ellipse cx="50" cy="88" rx="29" ry="22" fill="#96683f"/><ellipse cx="50" cy="92" rx="17" ry="15" fill="#d9b48a"/>'
    + '<g class="festive-paw"><ellipse cx="76" cy="88" rx="6.5" ry="14" fill="#a97849"/><circle cx="76" cy="97" r="3.4" fill="#d9b48a"/></g>'
    + '<circle cx="24" cy="36" r="10" fill="#96683f"/><circle cx="76" cy="36" r="10" fill="#96683f"/><circle cx="24" cy="37" r="5" fill="#d9b48a"/><circle cx="76" cy="37" r="5" fill="#d9b48a"/>'
    + '<circle cx="50" cy="48" r="28" fill="#a97849"/><ellipse cx="50" cy="58" rx="13" ry="10" fill="#e6c9a3"/>'
    + '<g class="festive-eyes"><circle cx="39" cy="46" r="3" fill="#1b1411"/><circle cx="61" cy="46" r="3" fill="#1b1411"/></g><ellipse cx="50" cy="54" rx="4" ry="3" fill="#1b1411"/><path d="M45 60q5 4 10 0" stroke="#1b1411" stroke-width="1.8" fill="none" stroke-linecap="round"/>'
    + '<path d="M25 72q25 12 50 0l1 7q-26 12-52 0z" fill="#d8434a"/><path d="M62 77l9 2-2 18-8-1z" fill="#c2383f"/>'
    + '<path d="M27 29C31 9 47 0 61 3c10 2 16 10 18 20l-6 1c-2-6-5-9-9-10 5 5 8 10 9 15z" fill="#d8434a"/><rect x="22" y="25" width="56" height="9" rx="4.5" fill="#f4f4f5"/><circle cx="79" cy="25" r="5.5" fill="#f4f4f5"/></svg>';

  function add(parent, cls, html) {
    if (!parent) return null;
    const node = document.createElement('div');
    node.className = cls;
    node.setAttribute('aria-hidden', 'true');
    node.innerHTML = html || '';
    parent.appendChild(node);
    return node;
  }

  document.querySelectorAll('.brand .mark').forEach((mark) => add(mark, 'festive-hat', HAT));

  const greeting = document.createElement('span');
  greeting.className = 'festive-greeting';
  greeting.textContent = month === 12 ? 'Happy Christmas' : 'Happy New Year';
  const title = document.querySelector('#topbar-title');
  if (title) title.after(greeting);

  const bulbs = Array.from({ length: 22 }, () => '<i></i>').join('');
  add(document.querySelector('.topbar'), 'festive-lights', bulbs);
  add(document.querySelector('.gate-form'), 'festive-lights', bulbs);
  const bells = [
    add(document.querySelector('.main'), 'festive-bells', BELLS),
    add(document.querySelector('.gate-form'), 'festive-bells', BELLS)
  ];

  const foot = document.querySelector('.nav-foot');
  const bear = add(document.querySelector('.nav'), 'festive-bear', BEAR);
  if (foot && bear) foot.before(bear);

  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

  /** A few small symbols flying out of `node`. Kept on the body so nothing clips them. */
  function burst(node, symbols, colors) {
    const box = node.getBoundingClientRect();
    for (let i = 0; i < 9; i += 1) {
      const bit = add(document.body, 'festive-bit');
      bit.textContent = symbols[i % symbols.length];
      bit.style.cssText = 'left:' + (box.left + box.width / 2) + 'px;top:' + (box.top + box.height / 2) + 'px;color:' + colors[i % colors.length];
      const angle = (i / 9) * Math.PI * 2 + Math.random() * 0.5;
      const reach = 45 + Math.random() * 35;
      bit.animate([
        { transform: 'translate(-50%, -50%) scale(0.4)', opacity: 1 },
        { transform: 'translate(calc(-50% + ' + Math.cos(angle) * reach + 'px), calc(-50% + ' + (Math.sin(angle) * reach - 18) + 'px)) scale(1)', opacity: 0 }
      ], { duration: 900 + Math.random() * 400, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }).onfinish = () => bit.remove();
    }
  }

  /** Clicking plays the big animation once; clicks while it plays are ignored. */
  function playful(node, duration, symbols, colors) {
    if (!node) return;
    node.addEventListener('click', () => {
      if (calm.matches || node.classList.contains('is-playing')) return;
      node.classList.add('is-playing');
      burst(node, symbols, colors);
      setTimeout(() => node.classList.remove('is-playing'), duration);
    });
  }
  bells.forEach((node) => playful(node, 1600, ['♪', '✦', '♫'], ['#e2b65a', '#f6dfa4', '#ec6a70']));
  playful(bear, 1200, ['♥', '❄', '✦'], ['#ec6a70', '#dfe9f7', '#e2b65a']);

  const snow = add(document.body, 'festive-snow');
  for (let i = 0; i < 26; i += 1) {
    const flake = document.createElement('i');
    const size = 2 + Math.random() * 3.5;
    const fall = 11 + Math.random() * 13;
    flake.style.cssText = 'left:' + (Math.random() * 100).toFixed(1) + '%;width:' + size.toFixed(1) + 'px;height:' + size.toFixed(1) + 'px;'
      + 'opacity:' + (0.16 + Math.random() * 0.34).toFixed(2) + ';animation-duration:' + fall.toFixed(1) + 's;animation-delay:-' + (Math.random() * fall).toFixed(1) + 's;'
      + '--drift:' + Math.round(Math.random() * 90 - 45) + 'px';
    snow.appendChild(flake);
  }
})();
