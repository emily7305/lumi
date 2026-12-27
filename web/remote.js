/* Lumi on your phone.
   On the PC: the "Your phone" card in Settings (turn phone access on, pair a phone, remove one).
   On a paired phone: the PC button and its sheet, the "working now" strip, and what happens when the PC can't be reached.

   Nothing here shows until the server offers phone access: GET /api/config must say "phone": true (the card), and a page
   served to a paired phone carries <meta name="lumi-remote" content='{"pc":"…","phone":"…","code":true}'> (the rest).
   The calls it makes are listed in mobile/PLAN.md, under "What the server has to answer".
   Uses from app.js: REMOTE, $, api, esc, toast, toastError, askConfirm, openDialog, showView, announce, STUDIO_TOKEN. */
'use strict';

// ---- copying on a plain http address
// Browsers only offer navigator.clipboard on https and on the PC itself. Over home Wi-Fi the older way still works.
if (!navigator.clipboard) Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => {
  const box = document.createElement('textarea'); box.value = text; box.className = 'sr-only'; box.readOnly = true;
  document.body.append(box); box.select(); box.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy'); box.remove();
  if (!ok) throw new Error('This browser didn\'t allow copying.');
} } });

// ---- QR code
/** The modules of a QR code (rows of true/false) for up to 106 bytes: byte mode, medium error correction, versions 1 to 6. */
function qrMatrix(text) {
  const data = new TextEncoder().encode(text);
  const V = [[10, 1, 16], [16, 1, 28], [26, 1, 44], [18, 2, 32], [24, 2, 43], [16, 4, 27]];   // error bytes per block, blocks, data bytes per block
  const v = V.findIndex(([, n, d]) => data.length <= n * d - 2);
  if (v < 0) throw new Error('That address is too long for a code.');
  const [ecLen, blocks, per] = V[v], size = 21 + 4 * v, total = blocks * per;
  const bits = [], put = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push(x >> i & 1); };
  put(4, 4); put(data.length, 8); data.forEach(b => put(b, 8)); put(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; words.length < total; i++) words.push(i % 2 ? 17 : 236);
  // error correction bytes (Reed-Solomon over GF(256))
  const exp = [1], log = [];
  for (let i = 1; i < 255; i++) { const x = exp[i - 1] * 2; exp[i] = x > 255 ? x ^ 285 : x; }
  exp.forEach((x, i) => { log[x] = i; });
  const mul = (a, b) => a && b ? exp[(log[a] + log[b]) % 255] : 0;
  let gen = [1];
  for (let i = 0; i < ecLen; i++) { const next = [...gen, 0]; gen.forEach((g, j) => { next[j + 1] ^= mul(g, exp[i]); }); gen = next; }
  const parts = Array.from({ length: blocks }, (_, b) => words.slice(b * per, (b + 1) * per));
  const ecs = parts.map(p => {
    const r = [...p, ...Array(ecLen).fill(0)];
    for (let i = 0; i < per; i++) { const c = r[i]; if (c) gen.forEach((g, j) => { r[i + j] ^= mul(g, c); }); }
    return r.slice(per);
  });
  const out = [];
  for (let i = 0; i < per; i++) parts.forEach(p => out.push(p[i]));
  for (let i = 0; i < ecLen; i++) ecs.forEach(e => out.push(e[i]));
  // the fixed patterns; null = free for data
  const M = Array.from({ length: size }, () => Array(size).fill(null));
  const finder = (r, c) => { for (let y = -1; y <= 7; y++) for (let x = -1; x <= 7; x++) {
    if (M[r + y]?.[c + x] === undefined) continue;
    const d = Math.max(Math.abs(y - 3), Math.abs(x - 3)); M[r + y][c + x] = d !== 2 && d !== 4; } };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  if (v) { const a = size - 7; for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) M[a + y][a + x] = Math.max(Math.abs(y), Math.abs(x)) !== 1; }
  for (let i = 8; i < size - 8; i++) M[6][i] = M[i][6] = i % 2 === 0;
  const format = [];   // where each of the 15 format bits goes (it is written twice)
  for (let i = 0; i < 15; i++) format.push([
    i < 6 ? [i, 8] : i < 8 ? [i + 1, 8] : i === 8 ? [8, 7] : [8, 14 - i],
    i < 8 ? [8, size - 1 - i] : [size - 15 + i, 8]]);
  format.flat().forEach(([r, c]) => { M[r][c] = false; }); M[size - 8][8] = true;
  const free = [];
  for (let c = size - 1, up = true; c > 0; c -= 2, up = !up) {
    if (c === 6) c--;
    for (let i = 0; i < size; i++) for (const x of [c, c - 1]) { const r = up ? size - 1 - i : i; if (M[r][x] === null) free.push([r, x]); }
  }
  const MASKS = [(r, c) => (r + c) % 2, r => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2,
    (r, c) => r * c % 2 + r * c % 3, (r, c) => (r * c % 2 + r * c % 3) % 2, (r, c) => ((r + c) % 2 + r * c % 3) % 2];
  let best = null, bestScore = Infinity;
  MASKS.forEach((mask, k) => {
    const m = M.map(r => [...r]);
    free.forEach(([r, c], i) => { m[r][c] = !!(((out[i >> 3] ?? 0) >> (7 - i % 8) & 1) ^ (mask(r, c) === 0 ? 1 : 0)); });
    let f = k << 10;
    for (let i = 14; i >= 10; i--) if (f >> i & 1) f ^= 0x537 << (i - 10);
    f = (k << 10 | f) ^ 0x5412;
    format.forEach((spots, i) => spots.forEach(([r, c]) => { m[r][c] = !!(f >> i & 1); }));
    // fewer long runs and solid squares read better
    let score = 0;
    for (const g of [m, m[0].map((_, c) => m.map(r => r[c]))]) for (const row of g) {
      let run = 1;
      for (let i = 1; i <= size; i++) { if (row[i] === row[i - 1]) run++; else { if (run >= 5) score += run - 2; run = 1; } }
    }
    for (let r = 1; r < size; r++) for (let c = 1; c < size; c++) if (m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3;
    if (score < bestScore) { best = m; bestScore = score; }
  });
  return best;
}
function qrSvg(text) {
  const m = qrMatrix(text), n = m.length + 8;
  const d = m.map((r, y) => r.map((on, x) => on ? `M${x + 4} ${y + 4}h1v1h-1z` : '').join('')).join('');
  return `<svg class="qr" viewBox="0 0 ${n} ${n}" role="img" aria-label="QR code that opens Lumi on your phone" shape-rendering="crispEdges"><path d="${d}"/></svg>`;
}

const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'} ago`;
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 60 ? many(m, 'minute') : m < 1440 ? many(Math.round(m / 60), 'hour') : many(Math.round(m / 1440), 'day'); };
function tsHelp(ts) {
  if (ts.help === 'taken') return 'Another program on this PC already uses this Tailscale address. Turn it off first.';
  if (/^https:\/\/login\.tailscale\.com\//.test(ts.help)) return `Tailscale needs your approval. <a href="${esc(ts.help)}" target="_blank" rel="noopener">Open its page</a>, approve the request, then press the button again.`;
  return 'Turn on HTTPS certificates in your Tailscale settings. Lumi then adds one private address.';
}
const phoneDo = body => api('/api/phone/do', { json: body });

// ==== On the PC: the "Your phone" card
let phoneState = null, phoneRoute = 'home', phoneTick = null;
async function loadPhoneCard() {
  try { phoneState = await api('/api/phone'); } catch (e) { return toastError("Couldn't check phone access", e); }
  drawPhoneCard();
}
function drawPhoneCard() {
  const s = phoneState, card = $('#phoneCard'); card.hidden = false; clearInterval(phoneTick);
  window.phoneAccessOn = s.on;
  const top = `<h3 id="setPhoneH">Your phone</h3>
    <p class="set-hint">Use Lumi from your phone while this PC does the work. Your data stays on this PC. Changes in this section are saved immediately.</p>`;
  if (!s.on) { card.innerHTML = `${top}<div class="mt-2"><button type="button" class="btn" data-ph="on" data-asset="A057">Turn on phone access</button></div>`; return; }
  const away = phoneRoute === 'away', ts = s.tailscale, ready = away ? ts.https : !!s.address, address = away ? ts.address : s.address;
  const step = (ok, words, more) => `<li><span class="lamp ${ok ? 'done' : ''}" aria-hidden="true"></span><span>${words}${ok ? '<span class="sr-only"> (done)</span>' : `<span class="set-hint">${more}</span>`}</span></li>`;
  const phones = s.phones.map(p => `<li><span class="lamp ${p.online ? 'done' : ''}" aria-hidden="true"></span>
      <span class="grow"><b>${esc(p.name)}</b><span class="set-hint">${p.online ? 'Connected now' : 'Last connected ' + ago(p.seen)}</span></span>
      <button type="button" class="btn tiny" data-remove="${esc(p.id)}" aria-label="Remove ${esc(p.name)}">Remove…</button></li>`).join('');
  card.innerHTML = `${top}
    <p class="ph-on"><span class="lamp done" aria-hidden="true"></span>Phone access is on</p>
    <div class="seg" role="group" aria-label="Where you use your phone">
      <button type="button" data-route="home" class="${away ? '' : 'active'}" aria-pressed="${!away}">At home</button>
      <button type="button" data-route="away" class="${away ? 'active' : ''}" aria-pressed="${away}">Away from home</button></div>
    ${away ? `<p class="set-hint mt-2">Uses Tailscale, a free third-party app that connects your devices over a private, encrypted network. It needs an account. Lumi is not open to the public internet.</p>
      <ul class="ph-steps">${step(ts.installed, 'Tailscale is installed on this PC', 'Get it from tailscale.com, then press Check again.')}
        ${step(ts.signed_in, 'Tailscale is signed in', 'Open Tailscale on this PC and sign in. Do the same on your phone.')}
        ${step(ts.https, 'The secure address is ready', `${tsHelp(ts)}`)}</ul>
      ${ready ? '' : `<button type="button" class="btn" data-ph="check" data-asset="A020">${ts.signed_in ? 'Set up the address' : 'Check again'}</button>`}` : ''}
    ${!away && !ready ? `<p class="set-hint mt-2">${esc(s.problem || 'Opening the address on your home network…')} Lumi keeps looking.</p>` : ''}
    ${ready ? `<div class="ph-pair">${qrSvg(`${address}/pair#${s.code}`)}
      <div><ol class="ph-how"><li>${away ? 'Open Tailscale on your phone and check it is on.' : 'Put your phone on the same Wi-Fi as this PC. If Windows asks, allow Lumi on private networks.'}</li><li>Point its camera at the code and open the link.</li></ol>
        <p class="set-hint">Without a camera, open this address on the phone and enter the code.</p>
        <p class="ph-addr">${esc(address)}</p>
        <p class="ph-code" aria-label="Code ${s.code.split('').join(' ')}">${s.code.slice(0, 3)} ${s.code.slice(3)}</p>
        <div class="row gap"><button type="button" class="btn tiny" data-ph="new_code" data-asset="A020">New code</button><span class="set-hint" id="phLeft"></span></div></div></div>
      ${away ? '' : '<p class="set-hint mt-2">Only use this on Wi-Fi you trust, because the connection isn\'t encrypted. On shared Wi-Fi, use Away from home.</p>'}` : ''}
    <h4 class="ph-h">Paired phones</h4>
    ${phones ? `<ul class="ph-list">${phones}</ul>` : '<p class="set-hint">No paired phones.</p>'}
    <label class="checkline mt-3"><input type="checkbox" data-opt="code" ${s.opts.code ? 'checked' : ''} aria-describedby="hPhCode"> Let phones use the Code tab</label>
    <p class="set-hint" id="hPhCode">The coding agent can change files and run commands on this PC. Keep this off if other people use your phone.</p>
    <label class="checkline mt-2"><input type="checkbox" data-opt="awake" ${s.opts.awake ? 'checked' : ''}> Keep this PC awake while phone access is on</label>
    <div class="mt-3"><button type="button" class="btn ghost" data-ph="off">Turn off phone access</button></div>`;
  const left = () => {
    const el = $('#phLeft'); if (!el) return clearInterval(phoneTick);
    const n = Math.max(0, Math.round((phoneState.code_until - Date.now()) / 1000));
    el.textContent = n ? `Single use. Expires in ${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` : 'This code has expired. Press New code.';
    card.querySelector('.ph-pair').classList.toggle('stale', !n);
  };
  left(); phoneTick = setInterval(left, 1000);
}
$('#phoneCard').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || REMOTE) return;
  if (b.dataset.route) { phoneRoute = b.dataset.route; drawPhoneCard(); $(`#phoneCard [data-route="${phoneRoute}"]`).focus(); return; }
  let body = null;
  if (b.dataset.remove) {
    const p = phoneState.phones.find(x => x.id === b.dataset.remove);
    if (!await askConfirm('It stops working right away. To use it again, pair it with a new code.', { title: `Remove ${p.name}?`, ok: 'Remove phone', danger: true })) return;
    body = { action: 'remove', id: p.id };
  } else if (b.dataset.ph === 'off') {
    if (phoneState.phones.some(p => p.online) && !await askConfirm('The phone that is connected now loses its connection. Paired phones are remembered for next time.', { title: 'Turn off phone access?', ok: 'Turn off' })) return;
    body = { action: 'off' };
  } else if (b.dataset.ph) body = { action: b.dataset.ph };
  if (!body) return;
  b.disabled = true;
  try { phoneState = await phoneDo(body); drawPhoneCard(); announce(phoneState.on ? 'Phone access is on' : 'Phone access is off'); }
  catch (err) { b.disabled = false; toastError("Couldn't change phone access", err); }
});
$('#phoneCard').addEventListener('change', async e => {
  const o = e.target.dataset.opt; if (!o || REMOTE) return;
  try { phoneState = await phoneDo({ action: 'opts', [o]: e.target.checked }); }
  catch (err) { e.target.checked = !e.target.checked; toastError("Couldn't change that setting", err); }
});
if (!REMOTE) {
  api('/api/config').then(c => { if (c.phone) loadPhoneCard(); }, () => {});
  setInterval(async () => {   // a phone that just paired, a code that was used, a new address
    if (!phoneState?.on || document.hidden || !$('#phoneCard').offsetParent || $('#phoneCard button:disabled')) return;
    try {
      const s = await api('/api/phone'), plain = x => JSON.stringify({ ...x, phones: x.phones.map(p => ({ ...p, seen: p.online || Math.round(p.seen / 60000) })) });
      if (plain(s) === plain(phoneState)) return;
      const had = document.activeElement?.closest('#phoneCard') && (document.activeElement.dataset.ph || ''), paired = s.phones.find(p => !phoneState.phones.some(o => o.id === p.id));
      phoneState = s; drawPhoneCard();
      if (had) $(`#phoneCard [data-ph="${had}"]`)?.focus();
      if (paired) toast(`${paired.name} is paired.`, { kind: 'ok' });
    } catch { /* the next look tells */ }
  }, 3000);
}

// ==== On a paired phone
if (REMOTE) {
  const root = document.documentElement, pc = REMOTE.pc || 'Your PC', btn = $('#pcBtn'), secure = location.protocol === 'https:';
  root.classList.add('remote');
  btn.hidden = false; $('.pc-name', btn).textContent = pc;
  $('#sideMore').textContent = 'Chats'; $('#sidePanel .panel-head span').textContent = 'Chats';

  // ---- the sheet: this PC, what it is doing, its services and graphics memory
  const sheet = document.createElement('div'); sheet.id = 'pcSheet'; sheet.className = 'pc-back'; sheet.hidden = true;
  const homeHelp = /iPhone|iPad/.test(navigator.userAgent) ? 'In Safari, tap Share, then Add to Home Screen.'
    : secure ? 'Open the browser menu, then tap Add to home screen or Install app.'
      : 'Open the browser menu, then tap Add to home screen. Over home Wi-Fi this makes a shortcut that opens in the browser. The Away from home address opens in its own window.';
  sheet.innerHTML = `<section class="pc-sheet" role="dialog" aria-modal="true" aria-labelledby="pcTitle" tabindex="-1">
    <div class="pc-head"><div><h2 id="pcTitle">${esc(pc)}</h2><p id="pcLink"></p></div><button type="button" class="btn ghost" id="pcClose" aria-label="Close" data-asset="A013"></button></div>
    <h3>Working now</h3><div id="pcNow"></div>
    <h3>On the PC</h3><div id="pcStatus"></div>
    <details class="set-fold" id="pcHome"><summary>Put Lumi on your home screen</summary><p class="set-hint">${homeHelp}</p></details>
    <button type="button" class="btn danger" id="pcLeave">Disconnect this phone…</button></section>`;
  document.body.append(sheet);
  $('#pcStatus').append($('.status'));
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('#pcHome').remove();
  const openSheet = () => { sheet.hidden = false; btn.setAttribute('aria-expanded', 'true'); $('.pc-sheet', sheet).focus({ preventScroll: true }); poll(); };
  const closeSheet = () => { if (sheet.hidden) return; sheet.hidden = true; btn.setAttribute('aria-expanded', 'false'); btn.focus({ preventScroll: true }); };
  btn.onclick = openSheet; $('#pcClose').onclick = closeSheet;
  sheet.addEventListener('click', e => { if (e.target === sheet) closeSheet(); });
  sheet.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); closeSheet(); }
    if (e.key !== 'Tab') return;   // keep focus inside
    const all = [...sheet.querySelectorAll('button, summary')].filter(x => x.offsetParent && !x.disabled), i = all.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); all.at(-1).focus(); } else if (!e.shiftKey && i === all.length - 1) { e.preventDefault(); all[0].focus(); }
  });
  $('#pcLeave').onclick = async () => {
    if (!await askConfirm('Your chats and pictures stay on the PC. To come back, pair this phone again with a new code.', { title: 'Disconnect this phone?', ok: 'Disconnect', danger: true })) return;
    try { await phoneDo({ action: 'leave' }); location.href = '/pair'; } catch (e) { toastError("Couldn't disconnect", e); }
  };

  // ---- the strip above the tabs, and the note when the PC can't be reached
  const strip = document.createElement('button'); strip.type = 'button'; strip.id = 'nowStrip'; strip.hidden = true;
  const lost = document.createElement('div'); lost.id = 'linkNote'; lost.setAttribute('role', 'status'); lost.hidden = true;
  lost.innerHTML = `<span class="lamp bad" aria-hidden="true"></span><span class="grow">Can't reach ${esc(pc)}. Lumi keeps trying.</span><button type="button" class="btn tiny" id="linkWhy">Troubleshoot</button>`;
  $('#sidebar').after(lost); $('#app').append(strip);
  $('#linkWhy').onclick = () => openDialog({ title: `Can't reach ${pc}`, okOnly: true, ok: 'OK',
    html: `<ul class="ph-check"><li>The PC is on and awake.</li><li>Lumi is open on the PC, with phone access on.</li><li>${secure ? 'Tailscale is on, on both the phone and the PC.' : 'This phone is on the same Wi-Fi as the PC.'}</li></ul><p>You can keep reading what is on screen. Work the PC already started carries on.</p>` });

  let now = [], misses = 0, polling = false;
  const bar = i => i.pct == null ? '' : `<div class="pbar" role="progressbar" aria-label="${esc(i.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(i.pct)}"><div style="width:${+i.pct}%"></div></div>`;
  function drawNow() {
    const waiting = now.find(i => i.kind === 'approval'), first = waiting || now[0];
    strip.hidden = !first; root.classList.toggle('has-strip', !!first);
    if (first) {
      strip.className = waiting ? 'waiting' : '';
      strip.innerHTML = `<span class="lamp working" aria-hidden="true"></span><span class="grow ellipsis"><b>${esc(first.label)}</b>${first.detail ? ` · ${esc(first.detail)}` : ''}</span>${now.length > 1 ? `<span class="muted">${now.length - 1} more</span>` : ''}${bar(first)}`;
    }
    $('#pcNow').innerHTML = now.map(i => `<div class="pc-item"><div class="grow"><b>${esc(i.label)}</b><p class="set-hint">${esc(i.detail || '')}</p>${bar(i)}</div>
      <button type="button" class="btn tiny" data-go="${esc(i.view)}" aria-label="Show ${esc(i.label)}">Show</button></div>`).join('') || '<p class="set-hint">Nothing is running.</p>';
  }
  strip.onclick = () => { const a = now.find(i => i.kind === 'approval'); if (a) showView(a.view); else openSheet(); };
  $('#pcNow').onclick = e => { const b = e.target.closest('[data-go]'); if (b) { closeSheet(); showView(b.dataset.go); } };
  function setLink(ok) {
    const was = root.classList.contains('link-lost');
    root.classList.toggle('link-lost', !ok); lost.hidden = ok;
    $('.lamp', btn).className = 'lamp ' + (ok ? 'done' : 'bad'); btn.setAttribute('aria-label', `${pc}, ${ok ? 'connected' : "can't be reached"}`);
    $('#pcLink').innerHTML = `<span class="lamp ${ok ? 'done' : 'bad'}" aria-hidden="true"></span>${ok ? (secure ? 'Connected, encrypted' : 'Connected over home Wi-Fi') : "Can't be reached"}`;
    if (was && ok) toast(`Connected to ${pc} again.`, { kind: 'ok' });
    if (was && ok) refreshStatus();
  }
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await fetch('/api/phone/now', { headers: { 'X-Studio-Token': STUDIO_TOKEN }, signal: AbortSignal.timeout(6000) });
      if (r.status === 401) { location.href = '/pair'; return; }   // removed on the PC
      if (r.status === 403) { await refreshToken(); return; }   // Lumi was restarted
      if (!r.ok) throw new Error('HTTP ' + r.status);
      now = (await r.json()).items || []; misses = 0; setLink(true); drawNow();
    } catch { if (++misses > 1 || !navigator.onLine) setLink(false); }
    finally { polling = false; }
  }
  setLink(true); drawNow(); poll();
  setInterval(() => { if (!document.hidden) poll(); }, 4000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  addEventListener('offline', () => setLink(false)); addEventListener('online', poll);
  // nothing you typed is lost to a dropped connection: buttons that need the PC wait until it is back
  document.addEventListener('click', e => {
    if (!root.classList.contains('link-lost') || !e.target.closest('#sendBtn, #rpSend, #cSend, #genBtn, #trGo, #enhanceBtn')) return;
    e.preventDefault(); e.stopPropagation(); toast(`${pc} can't be reached right now. What you typed stays here.`, { kind: 'warn' });
  }, true);

  // ---- things that open a window on the PC, or stop it, don't belong on a phone (hidden in style.css)
  $('#cwPath').placeholder = 'Folder path on the PC';
  document.addEventListener('click', e => {   // the folder window would open on the PC: go to the path box instead
    if (!e.target.closest('[data-open-folder]')) return;
    e.stopPropagation(); if ($('#cSideToggle').offsetParent) $('#cSideToggle').click(); $('#cwPath').focus();
  }, true);
  const card = $('#phoneCard'); card.hidden = false;
  card.innerHTML = `<h3 id="setPhoneH">This phone</h3><p class="set-hint">${esc(REMOTE.phone || 'This phone')} is paired with ${esc(pc)}. Pair or remove phones in Settings on the PC.</p>
    <div class="mt-2"><button type="button" class="btn" id="phShow" data-asset="A058">Show the PC</button></div>`;
  $('#phShow').onclick = openSheet;
  if (!REMOTE.code) {
    const note = document.createElement('div'); note.className = 'c-empty code-off';
    note.innerHTML = `<h2><span class="lamp" aria-hidden="true"></span>The Code tab is off for phones</h2><div>The coding agent can change files and run commands on ${esc(pc)}, so it starts switched off here. To use it, open Settings on the PC, go to Your phone and tick “Let phones use the Code tab”.</div>`;
    $('#view-code').append(note); root.classList.add('no-code');
  }
}
