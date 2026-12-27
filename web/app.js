/* Lumi: chat with Ollama + image generation with ComfyUI.
   All requests go through the local server.py proxy (/ollama/*, /comfy/*). */
'use strict';

// ---- utils
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Friendly model names: "hf.co/bartowski/foo_Qwen3-27B-GGUF:IQ2_M" -> "foo_Qwen3-27B · IQ2_M" (the full name stays in value/tooltip)
const niceModel = m => { const s = String(m || ''); const [base, tag] = s.split(/:(?=[^/]*$)/); const name = base.split('/').pop().replace(/[-_.]?GGUF$/i, '');
  return tag && tag !== 'latest' ? `${name} · ${tag}` : name; };
const modelOption = m => `<option value="${esc(m)}" title="${esc(m)}">${esc(niceModel(m))}</option>`;
/** A touch screen: putting the cursor in a box would throw the keyboard up over what you came to read. */
const onTouch = () => matchMedia('(hover: none)').matches;
/** Enter sends from a keyboard. On a phone, Return starts a new line and the Send button sends (Ctrl + Enter still works). */
const enterSends = e => e.key === 'Enter' && !e.shiftKey && !e.isComposing
  && (e.ctrlKey || e.metaKey || !matchMedia('(hover: none), (pointer: coarse)').matches);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- number steppers
// Replaces the browser's grey up/down arrows on every number box with soft pink ones (hold to repeat),
// for boxes that exist now and ones rendered later. The arrow keys and typing work as before.
function enhanceNumber(inp) {
  if (inp.closest('.num')) return;
  const w = document.createElement('span');
  w.className = 'num';
  if (inp.style.width) { w.style.width = inp.style.width; inp.style.width = ''; w.classList.add('fixed'); }
  inp.replaceWith(w); w.appendChild(inp);
  w.insertAdjacentHTML('beforeend', '<span class="num-btns" aria-hidden="true"><button type="button" tabindex="-1" data-d="1" title="Increase" data-asset="A015"></button><button type="button" tabindex="-1" data-d="-1" title="Decrease" data-asset="A015"></button></span>');
}
function stepNumber(inp, d) {
  if (inp.disabled || inp.readOnly) return;
  try { d > 0 ? inp.stepUp() : inp.stepDown(); } catch { inp.value = (+inp.value || 0) + d; }
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new Event('change', { bubbles: true }));
}
let numHold = null;
document.addEventListener('pointerdown', e => {
  const b = e.target.closest('.num-btns button'); if (!b || e.button !== 0) return;
  e.preventDefault();
  const inp = b.closest('.num').querySelector('input'), d = +b.dataset.d;
  stepNumber(inp, d);
  clearTimeout(numHold); clearInterval(numHold);
  numHold = setTimeout(() => { numHold = setInterval(() => stepNumber(inp, d), 70); }, 400);
});
['pointerup', 'pointercancel', 'blur'].forEach(t => (t === 'blur' ? window : document).addEventListener(t, () => { clearTimeout(numHold); clearInterval(numHold); numHold = null; }));
$$('input[type=number]').forEach(enhanceNumber);
new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) {
  if (n.matches('input[type=number]')) enhanceNumber(n); else n.querySelectorAll?.('input[type=number]').forEach(enhanceNumber);
} }).observe(document.body, { childList: true, subtree: true });

// ---- accessibility layer
// Rows, cards and images that act on click are rendered all over the app as <div>/<img>. This makes every one of
// them reachable and operable from the keyboard, names icon-only controls, and gives images a text alternative,
// for markup that exists now and markup rendered later.
const A11Y_CLICKABLE = '.conv, .tr-item, .ws, .tn, img[data-full], .ref.add, .tr-thumb[data-u]';
function a11yAlt(img) {
  if (img.hasAttribute('alt')) return;
  const info = img.dataset.info || img.title;
  if (info) { img.alt = info.split('\n')[0].slice(0, 140); return; }
  const tf = img.closest('[data-tf]')?.dataset.tf;
  if (tf) { img.alt = 'Training image ' + tf; return; }
  const cell = img.closest('[data-c]')?.dataset.c;
  if (cell) { img.alt = 'Test render: ' + cell; return; }
  if (img.closest('.msg.user, .att')) { img.alt = 'Image you attached'; return; }
  if (img.closest('.ref')) { img.alt = 'Image to edit or reference'; return; }
  img.alt = img.closest('.gitem, .tr-thumb, .msg') ? 'Generated image' : '';
}
function a11yName(el) {
  if (el.matches('button') && !el.hasAttribute('aria-label') && el.title && !/[A-Za-z]{2,}/.test(el.textContent)) el.setAttribute('aria-label', el.title);
  if (el.matches('input, select, textarea') && !el.hasAttribute('aria-label') && !el.labels?.length) {
    const name = el.title || el.placeholder;
    if (name) el.setAttribute('aria-label', name.replace(/[……]+$/, ''));
  }
  if (el.matches(A11Y_CLICKABLE) && !el.matches('button, a, input, select, textarea')) {
    if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
    if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
    const nameEl = el.querySelector(':scope > .n, :scope > .t');
    const small = nameEl?.querySelector('small')?.textContent.trim();
    const label = nameEl && [[...nameEl.childNodes].filter(n => n.nodeName !== 'SMALL').map(n => n.textContent).join('').trim(), small].filter(Boolean).join(', ');
    if (label && !el.hasAttribute('aria-label')) el.setAttribute('aria-label', label + (el.dataset.l ? ': use in Images' : ''));
    if (el.matches('img[data-full]') && !el.hasAttribute('aria-label')) el.setAttribute('aria-label', 'Open larger: ' + (el.alt || 'image'));
  }
  if (el.matches('img')) a11yAlt(el);
}
function a11yScan(root) {
  if (root.nodeType !== 1) return;
  a11yName(root);
  root.querySelectorAll('button[title], input, select, textarea, img, ' + A11Y_CLICKABLE).forEach(a11yName);
}
new MutationObserver(muts => { for (const m of muts) m.addedNodes.forEach(a11yScan); })
  .observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('DOMContentLoaded', () => a11yScan(document.body));
if (document.body) a11yScan(document.body);
// Enter / Space on a role="button" element that isn't a real button acts like a click.
document.addEventListener('keydown', e => {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat) return;
  const t = e.target;
  if (!(t instanceof HTMLElement) || t.matches('button, a, input, select, textarea, summary') || t.getAttribute('role') !== 'button') return;
  e.preventDefault(); t.click();
});
// Screen-reader announcements for short status messages.
function announce(text) {
  const live = document.getElementById('srLive'); if (!live) return;
  live.textContent = ''; setTimeout(() => { live.textContent = text; }, 30);
}

// ---- dialogs and toasts
// In-app replacements for the browser's confirm()/alert()/prompt(): Night Garden styled, keyboard-friendly,
// and non-blocking for everything that is only information. Questions that protect data use askConfirm();
// errors and notes use toast(), which never stops the app.
const dlgQueue = [];
function openDialog({ title, message, html = null, ok = 'OK', cancel = 'Cancel', danger = false, input = null, okOnly = false }) {
  return new Promise(resolve => {
    const run = () => {
      const back = document.createElement('div');
      back.className = 'dlg-back';
      const id = 'dlg' + uid();
      back.innerHTML = `<div class="dlg" role="${okOnly ? 'alertdialog' : 'dialog'}" aria-modal="true" aria-labelledby="${id}t" aria-describedby="${id}m">
          ${title ? `<h2 class="dlg-title" id="${id}t">${esc(title)}</h2>` : ''}
          <div class="dlg-msg" id="${id}m">${html ?? esc(message || '').replace(/\n/g, '<br>')}</div>
          ${input?.multiline ? `<textarea class="input dlg-input" rows="${input.rows || 12}" aria-label="${esc(input.label || title || 'Text')}">${esc(input.value ?? '')}</textarea>
            <div class="dlg-err" role="alert" hidden></div>` : input ? `<input class="input dlg-input" type="text" spellcheck="false" aria-label="${esc(input.label || title || 'Name')}" value="${esc(input.value ?? '')}">
            <div class="dlg-err" role="alert" hidden></div>` : ''}
          <div class="dlg-btns">
            ${okOnly ? '' : `<button type="button" class="btn ghost" data-dlg="no">${esc(cancel)}</button>`}
            <button type="button" class="btn ${danger ? 'danger solid' : 'primary'}" data-dlg="yes">${esc(ok)}</button>
          </div></div>`;
      if (!title) back.querySelector('.dlg').setAttribute('aria-labelledby', id + 'm');
      const prevFocus = document.activeElement;
      document.body.appendChild(back);
      const box = back.querySelector('.dlg'), field = back.querySelector('.dlg-input'), err = back.querySelector('.dlg-err');
      const finish = val => {
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        if (prevFocus && document.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
        resolve(val);
        dlgQueue.shift(); dlgQueue[0]?.();
      };
      const accept = () => {
        if (!field) return finish(true);
        const v = field.value.trim();
        const problem = !v && !input.allowEmpty ? 'Please type a name.' : input.validate?.(v);
        if (problem) { err.textContent = problem; err.hidden = false; field.setAttribute('aria-invalid', 'true'); field.focus(); return; }
        finish(v);
      };
      const onKey = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(field ? null : (okOnly ? undefined : false)); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target === field) { e.preventDefault(); e.stopPropagation(); accept(); }   // Ctrl+Enter saves a multi-line box
        else if (e.key === 'Enter' && !e.shiftKey && (e.target === field || e.target.closest?.('.dlg') === box) && !e.target.matches('button, textarea')) { e.preventDefault(); e.stopPropagation(); accept(); }
        else if (e.key === 'Tab') {   // keep focus inside the dialog
          const items = [...box.querySelectorAll('button, input, textarea')];
          const i = items.indexOf(document.activeElement);
          if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
          else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
        }
      };
      document.addEventListener('keydown', onKey, true);
      back.addEventListener('mousedown', e => { if (e.target === back) finish(field ? null : (okOnly ? undefined : false)); });
      back.querySelector('[data-dlg="yes"]').onclick = accept;
      back.querySelector('[data-dlg="no"]')?.addEventListener('click', () => finish(field ? null : false));
      field?.addEventListener('input', () => { err.hidden = true; field.removeAttribute('aria-invalid'); });
      if (field?.tagName === 'TEXTAREA') { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
      else if (field) { field.focus(); field.select(); }
      else back.querySelector(danger ? '[data-dlg="no"]' : '[data-dlg="yes"]').focus();   // risky actions default to Cancel
    };
    dlgQueue.push(run);
    if (dlgQueue.length === 1) run();
  });
}
/** Ask before doing something. Resolves true/false. `danger` styles OK as a destructive action and focuses Cancel. */
const askConfirm = (message, opts = {}) => openDialog({ message, ...opts });
/** Ask for a short text. Resolves the trimmed text, or null if cancelled. `validate(v)` returns an error message or ''. */
const askText = (title, value = '', opts = {}) => openDialog({ title, message: opts.message || '', ok: opts.ok || 'Save',
  input: { value, validate: opts.validate, label: opts.label || title } });
/** An important message the user must read before going on (rare: prefer toast). */
const showMessage = (message, opts = {}) => openDialog({ message, okOnly: true, ok: 'OK', ...opts });

/** Non-blocking note in the corner. kind: 'info' | 'ok' | 'error' | 'warn'. action: {label, fn} adds a button (e.g. Undo, Retry). */
function toast(message, { kind = 'info', action = null, timeout } = {}) {
  let host = document.getElementById('toasts');
  if (!host) { host = document.createElement('div'); host.id = 'toasts'; document.body.appendChild(host); }
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const iconAsset = { ok: 'A030', error: 'A031', warn: 'A031', info: 'A032' }[kind] || 'A032';
  t.innerHTML = `<span class="toast-ic" data-asset="${iconAsset}" aria-hidden="true"></span><div class="toast-msg">${esc(message).replace(/\n/g, '<br>')}</div>
    ${action ? `<button type="button" class="btn tiny">${esc(action.label)}</button>` : ''}
    <button type="button" class="toast-x" aria-label="Dismiss" data-asset="A013">Close</button>`;
  host.appendChild(t);
  while (host.children.length > 4) host.firstElementChild.remove();
  let timer;
  const close = () => { clearTimeout(timer); t.classList.add('out'); setTimeout(() => t.remove(), 160); };
  const stay = timeout == null && kind === 'error';   // errors stay until dismissed: you may have stepped away
  const arm = () => { clearTimeout(timer); if (!stay) timer = setTimeout(close, timeout ?? (action ? 9000 : 4500)); };
  t.querySelector('.toast-x').onclick = close;
  if (action) t.querySelector('.btn').onclick = () => { close(); action.fn(); };
  t.addEventListener('mouseenter', () => clearTimeout(timer));
  t.addEventListener('mouseleave', arm);
  t.addEventListener('focusin', () => clearTimeout(timer));
  arm();
  return close;
}
/** Start/Stop buttons: ignore a Stop that arrives right after Start (a double-click), so a job isn't cancelled by accident. */
const justStarted = {};
const markStarted = key => { justStarted[key] = Date.now(); };
const tooSoonToStop = key => Date.now() - (justStarted[key] || 0) < 800;
/** Turn a thrown error into a plain-language toast, with an optional Retry. */
function toastError(prefix, err, retry) {
  if (err?.name === 'AbortError') return;
  const msg = String(err?.message || err || 'No details were given.');
  const text = prefix ? `${prefix}: ${msg}` : msg;
  // A service that's down is the usual cause: offer to start it right here instead of pointing at the sidebar.
  const down = !retry && serviceDownFor(text);
  toast(text, { kind: 'error', action: down ? { label: `Start ${down === 'comfy' ? 'ComfyUI' : 'Ollama'}`, fn: () => startService(down) }
    : retry ? { label: 'Try again', fn: retry } : null });
}
function serviceDownFor(text) {
  if (/comfy/i.test(text) && document.getElementById('dotComfy')?.classList.contains('bad')) return 'comfy';
  if (/ollama|chat model/i.test(text) && document.getElementById('dotOllama')?.classList.contains('bad')) return 'ollama';
  return null;
}
async function startService(name) {
  try { await api('/api/services/start', { json: { name } }); toast(`Starting ${name === 'comfy' ? 'ComfyUI' : 'Ollama'}. This takes a few seconds.`); }
  catch (err) { toast(`Couldn't start ${name === 'comfy' ? 'ComfyUI' : 'Ollama'}: ${err.message || err}\nCheck that it's installed, then try again.`, { kind: 'error' }); }
  setTimeout(() => refreshStatus(true), 1500);
}
// ---- reactions
// Lumi reacts to the moments that took real effort or waiting (a finished training run, a kept LoRA,
// freed GPU memory, a picture finished while you were away) and stays quiet for routine clicks.

/** Window-title note, e.g. "42% · Training mira" while training, "Training done" until you look. */
const titleNotes = {};
function setTitleNote(key, text) {
  if (text) titleNotes[key] = text; else delete titleNotes[key];
  const notes = Object.values(titleNotes);
  document.title = notes.length ? `${notes[notes.length - 1]} · Lumi` : 'Lumi';
}
/** A note that only matters until you look at Lumi again. */
function setAwayNote(key, text) {
  if (!document.hidden && document.hasFocus()) return;
  setTitleNote(key, text);
  const clear = () => {
    if (document.hidden) return;
    setTitleNote(key, null);
    window.removeEventListener('focus', clear); document.removeEventListener('visibilitychange', clear);
  };
  window.addEventListener('focus', clear); document.addEventListener('visibilitychange', clear);
}
const gb = bytes => (bytes / 1073741824).toFixed(1);
async function comfyVramFree() {
  try { const d = (await api('/comfy/system_stats')).devices?.[0]; return d ? d.vram_free : null; } catch { return null; }
}
async function ollamaVramUsed() {
  try { return ((await api('/ollama/api/ps')).models || []).reduce((t, m) => t + (m.size_vram || 0), 0); } catch { return null; }
}
/** A greeting that knows what time it is (Lumi lives in a night garden). */
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Good evening. What would you like to create?';
  if (h < 12) return 'Good morning. What would you like to create?';
  if (h < 18) return 'Good afternoon. What would you like to create?';
  return 'Good evening. What would you like to create?';
}

// Keyboard shortcuts. Alt-based so they never fight the browser's own Ctrl shortcuts.
const SHORTCUTS = [
  ['Alt', '1 – 6', 'Switch tabs (Chat, Roleplay, Images, Code, LoRA, Settings)'],
  ['Alt', 'N', 'Start a new chat'],
  ['Ctrl', 'K', 'Search your chats'],
  ['Ctrl', 'Enter', 'Generate (on the Images tab)'],
  ['', 'Enter', 'Send in Chat and Code (Shift + Enter starts a new line)'],
  ['', 'Esc', 'Stop a reply, a roleplay reply or the coding agent, or close a picture, menu or dialog'],
  ['', 'Esc', 'Quit Lumi, when nothing is running or open (it asks first)'],
  ['', '?', 'Show this list'],
];
function showShortcuts() {
  const keys = (mod, key) => (mod ? `<kbd>${mod}</kbd> + ` : '') + `<kbd>${esc(key)}</kbd>`;
  showMessage('', { title: 'Keyboard shortcuts', ok: 'Close',
    html: `<div class="kbd-sheet">${SHORTCUTS.map(([m, k, what]) => `<div class="kbd-row"><span class="kbd-keys">${keys(m, k)}</span><span>${esc(what)}</span></div>`).join('')}</div>` });
}
const VIEWS = ['chat', 'roleplay', 'image', 'code', 'train', 'settings'];
document.getElementById('sideKeys')?.addEventListener('click', showShortcuts);

// Menus and small settings panels (.menu / .menu.panel). They open in the browser's top layer (popover),
// placed under their button, so no scrolling or clipped container can cut them off.
// Items keep their own click handlers; this only opens, places and closes.
function closeMenus(except) {
  document.querySelectorAll('.menu:not([hidden])').forEach(m => {
    if (m === except) return;
    if (m.matches(':popover-open')) m.hidePopover();
    m.hidden = true;
    m.parentElement.querySelector('.menu-btn')?.setAttribute('aria-expanded', 'false');
  });
}
function placeMenu(btn, menu) {
  const b = btn.getBoundingClientRect(), m = menu.getBoundingClientRect(), pad = 8;
  const vh = window.visualViewport?.height || innerHeight;   // the part not covered by an on-screen keyboard
  // right edges line up (menus sit at the end of bars); flip left or up when there is no room.
  // CSS caps a menu at the window's height; one that fits neither below nor above sits against the bottom edge and scrolls inside.
  let left = b.right - m.width;
  if (left < pad) left = Math.min(b.left, innerWidth - m.width - pad);
  let top = b.bottom + 6;
  if (top + m.height > vh - pad) top = b.top - 6 - m.height >= pad ? b.top - 6 - m.height : Math.max(pad, vh - pad - m.height);
  menu.style.left = Math.max(pad, left) + 'px'; menu.style.top = top + 'px';
}
document.addEventListener('click', e => {
  const btn = e.target.closest('.menu-btn');
  if (btn) {
    const menu = btn.parentElement.querySelector('.menu'), open = menu.hidden;
    closeMenus(menu);
    if (!menu.hasAttribute('popover')) menu.setAttribute('popover', 'manual');
    menu.hidden = !open; btn.setAttribute('aria-expanded', String(open));
    if (open) {
      menu.showPopover(); placeMenu(btn, menu);
      menu.querySelector('button:not(:disabled), select, input, textarea')?.focus();
    } else if (menu.matches(':popover-open')) menu.hidePopover();
    return;
  }
  // A button inside a menu or panel acts and closes it (its dialog must not sit under the top-layer menu).
  if (e.target.closest('.menu button') || !e.target.closest('.menu')) closeMenus();
});
// A placed menu would drift from its button: it follows the button when something around it scrolls, and closes
// once the button leaves the screen. Scrolls that can't move the button (a streaming reply following its newest
// line, many times a second) don't close it.
let menuW = innerWidth;
addEventListener('resize', () => { if (innerWidth !== menuW) { menuW = innerWidth; closeMenus(); } });
document.addEventListener('scroll', e => {
  if (e.target.closest?.('.menu')) return;
  document.querySelectorAll('.menu:not([hidden])').forEach(menu => {
    const btn = menu.parentElement.querySelector('.menu-btn');
    if (!btn || !e.target.contains?.(btn)) return;
    const b = btn.getBoundingClientRect();
    if (!b.width || b.bottom < 0 || b.top > innerHeight) closeMenus(); else placeMenu(btn, menu);
  });
}, true);
// While you hold a mouse button (dragging a scrollbar, selecting text) or have a dropdown list focused,
// streaming replies don't scroll anything under you.
let pointerHeld = false;
for (const t of ['pointerdown', 'mousedown']) addEventListener(t, () => { pointerHeld = true; }, true);
for (const t of ['pointerup', 'mouseup', 'pointercancel', 'dragend']) addEventListener(t, () => { pointerHeld = false; }, true);
addEventListener('blur', e => { if (e.target === window) pointerHeld = false; });   // released outside the window
const userHolding = () => pointerHeld || document.activeElement?.tagName === 'SELECT';
document.addEventListener('keydown', e => {
  const menu = document.querySelector('.menu:not([hidden])');
  if (!menu) return;
  const items = [...menu.querySelectorAll('button:not(:disabled)')], i = items.indexOf(document.activeElement);
  const panel = menu.classList.contains('panel');
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();   // close the menu only; don't also stop a running reply
    closeMenus(); menu.parentElement.querySelector('.menu-btn')?.focus();
  } else if (!panel && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  } else if (e.key === 'Tab' && !panel) closeMenus();
}, true);
// A panel holds form fields, so Tab moves inside it; it closes once focus leaves it.
document.addEventListener('focusin', e => {
  const open = document.querySelector('.menu.panel:not([hidden])');
  if (open && !open.parentElement.contains(e.target)) closeMenus();
});
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || document.querySelector('.dlg-back')) return;
  const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-6]$/.test(e.key)) { e.preventDefault(); showView(VIEWS[+e.key - 1]); return; }
  if (e.altKey && !e.ctrlKey && (e.key === 'n' || e.key === 'N')) { e.preventDefault(); showView('chat'); $('#newChat').click(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); showView('chat'); $('#chatSearch').focus(); $('#chatSearch').select(); return; }
  if (e.key === '?' && !typing && !e.ctrlKey && !e.altKey) { e.preventDefault(); showShortcuts(); }
  // Esc stops what is running in this view. Menus, dialogs, panels, drawers and the viewer catch Esc before this.
  if (e.key === 'Escape' && $('#lightbox').hidden) {
    const v = document.querySelector('.view.active')?.id;
    const stop = v === 'view-chat' ? $('#stopBtn') : v === 'view-code' ? $('#cStop') : v === 'view-roleplay' ? $('#rpStop') : null;
    if (stop && !stop.hidden) { e.preventDefault(); stop.click(); }
  }
});

// Persistent storage. Chats, settings, gallery… are saved as files in the app folder (data\store) via the
// server, which also puts them into the page on load (window.__STORE__). Browser storage is only a backup:
// it is limited to ~5 MB per site and is separate for 127.0.0.1 / localhost / other ports, so history kept only
// there could get lost.
const STORE = window.__STORE__ || null;          // null = an older server without the store
const SYNC = window.__SYNC__ || null;            // { seq, revs }: which version of everything this page started from
const PAGE_ID = uid();                           // so the server doesn't send this page its own changes
// A phone that opened this page over the network (see remote.js); null in the PC's own window.
const REMOTE = (() => { try { return JSON.parse(document.querySelector('meta[name="lumi-remote"]')?.content || 'null'); } catch { return null; } })();
const DEVICE = REMOTE ? REMOTE.phone || 'this phone' : 'the PC';

// What belongs to the device you are on: the open tab and chat, the picture form, the chosen models. A phone keeps
// these to itself (starting from the PC's choices); chats, pictures and settings are shared and never stored on it.
const DEVICE_KEYS = new Set(['view', 'currentConv', 'chatModel', 'preset', 'think', 'imgMode', 'imgSettings', 'imgPromptByMode', 'imgLoras',
  'imgFineOpen', 'modelFoldOpen', 'editRefs', 'createRefs', 'editWf', 'wfBeforeEdit', 'rpView', 'rpMemOpen', 'rpModel', 'rpDraft', 'capModel',
  'codeSession', 'codeMode', 'codeThink', 'codeAuto', 'codeModel']);
const NOT_FROM_PC = new Set(['view', 'codeMode', 'rpDraft', 'editRefs', 'createRefs']);   // a phone starts these fresh (so never in Full auto)

// Lists are saved item by item, so two open pages (the PC and a phone) never write over each other's chats.
// known: what the server has, as far as this page knows: list -> id -> { rev, json }.
const LISTS = { convs: () => convs, gallery: () => gallery, workflows: () => workflows, imgPresets: () => imgPresets };
const known = {}, knownSettings = {};            // settings field -> { stored, local } as JSON
if (STORE && SYNC) for (const k of Object.keys(LISTS))
  known[k] = new Map((Array.isArray(STORE[k]) ? STORE[k] : []).filter(x => x?.id).map(x => [x.id, { rev: SYNC.revs[k]?.[x.id] || 0, json: JSON.stringify(x) }]));

const savedSettings = { ...STORE?.settings };   // as the app folder has them, before anything moves in below

const pendingSync = {};
let syncTimer = 0, syncFailures = 0, syncing = Promise.resolve();
/** What changed since the last save, as the body for POST /api/store. */
function takeChanges() {
  const body = {}, sent = [], keys = Object.keys(pendingSync);
  for (const k of keys) {
    const v = pendingSync[k]; delete pendingSync[k];
    if (SYNC && LISTS[k]) {
      const list = LISTS[k]().filter(x => x?.id), have = new Set(list.map(x => x.id)), put = [];
      list.forEach((x, at) => {
        const json = JSON.stringify(x), was = known[k].get(x.id);
        if (was?.json === json) return;
        put.push({ item: JSON.parse(json), base: was?.rev || 0, at }); sent.push([k, x.id, json]);
      });
      const del = [...known[k]].filter(([id]) => !have.has(id)).map(([id, was]) => ({ id, base: was.rev }));
      if (put.length || del.length) (body.lists ||= {})[k] = { put, del };
    } else if (SYNC && k === 'settings') {
      const set = {}, init = {}, unset = Object.keys(knownSettings).filter(f => !(f in settings));
      for (const f of Object.keys(settings)) {
        const json = JSON.stringify(settings[f]), was = knownSettings[f];
        if (json !== was?.stored) (was?.stored === undefined && json === JSON.stringify(DEFAULT_SETTINGS[f]) ? init : set)[f] = settings[f];   // init: only a default
      }
      if (Object.keys(set).length || unset.length) (body.fields ||= {}).settings = structuredClone({ set, unset, init });
    } else (body.items ||= {})[k] = v;
  }
  return { body, sent, keys };
}
const postStore = body => fetch('/api/store', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Token': STUDIO_TOKEN, 'X-Lumi-Client': PAGE_ID },
  body: JSON.stringify(body) });
/** Saves everything that is waiting. One save at a time: the next one starts from what the last one came back with. */
function flushSync() { return syncing = syncing.then(saveChanges, saveChanges); }
async function saveChanges() {
  clearTimeout(syncTimer);
  const { body, sent, keys } = takeChanges();
  if (!Object.keys(body).length) return true;
  try {
    let r = await postStore(body);
    if (r.status === 403 && await refreshToken()) r = await postStore(body);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    syncFailures = 0;
    savedChanges(body, sent, await r.json());
    return true;
  } catch (e) {
    for (const k of keys) if (!(k in pendingSync)) pendingSync[k] = body.items?.[k] ?? STORE[k];   // retry later
    if (++syncFailures === 3) console.warn('Saving to the app folder keeps failing:', e.message);
    clearTimeout(syncTimer); syncTimer = setTimeout(flushSync, Math.min(30000, 2000 * syncFailures));
    return false;
  }
}
function savedChanges(body, sent, answer) {
  for (const f of Object.keys(body.fields?.settings.set || {})) { const json = JSON.stringify(body.fields.settings.set[f]); knownSettings[f] = { stored: json, local: json }; }
  for (const f of body.fields?.settings.unset || []) delete knownSettings[f];
  if (answer.fields?.settings) window.takeSettings?.(answer.fields.settings);
  for (const [k, res] of Object.entries(answer.lists || {})) {
    for (const { id } of body.lists[k].del) known[k].delete(id);
    for (const [, id, json] of sent.filter(x => x[0] === k)) if (id in res.revs) known[k].set(id, { rev: res.revs[id], json });
    for (const m of res.merged) {   // someone else added to it too: take the version with both
      const mine = sent.find(x => x[0] === k && x[1] === m.item.id), now = LISTS[k]().find(x => x.id === m.item.id);
      if (now && mine && JSON.stringify(now) !== mine[2]) continue;   // changed again meanwhile: the next save sorts it out
      putItem(k, m.item, m.rev);
    }
    for (const c of res.copied) keptAsCopy(c, sent.find(x => x[1] === c.from)?.[2]);
    if (res.merged.length || res.copied.length) window.listChanged?.(k, [...res.merged.map(m => m.item.id), ...res.copied.map(c => c.id)]);
  }
}
/** Both sides wrote something different in one chat. What you see stays on screen as the copy; the other one is added. */
function keptAsCopy(c, json) {
  const mine = convs.find(x => x.id === c.from), old = mine?.title;
  if (mine) {
    known.convs.delete(c.from);
    mine.id = c.id; mine.title = c.title; mine.titleSet = true;
    known.convs.set(c.id, { rev: c.rev, json: JSON.stringify({ ...JSON.parse(json), id: c.id, title: c.title, titleSet: true }) });
    if (currentId === c.from) currentId = c.id;
    if (shownConvId === c.from) shownConvId = c.id;
    if (streamingConvId === c.from) streamingConvId = c.id;
    LS.set('currentConv', currentId);
  }
  putItem('convs', c.theirs.item, c.theirs.rev);
  toast(`“${old || 'This chat'}” was also changed on another device. Yours is kept as “${c.title}”.`, { kind: 'warn' });
}
/** Takes one item from the server into this page. Objects already in use stay the same objects. */
function putItem(k, item, rev, at = 0) {
  const list = LISTS[k](), mine = list.find(x => x.id === item.id);
  if (mine) takeOver(mine, item); else list.splice(Math.min(at, list.length), 0, item);
  if (STORE) STORE[k] = list;
  known[k].set(item.id, { rev, json: JSON.stringify(mine || item) });
}
function takeOver(mine, item) {
  const old = mine.messages;
  for (const f of Object.keys(mine)) if (!(f in item)) delete mine[f];
  Object.assign(mine, item);
  if (!old || !item.messages) return;
  mine.messages = item.messages.map((m, i) => {
    const o = old[i];
    if (!o || o.role !== m.role || (o.id || o.rid || o.content) !== (m.id || m.rid || m.content)) return m;
    for (const f of Object.keys(o)) if (!(f in m)) delete o[f];
    return Object.assign(o, m);
  });
}
function queueSync(k, v) { pendingSync[k] = v; clearTimeout(syncTimer); syncTimer = setTimeout(flushSync, 400); }
const onDevice = k => REMOTE && DEVICE_KEYS.has(k);
const LS = {
  get(k, d) {
    if (onDevice(k)) {
      try { const v = localStorage.getItem('las.' + k); if (v != null) return JSON.parse(v); } catch {}
      if (NOT_FROM_PC.has(k)) return d;
    }
    if (STORE && Object.prototype.hasOwnProperty.call(STORE, k)) return STORE[k];
    if (REMOTE) return d;
    try { const v = localStorage.getItem('las.' + k); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    if (STORE && !onDevice(k)) { STORE[k] = v; queueSync(k, v); }
    if (REMOTE && !onDevice(k)) return;   // chats and pictures are never written into the phone's own storage
    try { localStorage.setItem('las.' + k, JSON.stringify(v)); }
    catch { /* browser storage full, fine; the app-folder copy is the real one */ }
  },
};
// One-time move: anything that only exists in this browser's storage goes to the app folder.
if (STORE) {
  if (!REMOTE) for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith('las.') || Object.prototype.hasOwnProperty.call(STORE, key.slice(4))) continue;
    try { const v = JSON.parse(localStorage.getItem(key)); STORE[key.slice(4)] = v; pendingSync[key.slice(4)] = v; } catch {}
  }
  if (Object.keys(pendingSync).length) syncTimer = setTimeout(flushSync, 400);
  window.addEventListener('pagehide', () => {
    const { body } = takeChanges();
    if (!Object.keys(body).length) return;
    // A small save goes out even while the page closes; a big one is sent the normal way, as before.
    const url = `/api/store?t=${encodeURIComponent(STUDIO_TOKEN)}&p=${PAGE_ID}`, text = JSON.stringify(body);
    if (text.length > 50000 || !navigator.sendBeacon(url, new Blob([text], { type: 'application/json' }))) postStore(body).catch(() => {});
  });
}

// ---- replies that outlive the connection
// The server finishes and saves a reply even if this page loses its connection (see jobs.py).
/** Headers for a chat request the server should finish on its own. info: { id, kind, chat, title, view }. */
const replyHeaders = info => ({ 'Content-Type': 'application/json', 'X-Lumi-Client': PAGE_ID, 'X-Lumi-Reply': encodeURIComponent(JSON.stringify(info)) });
/** Stop: closing the connection is not enough any more, so say it. */
function stopReply(id) { api('/api/reply/stop', { json: { id } }).catch(() => {}); }
/** The connection broke in the middle of a reply: follow it from the server until it is done. onText gets
    { content, thinking } as it grows. Returns the finished reply, or null when the server has none. */
async function pickUpReply(id, signal, onText) {
  for (let misses = 0; misses < (REMOTE ? 900 : 5);) {
    if (signal?.aborted) throw new DOMException('stopped', 'AbortError');
    try {
      const r = await api('/api/reply/' + id, { signal });
      misses = 0; onText?.(r);
      if (r.state !== 'running') return r;
      await sleep(600);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (!e.offline) return null;
      misses++; await sleep(2000);
    }
  }
  return null;
}
/** api(), but a phone that lost its connection waits for it instead of giving up. For calls that are safe to repeat. */
async function apiPatient(path, opts) {
  for (let misses = 0; ; misses++) {
    try { return await api(path, opts); }
    catch (e) { if (!e.offline || misses >= (REMOTE ? 900 : 3)) throw e; await sleep(2000); }
  }
}

// The server injects a per-run token into the page; /api calls must send it (blocks other websites).
// It is new each time Lumi starts and is never saved to disk; a page left open picks up the new one by itself.
let STUDIO_TOKEN = document.querySelector('meta[name="studio-token"]')?.content || '';
let tokenFetch = null;
function refreshToken() {
  tokenFetch ||= (async () => {
    try {
      const r = await fetch('/session-token', { headers: { 'X-Lumi-Page': '1' }, cache: 'no-store' });
      const t = r.ok ? (await r.json()).token : '';
      if (!t) return false;
      const old = encodeURIComponent(STUDIO_TOKEN), now = encodeURIComponent(t);
      STUDIO_TOKEN = t;
      if (old) document.querySelectorAll(`img[src*="t=${CSS.escape(old)}"]`).forEach(im => { im.src = im.src.split('t=' + old).join('t=' + now); });
      document.getElementById('reloadBanner')?.remove();
      return true;
    } catch { return false; }
    finally { setTimeout(() => { tokenFetch = null; }, 0); }
  })();
  return tokenFetch;
}
async function api(path, opts = {}, retried = false) {
  if (opts.json !== undefined) {
    opts = { ...opts, method: opts.method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.json) };
  }
  if (path.startsWith('/api/')) opts = { ...opts, headers: { ...(opts.headers || {}), 'X-Studio-Token': STUDIO_TOKEN, 'X-Lumi-Client': PAGE_ID } };
  let r;
  try { r = await fetch(path, opts); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw Object.assign(new Error(REMOTE ? `${REMOTE.pc} can't be reached right now. Check the connection, then try again.`
      : "Couldn't reach the Lumi server. If you just restarted it, reload this page (F5); if its window is closed, start it again."), { offline: true });
  }
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { raw: text }; }
  if (!r.ok && /STALE_TOKEN/.test(j.error || '')) {
    if (!retried && await refreshToken()) {   // Lumi was restarted: take its new secret and send the request again
      const h = { ...(opts.headers || {}) }; delete h['X-Studio-Token'];
      return api(path, { ...opts, headers: h }, true);
    }
    showReloadBanner(); throw new Error('Lumi was restarted, so this page is out of date. Reload it (F5) and try again.');
  }
  if (!r.ok) throw new Error(errText(j) || `HTTP ${r.status}`);
  return j;
}
function showReloadBanner() {
  if (document.getElementById('reloadBanner')) return;
  const b = document.createElement('div');
  b.id = 'reloadBanner';
  b.innerHTML = 'Lumi was restarted. This page needs a reload. <button class="btn tiny primary">Reload now</button>';
  b.querySelector('button').onclick = () => location.reload();
  document.body.appendChild(b);
}
function errText(j) {
  if (!j) return '';
  if (typeof j.error === 'string') return j.error;
  let s = '';
  if (j.error && typeof j.error === 'object') s = [j.error.message, j.error.details].filter(Boolean).join(': ');
  if (j.node_errors && typeof j.node_errors === 'object') {
    for (const [id, ne] of Object.entries(j.node_errors)) {
      for (const e of ne.errors || []) s += `\n• ${ne.class_type || 'node'} #${id}: ${e.message}${e.details ? ': ' + e.details : ''}`;
    }
  }
  return s || j.raw || '';
}

// ---- settings
const DEFAULT_SETTINGS = {
  temperature: 0.7,
  num_ctx: 16384,      // fits most 8-12 GB cards with a small or mid-size model; raise it in Settings if yours has room
  compactAt: 75,       // auto-compact when a chat reaches this % of num_ctx
  keepMsgs: 6,         // recent messages kept verbatim when compacting
  keep_alive: '10m',
  version: 3,
  enhanceModel: '',
  prompts: {
    general: 'You are a helpful, friendly assistant. Answer clearly and concisely.',
    coding: 'You are an expert software engineer. Give correct, complete, idiomatic code in fenced code blocks with the language tag. Explain briefly what changed and why. Point out bugs, edge cases and security issues. Prefer simple solutions.',
    creative: 'You are an imaginative creative-writing partner. Write vivid, original prose and follow the user\'s style and tone requests.',
    custom: '',
  },
  // Roleplay: shared by every character. A character's behaviour comes only from its own fields.
  rp: { temperature: 0.9, maxReply: 2048, memPct: 20, autoMemory: true },
  // You: your own name, a few lines about you (sent to roleplay characters) and a picture beside your messages.
  // avatar is the id of a picture stored by /api/chatimg, which checks every picture before keeping it.
  you: { name: '', about: '', avatar: '' },
  setupDone: false,
};
let settings = loadSettings();
for (const f of Object.keys(settings)) knownSettings[f] = { stored: JSON.stringify(savedSettings[f]), local: JSON.stringify(settings[f]) };
function loadSettings() {
  const saved = LS.get('settings', {});
  const s = Object.assign({}, DEFAULT_SETTINGS, saved);
  if (Object.keys(saved).length && saved.setupDone === undefined) s.setupDone = true;   // set up before the setup guide existed
  s.prompts = Object.assign({}, DEFAULT_SETTINGS.prompts, s.prompts || {});
  s.rp = Object.assign({}, DEFAULT_SETTINGS.rp, s.rp || {});
  s.you = Object.assign({}, DEFAULT_SETTINGS.you, s.you || {});
  if (!s.you.name && s.rp.userName) s.you.name = s.rp.userName;   // older settings kept the name under Roleplay
  delete s.rp.userName;
  if (!(s.version >= 2)) {   // settings saved by v1: move the old 8k default up to 32k
    if (s.num_ctx === 8192 || !s.num_ctx) s.num_ctx = DEFAULT_SETTINGS.num_ctx;
    s.version = 2;
  }
  if (s.version < 3) {   // the old limit of 700 tokens cut long roleplay replies off
    if (s.rp.maxReply === 700) s.rp.maxReply = DEFAULT_SETTINGS.rp.maxReply;
    s.version = 3;
  }
  return s;
}

// ---- state
let convs = LS.get('convs', []);
let currentId = LS.get('currentConv', null);
let models = [];
// Models Ollama says can see pictures (from /api/show). Filled in the background after the model list loads;
// used to pick sensible defaults wherever a model has to look at pictures (LoRA captions and review).
const visionModels = new Set();
async function loadVisionModels() {
  const found = await Promise.all(models.map(m => api('/ollama/api/show', { json: { model: m } })
    .then(r => (r.capabilities || []).includes('vision') ? m : null).catch(() => null)));
  visionModels.clear(); found.filter(Boolean).forEach(m => visionModels.add(m));
  window.trVisionChanged?.();
}
/** The model to use for a job that looks at pictures: the saved choice, else the first model that can see. */
const pickVisionModel = want => models.includes(want) ? want : models.find(m => visionModels.has(m)) || models[0] || '';
let comfy = { ckpts: [], samplers: [], schedulers: [] };
let workflows = LS.get('workflows', []);
let gallery = LS.get('gallery', []);
let attachments = [];          // base64 images (no data: prefix) waiting to be sent
let chatAbort = null;
let imgJob = null;             // { promptId, cancelled }
const clientId = PAGE_ID;

// ---- chat images: stored as files on the server (data\chat_images), referenced by id in messages.
// Older chats kept base64 inline (m.images); the server converts those on load/save.
/** A smaller copy of a picture Lumi keeps (the server makes it), or the same address when there is none. */
const sizedImg = (src, w) => /^\/(files|api\/(chatimg|rp\/img|train\/img))\/(?!.*\.gif)/i.test(src) ? src + (src.includes('?') ? '&' : '?') + 'w=' + w : src;
const pageImg = src => REMOTE ? sizedImg(src, 1600) : src;   // pictures in a chat: a phone gets a lighter copy
const chatImgUrl = id => `/api/chatimg/${id}?t=${encodeURIComponent(STUDIO_TOKEN)}`;
// ---- you
const youName = () => (settings.you.name || '').trim();
const CHAT_IMG_RE = /^[0-9a-f]{40}\.(png|jpg|webp|gif)$/;
const youAvatarId = () => CHAT_IMG_RE.test(settings.you.avatar || '') ? settings.you.avatar : '';
/** The avatar beside your own messages: your picture if you set one, otherwise nothing (the pink bubble says it's you). */
function youAvatarHtml(extra = '') {
  const id = youAvatarId();
  return id ? `<span class="avatar you-av${extra}" aria-hidden="true"><img src="${chatImgUrl(id)}" alt=""></span>` : '<span class="avatar" aria-hidden="true"></span>';
}
/** A picture file cut to a centred square (top-aligned, where faces usually are), as base64 JPEG. */
async function squareJpeg(file, size = 256) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(bmp.width, bmp.height), cv = document.createElement('canvas');
  cv.width = cv.height = size;
  cv.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, 0, s, s, 0, 0, size, size);
  return cv.toDataURL('image/jpeg', 0.9).split(',')[1];
}
const imgB64Cache = new Map();   // id -> base64, for sending to the model
const IMG_CACHE_MAX = 24;        // keep only recent images in memory; older ones re-read from disk when needed
function cacheImg(id, b64) {
  imgB64Cache.delete(id); imgB64Cache.set(id, b64);
  while (imgB64Cache.size > IMG_CACHE_MAX) imgB64Cache.delete(imgB64Cache.keys().next().value);
}
const msgImgIds = m => m.imgIds || [];
async function uploadChatImage(b64) {
  const r = await api('/api/chatimg', { json: { data: b64 } });
  cacheImg(r.id, b64);
  return r.id;
}
async function chatImageB64(id) {
  if (imgB64Cache.has(id)) return imgB64Cache.get(id);
  const blob = await (await fetch(chatImgUrl(id))).blob();
  const b64 = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result.split(',')[1]); fr.readAsDataURL(blob); });
  cacheImg(id, b64);
  return b64;
}

function saveConvs() {
  LS.set('convs', convs);          // saved to the app folder; no size limit, images kept
  LS.set('currentConv', currentId);
}
const currentConv = () => convs.find(c => c.id === currentId);

// ==== Views
$$('.tab').forEach((b, i) => { b.onclick = () => showView(b.dataset.view); b.title = `${b.textContent.replace(/^\W+/, '').trim()} (Alt+${i + 1})`; });
function showView(v) {
  $$('.tab').forEach(t => {
    const on = t.dataset.view === v;
    t.classList.toggle('active', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  $$('.view').forEach(el => el.classList.toggle('active', el.id === 'view-' + v));
  $('#chatSide').style.visibility = v === 'chat' ? 'visible' : 'hidden';
  closeSideMore(); closeSidePanels();
  LS.set('view', v);
  if (v === 'chat') { autosize(); if (!onTouch()) $('#prompt').focus(); }   // re-measure now that the box is visible
  if (v === 'roleplay') window.rpOnShow?.();
}

// ==== Status
async function refreshStatus(first) {
  // Ollama
  try {
    const j = await api('/ollama/api/tags');
    $('#dotOllama').className = 'dot ok'; svcState.ollama = 'online';
    const names = (j.models || []).map(m => m.name).sort((a, b) => a.localeCompare(b));
    if (first || ollamaDown || names.join() !== models.join()) {
      const had = models.length;
      models = names; ollamaDown = false; fillModelSelects(); loadVisionModels();
      if (statusChecked && !had !== !names.length && !currentConv()?.messages.length) renderMessages();   // the empty chat's model note
    }
    const awake = await awakeModels();
    $('#ollamaInfo').innerHTML = `· online · ${names.length} models${awake.length ? ` · <span class="model-awake">${awake.length} loaded</span>` : ''}`;
    $('#ollamaInfo').parentElement.title = `Ollama is online with ${names.length} models${awake.length ? `, ${awake.length} loaded` : ''}`;   // the line can end in an ellipsis
    markAwake(awake);
  } catch (e) {
    if (REMOTE && e.offline && !first) return;   // only the way to the PC is gone: what it runs hasn't changed
    $('#dotOllama').className = 'dot bad';
    if (first || models.length) { models = []; ollamaDown = true; fillModelSelects(); }
    await showServiceState('ollama', '#ollamaInfo', '#dotOllama');
  }
  // ComfyUI
  try {
    const s = await api('/comfy/system_stats');
    const wasOnline = svcState.comfy === 'online';
    $('#dotComfy').className = 'dot ok'; svcState.comfy = 'online';
    const d = (s.devices || [])[0];
    $('#comfyInfo').textContent = '· online';
    showVram(d);
    // Also right after ComfyUI comes online: lists read while it was still starting can be missing models.
    if (first || !wasOnline || !comfy.ckpts.length) await loadComfyInfo();
  } catch (e) {
    if (REMOTE && e.offline && !first) return;
    $('#dotComfy').className = 'dot bad';
    showVram(null);
    if (first) comfyOfflinePickers();
    await showServiceState('comfy', '#comfyInfo', '#dotComfy');
  }
  updateOffline();
  updateSettingsState();   // the chat model list may have changed what the Settings form shows
  window.setupStatusChanged?.();
}

// Offline services: a note above Send / Generate says why it waits, with a Start button. 'unknown' = not checked yet.
const svcState = { ollama: 'unknown', comfy: 'unknown' };
const svcDown = name => svcState[name] === 'offline' || svcState[name] === 'starting';
function svcNote(el, name) {
  const [label, what] = name === 'ollama' ? ['Ollama', 'replies'] : ['ComfyUI', 'pictures'];
  el.hidden = !svcDown(name);
  if (el.hidden) return;
  el.innerHTML = svcState[name] === 'starting'
    ? `<span class="lamp working" aria-hidden="true"></span><span>${label} is starting. ${what === 'replies' ? 'Replies' : 'Pictures'} can start in a moment.</span>`
    : `<span class="lamp" aria-hidden="true"></span><span>${label} is offline, so ${what} can't start.</span><button type="button" class="btn tiny" data-start="${name}">Start ${label}</button>`;
}
function updateSendState() {   // "/img …" still works without Ollama: it only needs ComfyUI
  $('#sendBtn').disabled = svcDown('ollama') && !/^\/(img|image)\s/i.test(promptEl.value.trim());
}
function updateOffline() {
  svcNote($('#chatOffline'), 'ollama'); svcNote($('#imgOffline'), 'comfy');
  updateSendState();
  if (!generating) $('#genBtn').disabled = svcDown('comfy');
  updateImgModelCheck();
  window.rpOffline?.();
}

// Graphics memory as a bar (ComfyUI reports it for the whole GPU, so chat models count too).
function showVram(d) {
  const box = $('#vramBox');
  if (!d || !d.vram_total) { box.hidden = true; return; }
  const used = d.vram_total - d.vram_free, pct = Math.round(100 * used / d.vram_total);
  box.hidden = false;
  $('#vramText').textContent = `${gb(used)} / ${gb(d.vram_total)} GB`;
  const fill = $('#vramFill');
  fill.style.width = pct + '%';
  fill.className = pct >= 92 ? 'full' : pct >= 80 ? 'warn' : '';
  $('.vram-bar', box).setAttribute('aria-valuenow', String(pct));
  box.title = `${pct}% of graphics memory in use · ${gb(d.vram_free)} GB free`;
}
// Which chat models are already in memory ("awake"): picking one of those answers right away.
async function awakeModels() {
  try { return ((await api('/ollama/api/ps')).models || []).map(m => m.name || m.model); } catch { return []; }
}
function markAwake(awake) {
  for (const sel of ['#chatModel', '#cModel', '#rpModel']) {
    for (const o of $(sel)?.options || []) {
      if (!o.value) continue;
      const base = o.dataset.base ??= o.textContent, on = awake.includes(o.value);
      o.textContent = on ? `${base} · loaded` : base;
      o.title = on ? `${o.value}: already loaded, so it answers immediately` : `${o.value}: loads when you send the first message`;
    }
  }
}

// When a service is down, say whether Lumi is starting it, and offer a Start button.
let fastPoll = 0;
async function showServiceState(name, infoSel, dotSel) {
  let st = null;
  try { st = (await api('/api/services'))[name]; } catch {}
  const info = $(infoSel);
  svcState[name] = st?.state === 'starting' ? 'starting' : 'offline';
  if (st?.state === 'starting') {
    $(dotSel).className = 'dot starting';
    info.innerHTML = '· starting…';
    info.title = st.detail || '';
    if (!fastPoll) fastPoll = setTimeout(() => { fastPoll = 0; refreshStatus(true); }, 3000);   // check back soon
  } else {
    info.innerHTML = `· offline <button class="btn tiny" data-start="${name}" title="${esc(st?.detail || 'Start it in the background')}">Start</button>`;
  }
}
document.addEventListener('click', async e => {
  const b = e.target.closest('.status [data-start], .svc-note [data-start]'); if (!b) return;
  b.disabled = true; setLabel(b, 'Starting…');
  try { await api('/api/services/start', { json: { name: b.dataset.start } }); } catch (err) { toastError(`Couldn't start ${b.dataset.start === 'comfy' ? 'ComfyUI' : 'Ollama'}`, err); }
  setTimeout(() => refreshStatus(true), 1500);
});
// Check again, beside every model list: asks Ollama and ComfyUI again and refills all the lists, for when a list was
// filled before a service had finished starting.
document.addEventListener('click', async e => {
  const b = e.target.closest('.list-refresh'); if (!b || b.disabled) return;
  const all = $$('.list-refresh');
  all.forEach(x => { x.disabled = true; x.setAttribute('aria-busy', 'true'); });
  try { await refreshStatus(true); }
  finally { all.forEach(x => { x.disabled = false; x.removeAttribute('aria-busy'); }); }
  const svc = b.dataset.svc, label = svc === 'comfy' ? 'ComfyUI' : 'Ollama';
  if (svcState[svc] === 'starting') toast(`${label} is still starting. Check again once the sidebar says online.`);
  else if (svcState[svc] !== 'online') toast(`${label} isn't running, so there are no models to list. Start it, then check again.`,
    { kind: 'warn', action: { label: `Start ${label}`, fn: () => startService(svc) } });
  else announce('Model lists updated');
});

let ollamaDown = false, statusChecked = false;
const noModelsOption = () => `<option value="">${ollamaDown ? '(Ollama is offline: press Start below the chat)' : '(no chat models yet: see the note in the chat)'}</option>`;
function fillModelSelects() {
  const sel = $('#chatModel'), enh = $('#setEnhanceModel');
  const want = currentConv()?.model || LS.get('chatModel', '') ;
  sel.innerHTML = models.map(modelOption).join('') || noModelsOption();
  if (models.includes(want)) sel.value = want;   // otherwise the first model in the list
  enh.innerHTML = '<option value="">(same as chat model)</option>' + models.map(modelOption).join('');
  enh.value = models.includes(settings.enhanceModel) ? settings.enhanceModel : '';
  window.rpModelsChanged?.();
}

async function loadComfyInfo() {
  try {
    const [c, k, u, cl, v] = await Promise.all([
      api('/comfy/object_info/CheckpointLoaderSimple'),
      api('/comfy/object_info/KSampler'),
      api('/comfy/object_info/UNETLoader').catch(() => ({})),
      api('/comfy/object_info/CLIPLoader').catch(() => ({})),
      api('/comfy/object_info/VAELoader').catch(() => ({})),
    ]);
    comfy.ckpts = c.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [];
    const req = k.KSampler?.input?.required || {};
    comfy.samplers = req.sampler_name?.[0] || [];
    comfy.schedulers = req.scheduler?.[0] || [];
    const unets = u.UNETLoader?.input?.required?.unet_name?.[0] || [];
    const clips = cl.CLIPLoader?.input?.required?.clip_name?.[0] || [];
    const vaes = v.VAELoader?.input?.required?.vae_name?.[0] || [];
    Object.assign(comfy, { unets, clips, vaes });
    const img = LS.get('imgSettings', {});
    const pick = (list, saved, re) => (saved && list.includes(saved)) ? saved : (list.find(x => re.test(x)) || list[0]);
    fill($('#ckpt'), comfy.ckpts, img.ckpt);
    // Qwen Image 2.1 defaults: the unet, the standard Qwen3-VL text encoder (Lumi passes over
    // encoders made to drop their own limits) and the 2.1 VAE.
    fill($('#qUnet'), unets, pick(unets, img.qUnet, /qwen_image_2\.1(?!.*turbo)/i));
    fill($('#qClip'), clips, pick(clips, img.qClip, /qwen3vl(?!.*heretic)/i) || pick(clips, null, /qwen3vl/i));
    fill($('#qVae'), vaes, pick(vaes, img.qVae, /qwen_image_2\.1/i));
    fill($('#uUnet'), unets, img.uUnet); fill($('#uClip1'), clips, img.uClip1); fill($('#uClip2'), clips, img.uClip2); fill($('#uVae'), vaes, img.uVae);
    restoreRecipeFiles();
    updateQwenFilesSummary();
    // Without any Qwen Image 2.1 file, start on the checkpoint recipe, which works with any SDXL-style model.
    if (!img.wf && !unets.some(x => /qwen[\s_-]*image[\s_-]*2[._]?1/i.test(x)) && comfy.ckpts.length && $('#wfSelect').value === QWEN) {
      $('#wfSelect').value = BUILTIN; onWfChange();
    }
    fillShort($('#sampler'), comfy.samplers, REC_SAMPLERS, img.sampler || 'euler', 'samplers');
    fillShort($('#scheduler'), comfy.schedulers, REC_SCHEDULERS, img.scheduler || 'simple', 'schedulers');
    loadLoraList();
    window.comfyListsChanged?.();
  } catch (e) { console.warn('ComfyUI info failed', e); }
  function fill(sel, list, want) {
    sel.innerHTML = list.map(x => `<option>${esc(x)}</option>`).join('');
    if (want && list.includes(want)) sel.value = want;
  }
}
// Samplers/schedulers: ComfyUI ships ~50 of each; show the handful that work well, the rest on request.
const REC_SAMPLERS = ['euler', 'euler_ancestral', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_sde', 'dpmpp_3m_sde', 'uni_pc', 'res_multistep'];
const REC_SCHEDULERS = ['simple', 'normal', 'karras', 'exponential', 'sgm_uniform', 'beta'];
const SHOW_ALL = '__all__';
function fillShort(sel, list, rec, want, noun, all = false) {
  const keep = want || sel.value;
  const short = list.filter(x => rec.includes(x) || x === keep);
  const shown = all || short.length >= list.length ? list : short;
  sel.innerHTML = shown.map(x => `<option>${esc(x)}</option>`).join('') +
    (shown.length < list.length ? `<option value="${SHOW_ALL}">Show all ${list.length} ${noun}…</option>` : '');
  if (keep && list.includes(keep)) sel.value = keep;
  sel.dataset.prev = sel.value;
}
for (const [id, rec, noun] of [['#sampler', REC_SAMPLERS, 'samplers'], ['#scheduler', REC_SCHEDULERS, 'schedulers']]) {
  const sel = $(id);
  sel.addEventListener('change', e => {
    if (sel.value !== SHOW_ALL) { sel.dataset.prev = sel.value; return; }
    e.stopImmediatePropagation();   // not a real choice: don't save it
    fillShort(sel, id === '#sampler' ? comfy.samplers : comfy.schedulers, rec, sel.dataset.prev, noun, true);
    updateFineSummary();
    sel.focus();
  });
}

$('#unloadOllama').onclick = async () => {
  const used = await ollamaVramUsed();
  await unloadOllama();
  flash($('#unloadOllama'), 'Freed');
  if (used === 0) toast("The chat model wasn't loaded, so there was nothing to free.");
  else if (used) toast(`Freed ${gb(used)} GB of graphics memory for pictures and training.`, { kind: 'ok' });
  refreshStatus();
};
$('#freeComfy').onclick = async () => {
  const before = await comfyVramFree();
  try { await api('/comfy/free', { json: { unload_models: true, free_memory: true } }); flash($('#freeComfy'), 'Freed'); }
  catch (e) { toastError("Couldn't free ComfyUI's memory", e); return; }
  await new Promise(r => setTimeout(r, 1200));   // ComfyUI frees on its next idle tick
  const after = await comfyVramFree();
  if (before != null && after != null) {
    const freed = after - before, real = freed > 256 * 1048576;
    toast(real ? `Freed ${gb(freed)} GB of graphics memory for chatting.` : "The image model wasn't loaded, so there was nothing to free.", { kind: real ? 'ok' : 'info' });
  }
  refreshStatus();
};
// Before chatting: if auto-swap is on and ComfyUI was last to use the GPU, free its models
// so the chat model fits in graphics memory instead of spilling into (much slower) system RAM.
async function freeComfyForChat() {
  if (!$('#unloadBeforeImg').checked || !LS.get('comfyHoldsGpu', false) || imgJob) return;
  try {
    const q = await api('/comfy/queue');
    if ((q.queue_running || []).length || (q.queue_pending || []).length) return;
    await api('/comfy/free', { json: { unload_models: true, free_memory: true } });
    LS.set('comfyHoldsGpu', false);
  } catch { /* ComfyUI offline: nothing to free */ }
}
async function unloadOllama() {
  try {
    const ps = await api('/ollama/api/ps');
    await Promise.all((ps.models || []).map(m => api('/ollama/api/generate', { json: { model: m.name, keep_alive: 0 } })));
  } catch (e) { console.warn('unload failed', e); }
}
// Swap a button's words without moving what sits beside it: the button never gets narrower than it has been,
// so a shorter word (Stop, Saved) doesn't pull the rest of the row under the pointer. Capped at the row's width.
function setLabel(btn, text) {
  const w = Math.ceil(btn.getBoundingClientRect().width);
  if (w > (+btn.dataset.holdW || 0)) { btn.dataset.holdW = w; btn.style.minWidth = `min(${w}px, 100%)`; }
  btn.textContent = text;
}
function flash(btn, text) {
  const o = btn.dataset.flashOf ?? btn.textContent, w = btn.getBoundingClientRect().width;
  if (btn.dataset.flashOf == null && w) Object.assign(btn.style, { boxSizing: 'border-box', width: w + 'px', paddingInline: '0', textAlign: 'center', justifyContent: 'center', whiteSpace: 'nowrap' });   // same size, so nothing beside it moves
  btn.dataset.flashOf = o;   // a second click mid-flash keeps the real word
  btn.textContent = text; announce(text);
  clearTimeout(btn._flashT);
  btn._flashT = setTimeout(() => {
    btn.textContent = o; delete btn.dataset.flashOf;
    for (const k of ['boxSizing', 'width', 'paddingInline', 'textAlign', 'justifyContent', 'whiteSpace']) btn.style[k] = '';
  }, 1200);
}

// ==== Markdown
const KW = 'abstract|and|as|async|await|break|case|catch|class|const|continue|def|default|del|do|elif|else|enum|except|export|extends|false|False|final|finally|fn|for|from|func|function|go|if|impl|import|in|interface|is|let|match|mod|mut|new|nil|None|not|null|or|package|pass|private|protected|pub|public|raise|return|self|static|struct|super|switch|this|throw|throws|true|True|try|type|typeof|undefined|use|var|void|while|with|yield|int|float|double|bool|string|char|long|auto|include|define|using|namespace|template';
const KW_SET = new Set(KW.split('|'));
function highlight(code, lang) {
  const hashComments = /^(py|python|sh|bash|shell|zsh|yaml|yml|toml|rb|ruby|r|ps1|powershell|perl|dockerfile|makefile|ini|conf)$/i.test(lang);
  const re = new RegExp(
    '(\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*' + (hashComments ? '|#[^\\n]*' : '') + (lang.match(/^(sql|lua)$/i) ? '|--[^\\n]*' : '') + ')' +
    '|("""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)' +
    '|\\b(\\d+(?:\\.\\d+)?)\\b' +
    '|([A-Za-z_]\\w*)', 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index));
    if (m[1]) out += `<span class="tok-c">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tok-s">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tok-n">${m[3]}</span>`;
    else out += KW_SET.has(m[4]) ? `<span class="tok-k">${m[4]}</span>` : esc(m[4]);
    last = re.lastIndex;
  }
  return out + esc(code.slice(last));
}

function inline(s) {
  // s is already HTML-escaped
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0001`; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
       .replace(/__([^_]+)__/g, '<strong>$1</strong>')
       .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
       .replace(/~~([^~]+)~~/g, '<del>$1</del>')
       .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
       .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  return s.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${codes[i]}</code>`);
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)/;
function renderText(src) {
  const lines = src.split('\n');
  let html = '', para = [], i = 0;
  // Lists are a stack so sub-bullets nest inside their parent item instead of restarting the
  // numbered list; numbering keeps the source's numbers (<ol start>), and blank lines between
  // items don't end the list.
  const stack = [];   // [{type, indent}]
  const flushPara = () => { if (para.length) { html += `<p>${inline(esc(para.join('\n'))).replace(/\n/g, '<br>')}</p>`; para = []; } };
  const closeTop = () => { html += `</li></${stack.pop().type}>`; };
  const closeList = () => { while (stack.length) closeTop(); };
  const indentOf = s => s.replace(/\t/g, '    ').length;
  for (; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim()) {
      flushPara();
      if (stack.length) {          // keep the list open if it continues after the blank line
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        const next = lines[j] || '';
        if (LIST_ITEM.test(next) || /^\s{2,}\S/.test(next)) continue;
      }
      closeList(); continue;
    }
    if ((m = line.match(/^(#{1,6})\s+(.*)/))) { flushPara(); closeList(); const n = Math.min(m[1].length, 4); html += `<h${n}>${inline(esc(m[2]))}</h${n}>`; continue; }
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { flushPara(); closeList(); html += '<hr>'; continue; }
    if ((m = line.match(/^>\s?(.*)/))) { flushPara(); closeList(); html += `<blockquote>${inline(esc(m[1]))}</blockquote>`; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      flushPara(); closeList();
      const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(esc(c.trim())));
      html += '<table><thead><tr>' + cells(line).map(c => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { html += '<tr>' + cells(lines[i]).map(c => `<td>${c}</td>`).join('') + '</tr>'; i++; }
      i--; html += '</tbody></table>'; continue;
    }
    if ((m = line.match(LIST_ITEM))) {
      flushPara();
      const indent = indentOf(m[1]);
      const type = /\d/.test(m[2]) ? 'ol' : 'ul';
      const num = parseInt(m[2], 10);
      const open = () => { html += type === 'ol' && num !== 1 ? `<ol start="${num}">` : `<${type}>`; stack.push({ type, indent }); };
      while (stack.length && indent < stack.at(-1).indent - 1) closeTop();   // back out of deeper levels
      const top = stack.at(-1);
      if (!top || indent >= top.indent + 2) open();                           // first item, or a nested list
      else if (top.type !== type) { closeTop(); open(); }                    // same level, other list kind
      else html += '</li>';                                                  // next item in the same list
      html += `<li>${inline(esc(m[3]))}`;
      continue;
    }
    if (stack.length && /^\s{2,}\S/.test(line)) { html += '<br>' + inline(esc(line.trim())); continue; }   // continuation of an item
    closeList(); para.push(line);
  }
  flushPara(); closeList();
  return html;
}

function renderMarkdown(src) {
  // Split out fenced code blocks first (an unterminated fence while streaming still renders as code).
  let html = '', last = 0, m;
  const re = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
  while ((m = re.exec(src))) {
    html += renderText(src.slice(last, m.index));
    const lang = m[1].trim();
    html += `<div class="codeblock"><div class="cb-head"><span>${esc(lang || 'code')}</span><button class="copy-code">Copy</button></div><pre><code>${highlight(m[2].replace(/\n$/, ''), lang)}</code></pre></div>`;
    last = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  return html + renderText(src.slice(last));
}

function splitThink(content) {
  const m = content.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
  if (m) return { think: m[1].trim(), rest: content.slice(m[0].length).replace(/^\s+/, ''), open: !m[2] };
  return { think: '', rest: content, open: false };
}

// ==== Chat
const messagesEl = $('#messages');
// Auto-scroll only while you're at the bottom. Scrolling up (wheel, touch, keys, scrollbar) pauses it;
// scrolling back to the bottom resumes it. Content growing on its own doesn't fire 'scroll', so this
// only reacts to real scrolling.
let chatStick = true;
/** Follow-the-bottom switch driven only by *your* scrolling (wheel, touch, scrollbar drag, keys): never by
 *  scroll changes the page or browser make on their own (content shrinking, re-rendering), which would
 *  otherwise flip it back on and drag you down while a reply is still being written. */
function watchUserScroll(el, setStick) {
  let userAt = 0;
  const mark = () => { userAt = Date.now(); };
  el.addEventListener('wheel', e => { mark(); if (e.deltaY < 0) setStick(false); }, { passive: true });
  el.addEventListener('touchmove', mark, { passive: true });
  el.addEventListener('mousedown', mark);                 // scrollbar drag
  el.addEventListener('keydown', e => { if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key)) mark(); });
  document.addEventListener('keydown', e => { if (/^(PageUp|PageDown|Home|End)$/.test(e.key) && !e.target?.closest?.('input, textarea, select')) mark(); });
  el.addEventListener('scroll', () => {
    if (Date.now() - userAt > 1200) return;              // not you: ignore
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  });
}
watchUserScroll(messagesEl, v => { chatStick = v; });

function newConv() {
  const c = { id: uid(), title: 'New chat', model: $('#chatModel').value, preset: $('#chatPreset').value, messages: [], updated: Date.now() };
  convs.unshift(c); currentId = c.id; saveConvs();
  if (shownConvId === '') { shownConvId = c.id; drafts.delete(''); }   // the "new chat" draft now belongs to this chat
  return c;
}

function renderConvList() {
  const q = $('#chatSearch').value.toLowerCase();
  const list = convs
    .filter(c => !q || c.title.toLowerCase().includes(q) || c.messages.some(m => (m.content || '').toLowerCase().includes(q)))
    .sort((a, b) => b.updated - a.updated);
  $('#convList').innerHTML = list.map(c => `
    <div class="conv ${c.id === currentId ? 'active' : ''}" data-id="${c.id}" tabindex="0" role="button" aria-label="${esc(c.title)}"${c.id === currentId ? ' aria-current="true"' : ''}>
      <span class="t" title="${esc(c.title)}. Double-click to rename">${c.id === streamingConvId ? '<span class="live-dot" title="Replying…"></span>' : ''}${esc(c.title)}</span>
      ${c.ctxTokens ? `<span class="tk" title="Memory this chat uses, in tokens">${fmtK(c.ctxTokens)} tok</span>` : ''}
      <button class="x" title="Rename chat" aria-label="Rename chat ${esc(c.title)}" data-ren="${c.id}" data-asset="A017">Rename</button>
      <button class="x" title="Delete chat" aria-label="Delete chat ${esc(c.title)}" data-del="${c.id}" data-asset="A018">Delete</button>
    </div>`).join('') || '<div class="pad-s muted">No chats yet</div>';
}
async function renameConv(id) {
  const c = convs.find(x => x.id === id); if (!c) return;
  const name = await askText('Rename chat', c.title, { ok: 'Rename' });
  if (!name) return;
  c.title = name.slice(0, 80);
  c.titleSet = true;              // a name you chose is never replaced by an automatic title
  saveConvs(); renderConvList();
}
$('#convList').onclick = e => {
  const ren = e.target.closest('[data-ren]');
  if (ren) { e.stopPropagation(); renameConv(ren.dataset.ren); return; }
  const del = e.target.closest('[data-del]');
  if (del) {
    e.stopPropagation();
    if (del.dataset.del === streamingConvId) return toast('This chat is still replying. Stop it first, then delete it.', { kind: 'warn' });
    const idx = convs.findIndex(x => x.id === del.dataset.del), c = convs[idx];
    if (!c) return;
    const wasCurrent = currentId === c.id;
    convs = convs.filter(x => x !== c);
    drafts.delete(c.id);
    if (wasCurrent) { currentId = convs[0]?.id || null; shownConvId = undefined; swapDraft(); }
    saveConvs(); renderConvList(); renderMessages();
    toast(`Deleted "${c.title}".`, { action: { label: 'Undo', fn: () => {   // deleting is instant; undo puts it back
      if (convs.some(x => x.id === c.id)) return;
      convs.splice(Math.min(idx, convs.length), 0, c);
      if (wasCurrent) { currentId = c.id; shownConvId = undefined; swapDraft(); }
      saveConvs(); renderConvList(); renderMessages();
    } } });
    return;
  }
  // Switching is allowed while a reply streams; it keeps going in its own chat.
  const row = e.target.closest('.conv');
  if (row && row.dataset.id !== currentId) { currentId = row.dataset.id; saveConvs(); openConv(); }
};
$('#convList').addEventListener('keydown', e => {   // rows open with Enter/Space like buttons
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('conv')) { e.preventDefault(); e.target.click(); }
});
$('#convList').ondblclick = e => { const row = e.target.closest('.conv'); if (row) renameConv(row.dataset.id); };
$('#chatSearch').oninput = renderConvList;
$('#newChat').onclick = () => { currentId = null; saveConvs(); openConv(); if (!onTouch()) $('#prompt').focus(); };
let streamingConvId = null;   // the chat that's currently receiving a reply (one at a time)

// Unsent text and attachments belong to the chat they were typed in, not to the message box.
const drafts = new Map();        // chat id ('' = new chat) -> { text, attachments }
let shownConvId;                 // the chat whose draft is in the message box right now
function swapDraft() {
  const next = currentId || '';
  if (shownConvId === next) return;
  if (shownConvId !== undefined) {
    const text = promptEl.value;
    if (text.trim() || attachments.length) drafts.set(shownConvId, { text, attachments });
    else drafts.delete(shownConvId);
  }
  const d = drafts.get(next);
  promptEl.value = d?.text || '';
  attachments = d ? [...d.attachments] : [];
  renderAttachments(); autosize();
  shownConvId = next;
}

function openConv() {
  const c = currentConv();
  if (c) {
    if (models.includes(c.model)) $('#chatModel').value = c.model;
    if (c.preset) $('#chatPreset').value = c.preset;
  }
  swapDraft();
  renderConvList(); renderMessages();
}

function renderMessages() {
  const c = currentConv();
  updateCtxMeter();
  if (!c || !c.messages.length) {
    messagesEl.innerHTML = `<div class="empty">
      <h2><span class="${models.length ? 'lamp done' : !statusChecked ? 'lamp working' : 'lamp'}" aria-hidden="true"></span>${esc(greeting())}${models.length ? '<span class="sr-only"> (a chat model is ready)</span>' : ''}</h2>
      ${models.length ? '<div>Ask a question, or choose a suggestion.</div>' : `<div>${!statusChecked ? 'Checking for chat models…' : '<span class="err">No chat model found.</span> ' + (REMOTE ? 'Start Ollama in the sidebar, or add a model in Lumi on the PC.' : 'Start Ollama in the sidebar, or download a model.')}</div>${statusChecked && !REMOTE ? '<div class="mt-2"><button type="button" class="btn" data-get="guide">Open model guide</button></div>' : ''}`}
      <div class="suggestions">
        <button data-s="/img a cozy cabin in a snowy forest at night, warm light in the windows, cinematic">Create a picture of a snowy cabin<small>The first picture takes longer while the image model loads</small></button>
        <button data-s="Help me write a detailed image prompt for: ">Write an image prompt</button>
        <button data-s="Explain in simple words what LoRA strength does and what values I should try.">Explain LoRA strength</button>
        <button data-s="Give me 5 fun, creative ideas for pictures I could make today.">Suggest picture ideas</button>
      </div></div>`;
    return;
  }
  messagesEl.innerHTML = '';
  c.messages.forEach((m, i) => {
    if (c.summary && i === c.compactIndex) messagesEl.appendChild(compactDivider(c));
    messagesEl.appendChild(msgEl(m, i, c));
  });
  if (c.summary && c.compactIndex >= c.messages.length) messagesEl.appendChild(compactDivider(c));
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateCtxMeter();
}
function compactDivider(c) {
  const d = document.createElement('div');
  d.className = 'compact-divider';
  d.innerHTML = `<details><summary>Messages above were summarized (~${fmtK(estimateTokens(c.summary))} tokens). The model only sees this summary plus the messages below. Open to read it.</summary><div class="sum-body"></div></details>`;
  $('.sum-body', d).textContent = c.summary;
  return d;
}
const msgNode = i => messagesEl.querySelector(`.msg[data-idx="${i}"]`);
messagesEl.addEventListener('click', e => {
  const s = e.target.closest('[data-s]');
  if (s) { $('#prompt').value = s.dataset.s.replace(/\\n/g, '\n'); autosize(); $('#prompt').focus(); return; }
  const cp = e.target.closest('.copy-code');
  if (cp) { navigator.clipboard.writeText(cp.closest('.codeblock').querySelector('code').innerText); flash(cp, 'Copied'); return; }
  const act = e.target.closest('[data-act]');
  if (act) return msgAction(act.dataset.act, +act.dataset.i, act);
  const img = e.target.closest('img[data-full]');
  if (img) openLightbox(img.dataset.full, img.dataset.info || '');
});

function msgEl(m, i, c) {
  const el = document.createElement('div');
  const isLast = i === c.messages.length - 1;
  el.className = 'msg ' + (m.role === 'image' ? 'assistant image-gen' : m.role) + (c.summary && i < c.compactIndex ? ' compacted' : '');
  el.dataset.idx = i;
  const avatar = m.role === 'user' ? youAvatarHtml() : m.role === 'image' ? '<span class="avatar" data-asset="A007" aria-hidden="true"></span>' : '<span class="avatar ai" data-asset="A001" aria-hidden="true"></span>';
  const who = m.role === 'user' ? esc(youName() || 'You') : 'Lumi' + (m.role === 'assistant' && m.model ? ` <span class="who-model" title="${esc(m.model)}">${esc(niceModel(m.model))}</span>` : '');
  let actions = `<button data-act="copy" data-i="${i}">Copy</button>`;
  if (m.role === 'assistant' && isLast) actions += `<button data-act="regen" data-i="${i}" data-asset="A020">Regenerate</button>`;
  if (m.role === 'image') actions = `<button data-act="reimg" data-i="${i}" data-asset="A020">Make another</button>` + (m.urls?.length ? `<button data-act="editimg" data-i="${i}" data-asset="A017">Edit image</button><button data-act="delimg" data-i="${i}" data-asset="A018">Delete</button>` : '');
  if (m.role === 'user') actions += `<button data-act="edit" data-i="${i}" data-asset="A017">Edit</button>`;
  el.innerHTML = `${avatar}<div class="body">
      <div class="who">${who}<span class="actions">${actions}</span></div>
      <div class="msg-images"></div><div class="slot-think"></div><div class="content"></div><div class="meta"></div></div>`;
  fillMsg(el, m, !!m.live);
  return el;
}

function fillMsg(el, m, streaming = false) {
  const imgs = $('.msg-images', el), content = $('.content', el), think = $('.slot-think', el), meta = $('.meta', el);
  if (m.role === 'user') {
    imgs.innerHTML = msgImgIds(m).map(id => `<img loading="lazy" src="${pageImg(chatImgUrl(id))}" data-full="${chatImgUrl(id)}" alt="Attached image">`).join('') +
      (m.images || []).map(b => `<img src="data:image/*;base64,${b}" data-full="data:image/*;base64,${b}" alt="Attached image">`).join('') +
      (m.imgsOff && (msgImgIds(m).length || m.images?.length) ? '<span class="off-note">not sent to the model any more (to save memory)</span>' : '');
    imgs.classList.toggle('off', !!m.imgsOff);
    content.innerHTML = renderMarkdown(m.content);   // user messages render markdown too (code blocks, lists, bold…)
    meta.textContent = '';
    return;
  }
  if (m.role === 'image') {
    if (m.status === 'pending') content.innerHTML = `<div class="muted"><span class="lamp working" aria-hidden="true"></span>${esc(m.progress || 'Generating…')}</div>`;
    else if (m.error) content.innerHTML = `<div class="err" data-asset="A031">Problem: ${esc(m.error).replace(/\n/g, '<br>')}</div><div class="muted small">Press Make another to try again.</div>`;
    else content.innerHTML = `<div class="muted">${esc(m.content)}${m.deleted && !m.urls?.length ? ' <i>(image deleted)</i>' : ''}</div>`;
    imgs.innerHTML = (m.urls || []).map(u => `<img src="${esc(pageImg(u))}" data-full="${esc(u)}" data-info="${esc(m.content)}" alt="Generated image">`).join('');
    meta.textContent = m.seed != null && !m.error && m.status !== 'pending' ? `seed ${m.seed}${m.secs ? ` · ${m.secs}s` : ''}` : '';
    return;
  }
  // assistant
  const sp = splitThink(m.content || '');
  const thinking = ((m.thinking || '') + (sp.think ? '\n' + sp.think : '')).trim();
  const thinkingLive = streaming && (sp.open || (!sp.rest && !!m.thinking));
  if (thinking) {
    let d = $('details', think);
    if (!d) { think.innerHTML = '<details class="thinking"><summary></summary><div class="think-body"></div></details>'; d = $('details', think); }
    const label = thinkingLive ? 'Thinking…' : 'Thought process';
    if ($('summary', d).textContent !== label) $('summary', d).textContent = label;
    const tb = $('.think-body', d);
    // Follow new thinking only if the box was already at its bottom: scrolling up inside it now sticks.
    if (tb.textContent !== thinking) {
      const follow = !tb.textContent || tb.scrollHeight - tb.scrollTop - tb.clientHeight < 30;
      tb.textContent = thinking;
      if (thinkingLive && follow && !userHolding()) tb.scrollTop = tb.scrollHeight;
    }
  } else think.innerHTML = '';
  if (streaming && !thinking && !sp.rest) content.innerHTML = `<span class="muted">${esc(m.waitHint || 'Thinking…')}</span>`;
  else if (m.error) content.innerHTML = renderMarkdown(sp.rest) + `<p class="err" data-asset="A031">Problem: ${esc(m.error)}</p><p class="muted small">If this was the last reply, press Regenerate to try again.</p>`;
  else content.innerHTML = renderMarkdown(sp.rest);
  content.classList.toggle('cursor', streaming && !thinkingLive);
  meta.textContent = m.stats || '';
}

function msgAction(act, i, btn) {
  const c = currentConv(); if (!c) return;
  const m = c.messages[i];
  if (act === 'copy') {
    const txt = m.role === 'assistant' ? splitThink(m.content).rest : (m.role === 'image' ? (m.urls || []).map(u => location.origin + u).join('\n') : m.content);
    navigator.clipboard.writeText(txt); flash(btn, 'Copied');
  } else if (['regen', 'edit'].includes(act) && c.messages.at(-1)?.live && !chatAbort) {
    toast('This chat is getting a reply on another device. Wait for it first.');
  } else if (act === 'regen' && !chatAbort) {
    truncateConv(c, i); renderMessages(); runAssistant(c);
  } else if (act === 'edit' && !chatAbort) {
    // No question first: the message goes back into the box, and Undo restores the chat exactly as it was.
    const before = { messages: c.messages.slice(), summary: c.summary, compactIndex: c.compactIndex, ctxTokens: c.ctxTokens,
      draft: $('#prompt').value, attachments: attachments.slice() };
    $('#prompt').value = m.content; attachments = m.images ? [...m.images] : []; renderAttachments();
    Promise.all(msgImgIds(m).map(chatImageB64)).then(b => { attachments.push(...b); renderAttachments(); });
    const removed = c.messages.length - i;
    truncateConv(c, i); saveConvs(); renderMessages(); autosize(); $('#prompt').focus();
    toast(`Editing your message. ${removed > 1 ? `The ${removed - 1} message${removed > 2 ? 's' : ''} after it ${removed > 2 ? 'were' : 'was'} removed.` : ''}`.trim(), {
      action: { label: 'Undo', fn: () => {
        if (chatAbort || currentConv() !== c) return toast("Can't undo now: this chat has changed.", { kind: 'warn' });
        Object.assign(c, { messages: before.messages, summary: before.summary, compactIndex: before.compactIndex, ctxTokens: before.ctxTokens });
        $('#prompt').value = before.draft; attachments = before.attachments; renderAttachments(); autosize();
        saveConvs(); renderConvList(); renderMessages();
      } } });
  } else if (act === 'reimg') {
    chatImage(c, m.content);
  } else if (act === 'editimg') {
    refFromAppImage(m.urls[0]).then(ref => {
      refsBy.edit = [ref]; showView('image'); setImgMode('edit');
      $('#imgPrompt').value = ''; $('#imgPrompt').focus();
    }).catch(e => toastError("Couldn't open the image for editing in ComfyUI", e));
  } else if (act === 'delimg') {
    const items = (m.urls || []).map(u => gallery.find(g => g.url === u) || { url: u });
    askConfirm(`${items.length > 1 ? `These ${items.length} image files` : 'This image file'} will go to the Recycle Bin.`,
      { title: items.length > 1 ? 'Delete these images?' : 'Delete this image?', ok: 'Delete', danger: true })
      .then(yes => yes && deleteImages(items).catch(e => toastError("Couldn't delete the image", e)));
  }
}
// Remove messages from index i on. If that cuts into the compacted part, the summary no longer matches -> drop it.
function truncateConv(c, i) {
  c.messages.splice(i);
  if (c.summary && i <= c.compactIndex) { delete c.summary; delete c.compactIndex; }
  delete c.ctxTokens;
}

// ==== Tokens & compaction
const estimateTokens = s => Math.ceil((s || '').length / 3.6);
const fmtK = n => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
const SUMMARY_HEADER = '## Summary of the earlier part of this conversation\n';

/** The exact message list sent to Ollama: system prompt (+ summary) and the messages after the compaction point. */
function buildHistory(c) {
  const start = c.summary ? c.compactIndex : 0;
  const history = c.messages.slice(start)
    .filter(m => (m.role === 'user' || m.role === 'assistant') && !(m.role === 'assistant' && m.error && !m.content))
    .map(m => {
      const o = { role: m.role, content: m.role === 'assistant' ? splitThink(m.content).rest : m.content };
      if (!m.imgsOff) {   // imgsOff: the user chose to stop sending this message's images (they stay visible)
        if (m.images?.length) o.images = [...m.images];
        if (msgImgIds(m).length) o.imgIds = [...msgImgIds(m)];   // turned into base64 right before sending
      }
      return o;
    });
  let sys = systemPrompt(c.preset || 'general');
  if (youName()) sys = (sys ? sys + '\n\n' : '') + `The person you are talking with is called ${youName()}.`;
  if (c.taskNote) sys = (sys ? sys + '\n\n' : '') + taskNoteBlock(c.taskNote);
  if (c.summary) sys = (sys ? sys + '\n\n' : '') + SUMMARY_HEADER + c.summary;
  if (sys) history.unshift({ role: 'system', content: sys });
  return history;
}
const estimateHistory = h => h.reduce((t, m) => t + 4 + estimateTokens(m.content) + ((m.images?.length || 0) + (m.imgIds?.length || 0)) * 768, 0);
// Calibrate the character-based estimate with the real count Ollama reported last time.
const convRatio = c => c.ctxTokens && c.ctxEst ? Math.min(2.5, Math.max(0.5, c.ctxTokens / c.ctxEst)) : 1;
function contextTokens(c) {
  if (c.ctxTokens && c.ctxMsgs === c.messages.length) return { n: c.ctxTokens, exact: true };
  return { n: Math.round(estimateHistory(buildHistory(c)) * convRatio(c)), exact: false };
}
function updateCtxMeter() {
  const c = currentConv();
  const max = +settings.num_ctx || 32768;
  const { n, exact } = c ? contextTokens(c) : { n: 0, exact: true };
  const pct = Math.min(100, (n / max) * 100);
  const limit = settings.compactAt > 0 ? Math.round(max * settings.compactAt / 100) : 0;
  $('#ctxText').textContent = `${exact ? '' : '~'}${fmtK(n)} / ${fmtK(max)} tokens${c?.summary ? ' · summarized' : ''}`;
  const fill = $('#ctxFill');
  fill.style.width = pct + '%';
  fill.className = limit && n >= limit * 0.85 ? (n >= limit ? 'full' : 'warn') : '';
  $('#ctxMeter').title = [
    'Tokens the model reads with the next message (its instructions, the summary and the chat so far).',
    limit ? `Older messages are summarized at ${fmtK(limit)} tokens (${settings.compactAt}% of the ${fmtK(max)} memory).` : 'Automatic summarizing is off.',
    c ? `Tokens generated in this chat: ${(c.genTokens || 0).toLocaleString()}` : '',
    c?.compactions ? `Summarized ${c.compactions}× so far.` : '',
    c?.taskNote ? 'A task note goes with every message (More, Task note).' : '',
  ].filter(Boolean).join('\n');
}

// ---- Task note: a short Goal / Rules / Done / Next note kept outside the history. It goes with every request,
// is never summarized away, and is rewritten from the old note each time older messages are summarized,
// so the model keeps the user's task and rules however long the chat gets. Used by Chat and Code.
const TASK_NOTE_PROMPT = `You keep a short task note for an AI assistant, so it never loses track of what the user asked for when older messages are summarized.
Write the note from the previous note (if any) and the conversation below. Use exactly these four headings, each followed by short bullet points:
## Goal
What the user is trying to get done overall.
## Rules
Every instruction, constraint or preference the user gave about how to do it, word for word when short. Never drop a rule from the previous note unless the user took it back.
## Done
Steps finished so far, with the file names, numbers or results that matter.
## Next
What remains, in order. The first bullet is the very next step.
Keep it under 250 words. Write in the conversation's language. No other text.
If there is no task (casual talk or one-off questions), reply with exactly: NONE`;
/** Rewrite the task note. Returns the new note, '' when there is no task, or the old note if the model fails. */
async function writeTaskNote(model, prev, transcript, signal) {
  const maxChars = Math.floor((+settings.num_ctx || 32768) * 0.7 * 3.6);
  if (transcript.length > maxChars) transcript = '[…older part cut…]\n' + transcript.slice(-maxChars);
  try {
    const out = splitThink(await ollamaOnce(model, [
      { role: 'system', content: TASK_NOTE_PROMPT },
      { role: 'user', content: (prev ? `PREVIOUS NOTE:\n${prev}\n\n` : '') + `CONVERSATION:\n\n${transcript}` },
    ], { temperature: 0.1, signal })).rest.trim();
    if (!out) return prev || '';
    return /^NONE\.?$/i.test(out) ? (prev || '') : out.slice(0, 4000);
  } catch (e) { if (e.name === 'AbortError') throw e; return prev || ''; }
}
/** The note as the model reads it, right after the system prompt. */
const taskNoteBlock = note => note ? `## Task note\nThis note is kept when older messages are summarized. Keep working toward its Goal, follow every Rule, and continue from Next.\n${note}` : '';
/** Let the user read, edit or clear a task note. Resolves the new text ('' = cleared), or null if cancelled. */
const editTaskNote = (note, where) => openDialog({
  title: 'Task note',
  message: `Lumi sends this note with every ${where === 'code' ? 'step' : 'message'}, so the ${where === 'code' ? 'agent' : 'model'} keeps your goal and rules after older ${where === 'code' ? 'steps' : 'messages'} are summarized. Lumi rewrites it each time it summarizes, starting from what is here. Leave it empty to remove it.`,
  ok: 'Save note', input: { value: note || '', multiline: true, allowEmpty: true, label: 'Task note' },
});

const SUMMARIZE_PROMPT = `You compress chat history so the conversation can continue with less context.
Write a faithful summary of the conversation below for the assistant's own memory. Include:
- what the user is trying to do, their preferences and any instructions they gave
- key facts, names, numbers, decisions and conclusions
- code, file names, commands or text that is still relevant (copy short snippets verbatim)
- anything unresolved or that the assistant promised to do next
Use concise bullet points under short headings. Write in the conversation's language. Do not add commentary.
If a previous summary is given, merge it in — the result must replace it.`;

/** Summarize everything except the last few messages. Returns false if there's nothing to compact. */
async function compactConv(c, signal, keepOverride) {
  // keepOverride = 1 keeps only the latest exchange (used when a few image-heavy messages fill the context)
  const keep = keepOverride || Math.max(2, settings.keepMsgs | 0 || 6);
  const start = c.summary ? c.compactIndex : 0;
  // Keep the last `keep` messages before the newest one (which may be the message being sent right now).
  let cut = c.messages.length - 1 - keep;
  if (cut <= start) return false;      // fewer messages than "keep", nothing older to summarize yet
  while (cut < c.messages.length && c.messages[cut]?.role !== 'user') cut++;   // kept part starts with a user turn
  if (cut <= start || cut >= c.messages.length) return false;
  const label = m => m.role === 'user' ? 'USER' : m.role === 'image' ? 'IMAGE GENERATED' : 'ASSISTANT';
  const asText = m => {
    let t = m.role === 'assistant' ? splitThink(m.content || '').rest : (m.content || '');
    const nImg = (m.images?.length || 0) + msgImgIds(m).length;
    if (nImg) t += `\n[${nImg} image(s) attached]`;
    if (m.role === 'image') t = `[prompt: ${m.content}]`;
    return `${label(m)}:\n${t}`;
  };
  let transcript = c.messages.slice(start, cut).map(asText).join('\n\n');
  // Leave room for the summary itself: keep the transcript under ~80% of the window (drop the oldest text if needed).
  const maxChars = Math.floor((+settings.num_ctx || 32768) * 0.8 * 3.6) - (c.summary || '').length;
  if (transcript.length > maxChars) transcript = '[…older part cut…]\n' + transcript.slice(-maxChars);
  const summary = await ollamaOnce($('#chatModel').value, [
    { role: 'system', content: SUMMARIZE_PROMPT },
    { role: 'user', content: (c.summary ? `PREVIOUS SUMMARY:\n${c.summary}\n\n` : '') + `CONVERSATION TO SUMMARIZE:\n\n${transcript}` },
  ], { temperature: 0.2, signal });
  const clean = splitThink(summary).rest.trim();
  if (!clean) throw new Error('The model wrote an empty summary, so nothing was summarized. Try again, or choose another chat model.');
  // The task note reads the whole chat since the last summary (the summarized part and the kept part),
  // so Done and Next are current; a failure here keeps the old note and never stops the summary.
  const note = await writeTaskNote($('#chatModel').value, c.taskNote,
    (c.summary ? `EARLIER SUMMARY:\n${c.summary}\n\n` : '') + c.messages.slice(start).map(asText).join('\n\n'), signal);
  if (note) c.taskNote = note;
  c.summary = clean; c.compactIndex = cut; c.compactions = (c.compactions || 0) + 1;
  delete c.ctxTokens;
  saveConvs();
  return true;
}

// Images still sent to the model (not yet summarized away or switched off), excluding the newest user message.
function sentImageCount(c, exceptLast = false) {
  const start = c.summary ? c.compactIndex : 0;
  const msgs = c.messages.slice(start);
  const lastUser = exceptLast ? msgs.map(m => m.role).lastIndexOf('user') : -1;
  return msgs.reduce((t, m, i) => t + (m.role === 'user' && !m.imgsOff && i !== lastUser ? msgImgIds(m).length + (m.images?.length || 0) : 0), 0);
}
function stopSendingImages(c) {
  for (const m of c.messages) if (m.role === 'user' && (msgImgIds(m).length || m.images?.length)) m.imgsOff = true;
  delete c.ctxTokens; saveConvs();
}

$('#compactBtn').onclick = async () => {
  const c = currentConv();
  if (!c || chatAbort) return;
  const btn = $('#compactBtn');
  chatAbort = new AbortController();
  btn.disabled = true; setLabel(btn, 'Summarizing…');
  try {
    let did = await compactConv(c, chatAbort.signal);
    if (!did) {
      const max = +settings.num_ctx || 32768, pct = Math.round(100 * contextTokens(c).n / max);
      const userTurns = c.messages.filter(m => m.role === 'user').length;
      const imgs = sentImageCount(c);
      if (userTurns >= 2 && await askConfirm(`This chat is still short (fewer than ${settings.keepMsgs} messages, so normally nothing is summarized yet). Its memory is ${pct}% full${imgs ? ` (${imgs} attached image${imgs > 1 ? 's' : ''})` : ''}${pct < 50 ? ', so there\'s no need to compact yet' : ''}.\n\n` +
          'Images in the summarized part stop being sent to the model (they stay visible), and the model keeps what it said about them.',
          { title: 'Summarize all but your latest message?', ok: 'Summarize' })) {
        did = await compactConv(c, chatAbort.signal, 1);
      } else if (imgs && await askConfirm(`The memory is ${pct}% full, mostly from ${imgs} attached image${imgs > 1 ? 's' : ''}, and there's nothing older to summarize.\n\n` +
          'They stay visible in the chat, and the model keeps what it already said about them. You can attach any again later.',
          { title: 'Stop sending the images to the model?', ok: 'Stop sending them' })) {
        stopSendingImages(c); did = true;
      } else if (!imgs && userTurns < 2) {
        toast('Nothing to summarize yet: this chat only has one exchange.');
      }
    }
  } catch (e) { toastError("Couldn't summarize the chat", e); }
  finally { chatAbort = null; btn.disabled = false; setLabel(btn, 'Summarize older messages'); renderMessages(); }
};

// ---- composer
const promptEl = $('#prompt');
function autosize() {
  promptEl.style.height = 'auto';
  // A hidden box (Chat tab not showing) measures 0 px: keep the natural height then instead of squashing it.
  if (promptEl.scrollHeight) promptEl.style.height = Math.min(promptEl.scrollHeight + 2, 240) + 'px';   // + the border
}
promptEl.addEventListener('input', autosize);
promptEl.addEventListener('keydown', e => {
  if (enterSends(e)) { e.preventDefault(); send(); }
});
promptEl.addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); addFiles(files); }
});
$('#attachInput').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
async function addFiles(files) {
  for (const f of files) {
    const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.readAsDataURL(f); });
    attachments.push(b64);
  }
  renderAttachments();
}
function renderAttachments() {
  $('#attachments').innerHTML = attachments.map((b, i) => `<div class="att"><img src="data:image/*;base64,${b}" alt="Attached image"><button data-rm="${i}" title="Remove this image" aria-label="Remove this image" data-asset="A013">Remove</button></div>`).join('');
}
$('#attachments').onclick = e => { const b = e.target.closest('[data-rm]'); if (b) { attachments.splice(+b.dataset.rm, 1); renderAttachments(); } };
$('#sendBtn').onclick = send;
promptEl.addEventListener('input', () => updateSendState());
$('#stopBtn').onclick = () => {
  if (chatAbort) return chatAbort.abort();
  const m = currentConv()?.messages.at(-1);   // a reply this page only follows (see live.js)
  if (m?.live) stopReply(m.rid);
};
$('#chatModel').onchange = () => { LS.set('chatModel', $('#chatModel').value); const c = currentConv(); if (c) { c.model = $('#chatModel').value; saveConvs(); } };
$('#chatPreset').onchange = () => { const c = currentConv(); if (c) { c.preset = $('#chatPreset').value; saveConvs(); } LS.set('preset', $('#chatPreset').value); };
$('#thinkMode').onchange = () => LS.set('think', $('#thinkMode').value);

async function send() {
  if (chatAbort) {   // one reply at a time (one GPU): say so instead of ignoring the key press
    const busy = convs.find(x => x.id === streamingConvId);
    const ph = promptEl.placeholder;
    promptEl.placeholder = busy && busy.id !== currentId
      ? `Still replying in “${busy.title}”. Wait for it, or press Stop.` : 'Still replying. Wait for it, or press Stop.';
    setTimeout(() => { promptEl.placeholder = ph; }, 3500);
    return;
  }
  const text = promptEl.value.trim();
  if (!text && !attachments.length) return;
  if (currentConv()?.messages.at(-1)?.live) return toast('This chat is getting a reply on another device. Your message is still in the box.', { kind: 'warn' });
  // No chat model (Ollama offline)? Keep what was typed instead of posting a message nobody will answer.
  if (!$('#chatModel').value && !/^\/(img|image)\s/i.test(text)) {
    toastError(null, 'No chat model is available yet, so your message is still in the box. Is Ollama running? Start it, then send again.');
    return;
  }
  // Attached images are saved as files first; the chat only keeps short references to them.
  let imgIds = [];
  if (attachments.length) {
    $('#sendBtn').disabled = true;
    try { imgIds = await Promise.all(attachments.map(uploadChatImage)); }
    catch (e) { toastError("Couldn't attach the image. Your message is still in the box", e); return; }
    finally { updateSendState(); }
  }
  const c = currentConv() || newConv();
  promptEl.value = ''; autosize();
  const imgCmd = text.match(/^\/(img|image)\s+([\s\S]+)/i);
  if (imgCmd) {
    c.messages.push({ role: 'user', content: text });
    if (c.title === 'New chat') c.title = imgCmd[2].slice(0, 44);
    chatImage(c, imgCmd[2].trim());
    return;
  }
  c.messages.push({ role: 'user', content: text, ...(imgIds.length ? { imgIds } : {}) });
  attachments = []; renderAttachments();
  if (c.title === 'New chat') {
    const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>~\[\]]/g, '').replace(/\s+/g, ' ').trim() || 'Chat';
    c.title = plain.slice(0, 48) + (plain.length > 48 ? '…' : '');
  }
  c.model = $('#chatModel').value;
  c.preset = $('#chatPreset').value;
  renderConvList(); renderMessages();
  runAssistant(c);
}

function systemPrompt(preset) { return (settings.prompts[preset] || '').trim(); }

async function runAssistant(c) {
  const model = $('#chatModel').value;
  if (!model) { toastError(null, 'No chat model is available yet. Is Ollama running? Start it, then send again.'); return; }
  chatAbort = new AbortController();
  $('#sendBtn').hidden = true; $('#stopBtn').hidden = false;

  // Auto-compact when the next request (plus room for a reply) would pass the threshold.
  const limit = settings.compactAt > 0 ? (+settings.num_ctx || 32768) * settings.compactAt / 100 : Infinity;
  if (contextTokens(c).n + 1024 > limit) {
    const note = document.createElement('div');
    note.className = 'sys-note'; note.textContent = 'This chat is near its memory limit. Summarizing older messages…';
    messagesEl.appendChild(note); messagesEl.scrollTop = messagesEl.scrollHeight;
    try {
      // Normal compaction first; if a few big (image-heavy) messages are the problem, summarize everything
      // but the new message; as a last resort stop re-sending earlier images.
      if (!(await compactConv(c, chatAbort.signal)) && !(await compactConv(c, chatAbort.signal, 1)) && sentImageCount(c, true)) {
        const last = c.messages.map(m => m.role).lastIndexOf('user');
        c.messages.forEach((m, i) => { if (i !== last && m.role === 'user' && (msgImgIds(m).length || m.images?.length)) m.imgsOff = true; });
        delete c.ctxTokens; saveConvs();
        note.textContent = 'The chat\'s memory was full of earlier pictures. They are no longer sent to the model, but you can still see them.';
      }
    } catch (e) {
      if (e.name === 'AbortError') { chatAbort = null; $('#sendBtn').hidden = false; $('#stopBtn').hidden = true; note.remove(); return; }
      note.textContent = 'Problem: could not summarize older messages (' + e.message + '). Sending the full history instead.';
    }
    renderMessages();
  }
  const history = buildHistory(c);
  const sentEst = estimateHistory(history);

  const msg = { role: 'assistant', content: '', thinking: '', model, rid: uid(), live: true };   // live: still being written
  c.messages.push(msg); c.updated = Date.now(); saveConvs();   // the server fills this one in if this page goes away
  if (messagesEl.querySelector('.empty')) messagesEl.innerHTML = '';
  const el = msgEl(msg, c.messages.length - 1, c);
  fillMsg(el, msg, true);   // show the "waiting for the model" hint straight away
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;

  const body = { model, messages: history, stream: true, keep_alive: settings.keep_alive || '10m' };
  const think = $('#thinkMode').value;
  if (think !== 'auto') body.think = think === 'on';

  streamingConvId = c.id; renderConvList();
  chatStick = true;   // a new reply starts following again
  // The reply's element on screen: only while its chat is the one being viewed (you can switch away).
  const liveNode = () => currentId === c.id ? msgNode(c.messages.indexOf(msg)) : null;
  // Repaint at most once per frame; long replies re-render their whole markdown on each paint, so space those out.
  let pending = false, lastPaint = 0, finished = false;
  const paint = () => {
    if (pending) return; pending = true;
    const len = (msg.content || '').length;
    const gap = len > 16000 ? 250 : len > 4000 ? 100 : 0;
    const wait = Math.max(0, lastPaint + gap - performance.now());
    const run = () => requestAnimationFrame(() => {
      pending = false;
      if (finished) return;   // the final render already replaced the live node
      lastPaint = performance.now();
      const node = liveNode(); if (!node) return;
      fillMsg(node, msg, true);
      if (chatStick && !userHolding()) messagesEl.scrollTop = messagesEl.scrollHeight;   // only while you haven't scrolled up
    });
    if (wait) setTimeout(run, wait); else run();
  };
  announce('Lumi is replying');
  const finish = j => {
    const tps = j.eval_count && j.eval_duration ? (j.eval_count / (j.eval_duration / 1e9)).toFixed(1) : null;
    msg.stats = j.lumi_blocked ? 'Held by a content check'
      : [`${j.eval_count || 0} tokens`, tps && `${tps} tok/s`, j.total_duration && `${(j.total_duration / 1e9).toFixed(1)}s`,
        j.done_reason === 'length' && `stopped at the ${fmtK(REPLY_CAP)} token limit`].filter(Boolean).join(' · ');
    // Real context size = prompt tokens + this reply. Remember it (and our estimate) for the meter.
    c.ctxTokens = (j.prompt_eval_count || 0) + (j.eval_count || 0);
    c.ctxEst = sentEst + estimateTokens(splitThink(msg.content).rest);
    c.ctxMsgs = c.messages.length;
    c.genTokens = (c.genTokens || 0) + (j.eval_count || 0);
  };
  let asked = false, complete = false;

  try {
    // Image references -> image data for the model (Ollama wants base64 in "images").
    for (const h of history) {
      if (!h.imgIds) continue;
      h.images = [...(h.images || []), ...(await Promise.all(h.imgIds.map(chatImageB64)))];
      delete h.imgIds;
    }
    await freeComfyForChat();
    // Say what's actually happening before the first word arrives.
    try {
      const ps = await api('/ollama/api/ps');
      const loaded = (ps.models || []).some(x => x.name === model || x.model === model);
      const ctx = contextTokens(c).n;
      msg.waitHint = !loaded ? 'Loading the model into memory. This takes a moment the first time…'
        : ctx > 8000 ? `Reading the conversation (~${fmtK(ctx)} tokens)…` : 'Thinking…';
    } catch { msg.waitHint = 'Thinking…'; }
    paint();
    body.options = await replyOptions(model, think, +settings.temperature);
    await flushSync();   // the server must have this chat before it can finish the reply in it
    const ask = () => fetch('/ollama/api/chat', { method: 'POST', headers: replyHeaders({ id: msg.rid, kind: 'chat', chat: c.id, title: c.title, view: 'chat' }), body: JSON.stringify(body), signal: chatAbort.signal });
    asked = true;
    let r = await ask();
    if (!r.ok) {
      let err = errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`;
      if ('think' in body && /think/i.test(err)) {           // model doesn't support thinking -> retry without
        delete body.think;
        r = await ask();
        if (!r.ok) err = errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`; else err = null;
      }
      if (err) throw new Error(/image|vision/i.test(err) && history.some(h => h.images) ? err + '. This model may not be able to see pictures. Choose one that can (such as gemma3, qwen2.5vl or llava) and send again.' : err);
    }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', looped = false;
    const looping = loopCheck();
    while (!looped) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        if (j.message?.content) msg.content += j.message.content;
        if (j.message?.thinking) msg.thinking += j.message.thinking;
        if (j.lumi_replace != null) { msg.content = j.lumi_replace; msg.thinking = ''; }   // held by a content check
        // Thinking that keeps repeating itself never recovers: stop the reply instead of filling the context.
        if (looping(msg.thinking || splitThink(msg.content).think)) {
          looped = true;
          await reader.cancel().catch(() => {}); stopReply(msg.rid);
          msg.error = 'the model kept repeating the same thinking, so Lumi stopped the reply. Another model may do better.';
          break;
        }
        if (j.done) {
          finish(j); complete = true;
        }
        paint();
      }
    }
    if (!complete && !looped) throw new TypeError('The connection closed before the reply was done.');
  } catch (e) {
    try {
      if (e.name === 'AbortError') throw e;
      const late = asked && e instanceof TypeError ? await pickUpReply(msg.rid, chatAbort.signal, r => { msg.content = r.content; msg.thinking = r.thinking; paint(); }) : null;
      if (!late) throw e;
      if (late.state === 'error') throw new Error(late.error);
      if (late.state === 'done') finish(late.end); else msg.stats = 'stopped';
    } catch (e2) {
      if (e2.name === 'AbortError') { msg.stats = 'stopped'; stopReply(msg.rid); }
      else msg.error = e2.message;
    }
  } finally {
    delete msg.live;
    chatAbort = null; streamingConvId = null; finished = true;
    announce(msg.error ? 'The reply failed' : msg.stats === 'stopped' ? 'Reply stopped' : 'Reply finished');
    $('#sendBtn').hidden = false; $('#stopBtn').hidden = true;
    c.updated = Date.now(); saveConvs();
    const node = liveNode();
    if (node) node.replaceWith(msgEl(msg, c.messages.indexOf(msg), c));
    renderConvList(); updateCtxMeter();
    if (currentId === c.id && !onTouch()) promptEl.focus();
    if (!msg.error && msg.content) autoTitle(c);
  }
}

/** After the first reply, let the model name the chat (unless you renamed it yourself). */
async function autoTitle(c) {
  if (c.titleSet || c.autoTitled) return;
  const firstUser = c.messages.find(m => m.role === 'user');
  const firstReply = c.messages.find(m => m.role === 'assistant' && m.content);
  if (!firstUser || !firstReply) return;
  c.autoTitled = true;
  try {
    let t = await ollamaOnce(firstReply.model || $('#chatModel').value, [
      { role: 'system', content: 'Write a short, specific title (2 to 6 words) for this conversation, in the language it is written in. Output only the title: no quotes, no trailing punctuation, no prefix like "Title:".' },
      { role: 'user', content: `USER: ${firstUser.content.slice(0, 1500)}${msgImgIds(firstUser).length ? ' [with images]' : ''}\n\nASSISTANT: ${splitThink(firstReply.content).rest.slice(0, 1000)}` },
    ], { temperature: 0.3, maxTokens: 30, heldOk: false });
    t = splitThink(t).rest.replace(/^(title|chat title)\s*:\s*/i, '').replace(/^["'`*#\s]+|["'`*.\s]+$/g, '').split('\n')[0].slice(0, 60);
    if (t && !c.titleSet) { c.title = t; saveConvs(); renderConvList(); }
  } catch { /* keep the first-message title */ }
}

$('#taskNoteBtn').onclick = async () => {
  const c = currentConv(); if (!c) return toast('Start a chat first. The task note belongs to one chat.');
  const v = await editTaskNote(c.taskNote, 'chat');
  if (v === null) return;
  if (v) c.taskNote = v; else delete c.taskNote;
  delete c.ctxTokens; saveConvs(); updateCtxMeter();
  toast(v ? 'Task note saved. It goes with every message in this chat.' : 'Task note removed.', { kind: 'ok' });
};
$('#exportChat').onclick = () => {
  const c = currentConv(); if (!c) return;
  const md = `# ${c.title}\n\n` + c.messages.map(m => {
    if (m.role === 'image') return `**ComfyUI:** ${m.content}\n\n` + (m.urls || []).map(u => `![image](${location.origin}${u})`).join('\n');
    return `**${m.role === 'user' ? (youName() || 'You') : (m.model || 'Assistant')}:**\n\n${m.role === 'assistant' ? splitThink(m.content).rest : m.content}`;
  }).join('\n\n---\n\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
  a.download = c.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 60) + '.md';
  a.click();
};

// ---- /img inside chat
async function chatImage(c, prompt) {
  const m = { role: 'image', content: prompt, status: 'pending', urls: [], rid: uid() };
  c.messages.push(m); c.updated = Date.now(); saveConvs();
  renderConvList(); renderMessages();
  const el = () => msgNode(c.messages.indexOf(m));
  try {
    // /img always creates a new image, whatever mode the Images tab was left in.
    const res = await generateImages({ ...readImageForm(), mode: 'create', prompt, watch: { view: 'chat', chat: { id: c.id, rid: m.rid } }, onJob: id => { m.job = id; saveConvs(); } }, txt => {
      m.progress = txt; if (currentId === c.id && el()) fillMsg(el(), m);
    });
    Object.assign(m, { status: 'done', urls: res.images.map(x => x.url), seed: res.seed, secs: res.secs });
    addToGallery(res);
  } catch (e) {
    Object.assign(m, { status: 'error', error: e.message });
  }
  saveConvs();
  if (currentId === c.id) renderMessages();
}

// ==== Images
const BUILTIN = '__builtin__';   // checkpoint workflow (SDXL / Illustrious)
const QWEN = '__qwen21__';       // Qwen Image 2.1 (unet + Qwen3-VL text encoder + VAE)
const PONY = '__pony__', NOOB = '__noobai__';   // SDXL-type checkpoints with their own prompt tags
const SD15 = '__sd15__';   // SD 1.5 checkpoints: smaller pictures
// Image-model-file recipes (ComfyUI's diffusion_models folder), each with its own text encoders and VAE
const FLUX_DEV = '__flux1dev__', FLUX_SCHNELL = '__flux1schnell__', KONTEXT = '__kontext__', CHROMA = '__chroma__';
const ZIMAGE = '__zimage__', ZTURBO = '__zimageturbo__';
const SD35 = '__sd35__', LUMINA = '__lumina2__';   // checkpoints with their own graph pieces
// Model types, shared by the Images and LoRA tabs. arch: models whose LoRAs can load into each other.
const MODEL_TYPES = {
  sdxl: { label: 'Illustrious / SDXL', short: 'SDXL', arch: 'sdxl' },
  pony: { label: 'Pony Diffusion', short: 'Pony', arch: 'sdxl' },
  noobai: { label: 'NoobAI', short: 'NoobAI', arch: 'sdxl' },
  sd15: { label: 'SD 1.5', short: 'SD 1.5', arch: 'sd15' },
  flux1: { label: 'FLUX.1', short: 'FLUX.1', arch: 'flux' },
  kontext: { label: 'FLUX.1 Kontext', short: 'Kontext', arch: 'flux' },
  chroma: { label: 'Chroma', short: 'Chroma', arch: 'flux' },   // built on FLUX.1: its LoRAs load into each other
  sd35: { label: 'SD 3.5 Medium', short: 'SD 3.5', arch: 'sd3' },
  zimage: { label: 'Z-Image', short: 'Z-Image', arch: 'zimage' },
  lumina2: { label: 'Lumina 2', short: 'Lumina 2', arch: 'lumina2' },
  qwen21: { label: 'Qwen Image 2.1', short: 'Qwen', arch: 'qwen' },
};
const ARCH_LABEL = { sdxl: 'SDXL-type models', sd15: 'SD 1.5', sd3: 'SD 3', flux: 'FLUX.1', zimage: 'Z-Image', lumina2: 'Lumina 2', qwen: 'Qwen Image' };
function fluxFiles() {   // FLUX.1 reads prompts with two text encoders, CLIP-L and T5-XXL
  return { clip1: { label: 'Text reader 1', hint: 'CLIP-L', guess: /clip_l/i }, clip2: { label: 'Text reader 2', hint: 'T5-XXL', guess: /t5xxl/i },
    vae: { guess: /(^|[\\/])ae\.safetensors$|flux.*vae/i } };
}
function zimageFiles() {   // Z-Image reads prompts with Qwen3 4B
  return { clip1: { label: 'Text reader', hint: 'Qwen3 4B', guess: /qwen_?3_?4b/i }, vae: { guess: /(^|[\\/])ae\.safetensors$|flux.*vae/i } };
}
// Lumina 2 checkpoints expect an instruction before the prompt; Neta Lumina was trained with its own.
function luminaLead(ckpt) {
  return { pos: /neta/i.test(ckpt || '') ? 'You are an assistant designed to generate high quality anime images based on textual prompts. <Prompt Start> '
      : 'You are an assistant designed to generate superior images with the superior degree of image-text alignment based on textual prompts or user prompts. <Prompt Start> ',
    neg: 'You are an assistant designed to generate low-quality images based on textual prompts <Prompt Start> ' };
}
// The built-in recipes, in menu order. kind: 'ckpt' uses the Art model list, 'qwen' the Qwen file lists,
// 'unet' the Image model lists (files: which helper files it needs, with the names Lumi looks for first).
// pos / neg: the model's own quality tags, added at the start of the prompts unless 'has' finds them there.
const RECIPES = {
  [QWEN]: { label: 'Qwen Image 2.1', family: 'qwen21', kind: 'qwen', tag: 'qwen', edit: true, refs: true, d: { steps: 25, cfg: 1, sampler: 'euler', scheduler: 'simple' } },
  [BUILTIN]: { label: 'Checkpoint: SDXL / Illustrious', family: 'sdxl', kind: 'ckpt', tag: 'sdxl', d: { steps: 30, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras' } },
  [PONY]: { label: 'Checkpoint: Pony Diffusion', family: 'pony', kind: 'ckpt', tag: 'pony', guess: /pony/i, anime: true,
    d: { steps: 25, cfg: 7, sampler: 'euler_ancestral', scheduler: 'normal' },
    pos: 'score_9, score_8_up, score_7_up, rating_safe', neg: 'score_6, score_5, score_4', has: /\bscore_9\b/i, hasNeg: /\bscore_[456]\b/i,
    note: 'Adds Pony\u2019s quality tags (score_9, score_8_up, score_7_up) and rating_safe to the start of your prompt.' },
  [NOOB]: { label: 'Checkpoint: NoobAI', family: 'noobai', kind: 'ckpt', tag: 'noobai', guess: /noob/i, anime: true, pred: true,
    d: { steps: 28, cfg: 5, sampler: 'euler', scheduler: 'normal' },
    pos: 'masterpiece, best quality, newest, absurdres, highres', neg: 'worst quality, low quality, old, early', has: /\bmasterpiece\b/i, hasNeg: /\bworst quality\b/i,
    note: 'Adds NoobAI\u2019s quality tags (masterpiece, best quality, newest) to the start of your prompt. Standard and v-prediction files both work: see Fine-tune.' },
  [SD15]: { label: 'Checkpoint: SD 1.5', family: 'sd15', kind: 'ckpt', tag: 'sd15', guess: /sd[-_ ]?v?1[-_.]?5|sd15/i, small: true,
    d: { steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras' },
    note: 'SD 1.5 models draw best at 512 to 768 pixels, so Lumi selects a small size. SDXL LoRAs don\u2019t work with them.' },
  [SD35]: { label: 'Checkpoint: SD 3.5 Medium', family: 'sd35', kind: 'ckpt', tag: 'sd35', guess: /sd[-_ ]?3[._]?5|sd35/i, best: /medium/i, latent: 'sd3', te3: true,
    d: { steps: 28, cfg: 4.5, sampler: 'euler', scheduler: 'sgm_uniform' },
    note: 'SD 3.5 Medium reads plain sentences. A file without its own text readers uses clip_g, clip_l and t5xxl from ComfyUI\u2019s text_encoders folder.' },
  [LUMINA]: { label: 'Checkpoint: Lumina 2 / Neta Lumina', family: 'lumina2', kind: 'ckpt', tag: 'lumina2', guess: /lumina|neta/i, latent: 'sd3', shift: 4,
    d: { steps: 30, cfg: 4, sampler: 'res_multistep', scheduler: 'simple' }, lead: luminaLead,
    note: 'Lumina 2 needs a short instruction before the prompt. Lumi adds it for you: the Neta one for Neta files, the standard one for others.' },
  [FLUX_DEV]: { label: 'FLUX.1 dev', family: 'flux1', kind: 'unet', tag: 'flux', guess: /flux.?1.?dev(?!.*kontext)/i, guidance: 3.5, noNeg: true,
    d: { steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple' }, files: fluxFiles(),
    note: 'FLUX.1 ignores the negative prompt unless Prompt strength is above 1. Describe what you want in plain sentences.' },
  [FLUX_SCHNELL]: { label: 'FLUX.1 schnell', family: 'flux1', kind: 'unet', tag: 'flux', guess: /schnell/i, noNeg: true,
    d: { steps: 4, cfg: 1, sampler: 'euler', scheduler: 'simple' }, files: fluxFiles(),
    note: 'FLUX.1 schnell makes a picture in about 4 steps and ignores the negative prompt unless Prompt strength is above 1. FLUX.1 dev LoRAs work with it.' },
  [KONTEXT]: { label: 'FLUX.1 Kontext', family: 'kontext', kind: 'unet', tag: 'kontext', guess: /kontext/i, guidance: 2.5, noNeg: true, edit: true, refs: true,
    d: { steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple' }, files: fluxFiles(),
    note: 'Kontext changes a picture you give it. Say what to change, e.g. \u201cmake it night\u201d. It ignores the negative prompt unless Prompt strength is above 1.' },
  [CHROMA]: { label: 'Chroma', family: 'chroma', kind: 'unet', tag: 'chroma', guess: /chroma/i,
    d: { steps: 26, cfg: 4, sampler: 'euler', scheduler: 'beta' },
    files: { clip1: { label: 'Text reader', hint: 'T5-XXL', guess: /t5xxl/i }, vae: { guess: /(^|[\\/])ae\.safetensors$|flux.*vae/i } },
    note: 'Chroma is built on FLUX.1 schnell and reads the negative prompt. Describe the picture in plain sentences.' },
  [ZIMAGE]: { label: 'Z-Image', family: 'zimage', kind: 'unet', tag: 'zimage', guess: /z.?image(?!.*turbo)/i, shift: 3, clipType: 'lumina2',
    d: { steps: 30, cfg: 4, sampler: 'res_multistep', scheduler: 'simple' }, files: zimageFiles(),
    note: 'Z-Image reads plain sentences and the negative prompt. It takes 30 to 50 steps.' },
  [ZTURBO]: { label: 'Z-Image Turbo', family: 'zimage', kind: 'unet', tag: 'zimage', guess: /z.?image.*turbo/i, shift: 3, clipType: 'lumina2', noNeg: true,
    d: { steps: 8, cfg: 1, sampler: 'res_multistep', scheduler: 'simple' }, files: zimageFiles(),
    note: 'Z-Image Turbo makes a picture in about 8 steps and ignores the negative prompt unless Prompt strength is above 1. Z-Image LoRAs load into it.' },
};
// SD 1.5 draws at about half the size of the others: switching between them moves the size along when it no longer fits.
function fitSizeToRecipe(wf) {
  const r = RECIPES[wf]; if (!r) return;
  const [w, h] = $('#sizePreset').value === 'custom' ? [+$('#width').value, +$('#height').value] : $('#sizePreset').value.split('x').map(Number);
  const area = (w || 1024) * (h || 1024);
  if (r.small && area > 768 * 768) $('#sizePreset').value = '512x512';
  else if (!r.small && area < 640 * 640) $('#sizePreset').value = '1024x1024';
  else return;
  $$('.custom-size').forEach(e => e.hidden = true);
}
const WF_DEFAULTS = Object.fromEntries(Object.entries(RECIPES).map(([id, r]) => [id, r.d]));
const isBuiltinWf = id => id in RECIPES;
const isCkptWf = id => RECIPES[id]?.kind === 'ckpt';
const isUnetWf = id => RECIPES[id]?.kind === 'unet';
const recipeForFamily = fam => Object.keys(RECIPES).find(id => RECIPES[id].family === fam);
const withTags = (text, tags, has) => !tags || has.test(text) ? text : text.trim() ? `${tags}, ${text}` : tags;
function renderWfSelect() {
  const want = LS.get('imgSettings', {}).wf || QWEN;
  $('#wfSelect').innerHTML =
    Object.entries(RECIPES).map(([id, r]) => `<option value="${id}">${esc(r.label)}</option>`).join('') +
    workflows.map(w => `<option value="${w.id}">Custom: ${esc(w.name)}</option>`).join('') +
    `<option value="${IMPORT_WF}">Import a ComfyUI workflow…</option>`;
  $('#wfSelect').value = isBuiltinWf(want) || workflows.some(w => w.id === want) ? want : QWEN;
  onWfChange();
}
// Editing, and the Qwen Image 2.1 recipe, only work with a Qwen Image 2.1 image model: Lumi's recipe uses its own nodes.
// Says why in a note above the button and holds the button, instead of letting ComfyUI fail halfway.
function imgModelBlock() {
  const f = $('#qUnet').value;
  if (isUnetWf($('#wfSelect').value)) return unetModelBlock();
  if ($('#wfSelect').value !== QWEN || !f || /qwen[\s_-]*image[\s_-]*2[._]?1/i.test(f)) return '';
  const name = f.split(/[\\/]/).pop().replace(/\.(safetensors|gguf|ckpt|pt|pth|bin)$/i, '');
  return imgMode === 'edit'
    ? `${name} can't edit pictures. Editing needs a Qwen Image 2.1 image model. Choose one under Model, Image model.`
    : `${name} doesn't work with the Qwen Image 2.1 workflow. Choose a Qwen Image 2.1 file under Model, Image model, or choose another workflow.`;
}
// The same for FLUX.1, Kontext, Chroma and Z-Image: only when the file's name clearly belongs to another recipe.
function unetModelBlock() {
  const wf = $('#wfSelect').value, f = $('#uUnet').value, r = RECIPES[wf];
  if (!f || r.guess.test(f)) return '';
  const other = /qwen[\s_-]*image/i.test(f) ? 'Qwen Image' : Object.values(RECIPES).find(o => o.kind === 'unet' && o !== r && o.guess.test(f))?.label;
  return other ? `This looks like a ${other} file, which doesn't work with the ${r.label} workflow. Choose a ${r.label} file under Model, Image model, or choose another workflow.` : '';
}
function updateImgModelCheck() {
  try {   // can run once before the Images state further down is set up: then it just waits for the next call
    const why = imgModelBlock(), note = $('#imgModelNote');
    if (note) { note.hidden = !why; note.innerHTML = why ? `<span class="t-wait" data-asset="A031" aria-hidden="true"></span><span>${esc(why)}</span>` : ''; }
    if (!generating) $('#genBtn').disabled = svcDown('comfy') || !!why;
  } catch {}
}
function updateQwenFilesSummary() {
  const short = v => (v || '').replace(/\.(safetensors|ckpt|pt|bin)$/i, '');
  const el = $('#qwenFilesSummary');
  if (el) el.textContent = $('#qClip').value || $('#qVae').value ? `${short($('#qClip').value) || 'none'} · ${short($('#qVae').value) || 'none'}` : 'waiting for ComfyUI';
  const ue = $('#unetFilesSummary'), uf = RECIPES[$('#wfSelect').value]?.files;
  if (ue && uf) ue.textContent = $('#uClip1').value || $('#uVae').value
    ? [$('#uClip1').value, uf.clip2 ? $('#uClip2').value : null, $('#uVae').value].filter(x => x !== null).map(x => short(x) || 'none').join(' · ') : 'waiting for ComfyUI';
  if (typeof updateModelSummary === 'function' && $('#modelSummary')) updateModelSummary();
  updateImgModelCheck();
}
$('#qUnet').addEventListener('change', updateImgModelCheck);
// ComfyUI is offline: say so inside the empty pickers instead of showing blank boxes.
function comfyOfflinePickers() {
  for (const id of ['ckpt', 'qUnet', 'qClip', 'qVae', 'uUnet', 'uClip1', 'uClip2', 'uVae', 'sampler', 'scheduler']) {
    const sel = $('#' + id);
    if (sel && !sel.options.length) sel.innerHTML = '<option value="">(start ComfyUI to see these)</option>';
  }
  updateQwenFilesSummary();
}
function onWfChange() {
  const wf = $('#wfSelect').value, r = RECIPES[wf];
  $('#wfSelect').dataset.prev = wf;
  $('#builtinOpts').hidden = !isCkptWf(wf);
  $('#qwenOpts').hidden = wf !== QWEN;
  $('#unetOpts').hidden = !isUnetWf(wf);
  if (r?.files) {
    const lab = f => `${esc(f.label)} <span class="muted">(text encoder, usually ${esc(f.hint)})</span>`;
    $('#uClip1Label').innerHTML = lab(r.files.clip1);
    $('#uClip2Box').hidden = !r.files.clip2;
    if (r.files.clip2) $('#uClip2Label').innerHTML = lab(r.files.clip2);
  }
  // Edit mode lists only the recipes that can edit a picture
  for (const o of $('#wfSelect').options) o.disabled = imgMode === 'edit' && !RECIPES[o.value]?.edit;
  updatePromptHelp();
  $('#recipeNote').hidden = !r?.note; $('#recipeNote').textContent = r?.note || '';
  $('#predBox').hidden = $('#predHint').hidden = !r?.pred;
  if (r?.pred) updatePredHint();
  $('#samplerOpts').hidden = !isBuiltinWf(wf);
  $('#deleteWf').hidden = isBuiltinWf(wf);
  $('#overrideSize').closest('.checkline').hidden = isBuiltinWf(wf);
  updateNegHint();
  if (typeof renderLoraRows === 'function' && $('#loraRows')) renderLoraRows();
  updateFineSummary();
  updateQwenFilesSummary();
  // The big square sizes only suit Qwen Image; SDXL checkpoints fall apart above ~1 MP.
  const qs = $('#sizeQwen'); if (qs) qs.disabled = isCkptWf(wf);
  if (refsReady) { renderEditRefs(); renderGallery(); }   // only some recipes read reference images
}
// Every recipe keeps its own files, so Pony and NoobAI, or FLUX.1 dev and Chroma, don't share one.
// leaving: only a file that fits is kept, so one that was merely first in the list isn't.
function rememberRecipe(wf, leaving = false) {
  const r = RECIPES[wf], fits = f => !leaving || (r.guess ? r.guess.test(f) : !otherArch(f, wf));
  if (isCkptWf(wf) && $('#ckpt').value && fits($('#ckpt').value)) LS.set('recipeCkpt', { ...LS.get('recipeCkpt', {}), [wf]: $('#ckpt').value });
  if (isUnetWf(wf) && $('#uUnet').value && fits($('#uUnet').value)) LS.set('recipeFiles', { ...LS.get('recipeFiles', {}),
    [wf]: { unet: $('#uUnet').value, clip1: $('#uClip1').value, clip2: $('#uClip2').value, vae: $('#uVae').value } });
}
// A checkpoint whose name says it needs another recipe (an SD 1.5 or SD 3.5 file under SDXL).
const otherArch = (c, wf) => Object.entries(RECIPES).some(([id, o]) => o.kind === 'ckpt' && id !== wf
  && MODEL_TYPES[o.family].arch !== MODEL_TYPES[RECIPES[wf].family].arch && o.guess?.test(c));
/** The checkpoint for the SDXL recipe, whatever recipe the Images tab is on (Roleplay's pictures use it). */
function sdxlCkpt() {
  const cur = $('#ckpt').value, wf = $('#wfSelect').value, list = comfy.ckpts || [], mem = LS.get('recipeCkpt', {})[BUILTIN];
  if (cur && !otherArch(cur, BUILTIN) && (!isCkptWf(wf) || MODEL_TYPES[RECIPES[wf].family].arch === 'sdxl')) return cur;
  return list.includes(mem) ? mem : list.find(c => !otherArch(c, BUILTIN)) || '';
}
function restoreRecipeCkpt() {
  const wf = $('#wfSelect').value, r = RECIPES[wf];
  if (r?.kind !== 'ckpt') return;
  const has = v => v && [...$('#ckpt').options].some(o => o.value === v);
  const mem = LS.get('recipeCkpt', {})[wf];
  const fits = c => r.guess ? r.guess.test(c) : !otherArch(c, wf);
  const want = has(mem) ? mem : !fits($('#ckpt').value) ? comfy.ckpts.find(c => fits(c) && r.best?.test(c)) || comfy.ckpts.find(fits) : null;
  if (want && want !== $('#ckpt').value) { $('#ckpt').value = want; saveImgForm(); }
  if (r.pred) updatePredHint();
}
// The image-model recipes remember their own files too: FLUX.1 dev, schnell, Kontext and Chroma each use a
// different image model. A first visit picks the file whose name fits, and the usual helper files.
function restoreRecipeFiles() {
  const wf = $('#wfSelect').value, r = RECIPES[wf];
  if (r?.kind !== 'unet') return;
  const mem = LS.get('recipeFiles', {})[wf] || {};
  const set = (id, list, saved, re) => {
    const sel = $('#' + id); list = list || [];
    const v = saved && list.includes(saved) ? saved : re && !re.test(sel.value) ? list.find(x => re.test(x)) : null;
    if (v && v !== sel.value) sel.value = v;
  };
  set('uUnet', comfy.unets, mem.unet, r.guess);
  set('uClip1', comfy.clips, mem.clip1, r.files.clip1.guess);
  if (r.files.clip2) set('uClip2', comfy.clips, mem.clip2, r.files.clip2.guess);
  set('uVae', comfy.vaes, mem.vae, r.files.vae.guess);
  saveImgForm();
}
// The files a recipe would use, without touching the Images tab (the LoRA tab's comparison grid uses this).
function recipeFilesFor(wf) {
  const r = RECIPES[wf], mem = LS.get('recipeFiles', {})[wf] || {};
  const pick = (list = [], saved, re) => list.includes(saved) ? saved : list.find(x => re?.test(x)) || list[0] || '';
  return { unet: pick(comfy.unets, mem.unet, r.guess), clip1: pick(comfy.clips, mem.clip1, r.files.clip1.guess),
    clip2: r.files.clip2 ? pick(comfy.clips, mem.clip2, r.files.clip2.guess) : '', vae: pick(comfy.vaes, mem.vae, r.files.vae.guess) };
}
$('#unetOpts').addEventListener('change', () => {
  rememberRecipe($('#wfSelect').value); updateQwenFilesSummary();
});
$('#ckpt').addEventListener('change', () => {
  const wf = $('#wfSelect').value;
  rememberRecipe(wf);
  if (RECIPES[wf]?.pred) updatePredHint();
});
// Standard or v-prediction: Auto reads it from the checkpoint file (the server looks for the v_pred key).
var ckptPred = {};   // checkpoint -> what the server read from it. var: onWfChange can run before this line has
async function ckptInfo(ckpt) {
  if (!ckpt) return null;
  if (!(ckpt in ckptPred)) {
    try { ckptPred[ckpt] = await api('/api/train/model_info?folder=checkpoints&name=' + encodeURIComponent(ckpt)); }
    catch { return null; }   // not remembered, so the next look tries again
  }
  return ckptPred[ckpt];
}
async function ckptPrediction(ckpt) { return (await ckptInfo(ckpt))?.prediction ?? null; }
async function updatePredHint() {
  const ckpt = $('#ckpt').value, el = $('#predHint');
  if ($('#predMode').value !== 'auto') { el.textContent = 'Set by hand. Auto reads it from the art model file.'; return; }
  el.textContent = 'Auto: reading the art model file…';
  const found = await ckptPrediction(ckpt);
  if (ckpt !== $('#ckpt').value || $('#predMode').value !== 'auto') return;
  el.textContent = found === 'v' ? 'Auto: this art model uses v-prediction.' : found === 'eps' ? 'Auto: this art model uses standard prediction.'
    : 'Auto: Lumi couldn\u2019t read the file, so ComfyUI decides.';
}
$('#predMode').addEventListener('change', updatePredHint);
// The Model fold says what's picked even when it's closed, so the panel can stay short.
function updateModelSummary() {
  const wf = $('#wfSelect').value, label = $('#wfSelect').selectedOptions[0]?.textContent || '';
  const name = isCkptWf(wf) ? ($('#ckpt').value ? label.replace(/^Checkpoint:\s*/, '') : '')
    : wf === QWEN ? ($('#qUnet').value ? label.replace(/\s*\(.*\)$/, '') : '')
    : isUnetWf(wf) ? ($('#uUnet').value ? label : '')
    : label.replace(/^Custom:\s*/, '');
  const loras = $$('#loraRows .lora-row').length;
  $('#modelSummary').textContent = (name || 'waiting for ComfyUI') + (loras ? ` + ${loras} LoRA${loras > 1 ? 's' : ''}` : '');
}
$('#modelFold').open = LS.get('modelFoldOpen', true);
$('#modelFold').addEventListener('toggle', () => LS.set('modelFoldOpen', $('#modelFold').open));
$('#modelFold').addEventListener('change', () => setTimeout(updateModelSummary));
new MutationObserver(updateModelSummary).observe($('#loraRows'), { childList: true });
function updateNegHint() {
  const r = RECIPES[$('#wfSelect').value];
  const ignored = !!r && +$('#cfg').value <= 1;
  $('#negHint').textContent = ignored && r.noNeg ? `(${r.label.replace(/ (dev|schnell)$/, '')} doesn\u2019t use it)`
    : ignored ? '(ignored while Prompt strength is 1; raise it under Fine-tune)' : '';
  $('#imgNeg').disabled = ignored;
}
$('#cfg').addEventListener('input', updateNegHint);
const IMPORT_WF = '__import__';
$('#wfSelect').addEventListener('focus', () => { $('#wfSelect').dataset.prev = $('#wfSelect').value; });
$('#wfSelect').onchange = e => {
  if ($('#wfSelect').value === IMPORT_WF) {   // an action, not a workflow: go back and open the file picker
    $('#wfSelect').value = $('#wfSelect').dataset.prev || QWEN;
    e?.stopImmediatePropagation?.();
    $('#wfFile').click();
    return;
  }
  rememberRecipe($('#wfSelect').dataset.prev, true);   // the files on show still belong to the recipe you're leaving
  if (imgMode === 'edit') LS.set('editWf', $('#wfSelect').value);
  restoreRecipeCkpt();
  restoreRecipeFiles();
  fitSizeToRecipe($('#wfSelect').value);
  const d = WF_DEFAULTS[$('#wfSelect').value];
  if (d) {   // switching model family -> load that family's recommended sampler settings
    $('#steps').value = d.steps; $('#cfg').value = d.cfg;
    if (comfy.samplers.includes(d.sampler)) $('#sampler').value = d.sampler;
    if (comfy.schedulers.includes(d.scheduler)) $('#scheduler').value = d.scheduler;
  }
  onWfChange(); saveImgForm();
};
$('#wfFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    if (Array.isArray(j.nodes) && j.links) throw new Error('This is a regular ComfyUI workflow file. In ComfyUI, use Workflow, then Export (API), and import that file instead.');
    const nodes = Object.values(j);
    if (!nodes.length || !nodes.every(n => n && typeof n === 'object' && n.class_type)) throw new Error('This file isn\'t a workflow saved with Export (API). In ComfyUI, use Workflow, then Export (API), and import that file.');
    if (!nodes.some(n => /SaveImage|PreviewImage/.test(n.class_type))) throw new Error('This workflow has no Save Image or Preview Image node, so it would never show a picture. Add one in ComfyUI and export it again.');
    const name = await askText('Name this workflow', f.name.replace(/\.json$/i, ''), { ok: 'Import' });
    if (!name) return;
    const w = { id: uid(), name, graph: j };
    workflows.push(w); LS.set('workflows', workflows);
    renderWfSelect(); $('#wfSelect').value = w.id; onWfChange(); saveImgForm();
  } catch (err) { toastError("Couldn't import that workflow", err); }
};
$('#deleteWf').onclick = () => {
  const id = $('#wfSelect').value, idx = workflows.findIndex(x => x.id === id), w = workflows[idx];
  if (!w) return;
  workflows = workflows.filter(x => x !== w); LS.set('workflows', workflows);
  $('#wfSelect').value = QWEN; renderWfSelect(); saveImgForm();
  toast(`Deleted the workflow "${w.name}".`, { action: { label: 'Undo', fn: () => {
    if (workflows.some(x => x.id === w.id)) return;
    workflows.splice(Math.min(idx, workflows.length), 0, w); LS.set('workflows', workflows);
    renderWfSelect(); $('#wfSelect').value = w.id; onWfChange(); saveImgForm();
  } } });
};
$('#sizePreset').onchange = () => { $$('.custom-size').forEach(e => e.hidden = $('#sizePreset').value !== 'custom'); saveImgForm(); };

// Selects filled from ComfyUI later; their saved values are applied in loadComfyInfo().
const COMFY_SELECTS = ['ckpt', 'sampler', 'scheduler', 'qUnet', 'qClip', 'qVae', 'uUnet', 'uClip1', 'uClip2', 'uVae'];
const IMG_FIELDS = ['imgPrompt', 'imgNeg', 'sizePreset', 'width', 'height', 'batch', 'steps', 'cfg', 'seed', 'editRes', 'predMode', ...COMFY_SELECTS];
function readImageForm() {
  let [w, h] = $('#sizePreset').value === 'custom' ? [+$('#width').value, +$('#height').value] : $('#sizePreset').value.split('x').map(Number);
  const cfg = parseFloat($('#cfg').value);
  return {
    wf: $('#wfSelect').value, prompt: $('#imgPrompt').value.trim(), negative: $('#imgNeg').value.trim(),
    width: w || 1024, height: h || 1024, batch: Math.max(1, Math.min(8, +$('#batch').value || 1)),
    steps: +$('#steps').value || 25, cfg: Number.isFinite(cfg) ? cfg : 1, seed: Number($('#seed').value),
    ckpt: $('#ckpt').value, sampler: $('#sampler').value, scheduler: $('#scheduler').value, pred: $('#predMode').value,
    unet: $('#qUnet').value, clip: $('#qClip').value, vae: $('#qVae').value,
    files: { unet: $('#uUnet').value, clip1: $('#uClip1').value, clip2: $('#uClip2').value, vae: $('#uVae').value },
    mode: imgMode, refs: refsOn() ? [...curRefs()] : [], editRes: +$('#editRes').value, loras: imgLoras.map(l => ({ ...l })),
    overrideSize: $('#overrideSize').checked, unload: $('#unloadBeforeImg').checked,
  };
}
function saveImgForm() {
  const prev = LS.get('imgSettings', {});
  const s = {}; IMG_FIELDS.forEach(id => s[id] = $('#' + id).value);
  s.wf = $('#wfSelect').value; s.overrideSize = $('#overrideSize').checked; s.unload = $('#unloadBeforeImg').checked;
  COMFY_SELECTS.forEach(id => { s[id] ||= prev[id]; });   // keep choices while ComfyUI is offline
  LS.set('imgSettings', s);
  updateFineSummary();
  updateQwenFilesSummary();
}
// The folded "Fine-tune" section says what it holds, so its values are visible without opening it.
function updateFineSummary() {
  const el = $('#fineSummary'); if (!el) return;
  const seed = Number($('#seed').value);
  const bits = $('#samplerOpts').hidden ? [] : [`${$('#steps').value} steps`, `CFG ${$('#cfg').value}`, $('#sampler').value].filter(Boolean);
  bits.push(seed < 0 ? 'random seed' : `seed ${seed}`);
  el.textContent = bits.join(' · ');
}
{
  const ft = $('#fineTune');
  ft.open = LS.get('imgFineOpen', false);
  ft.addEventListener('toggle', () => LS.set('imgFineOpen', ft.open));
  updateFineSummary();
}
function loadImgForm() {
  const s = LS.get('imgSettings', null);
  if (!s) {
    $('#imgNeg').value = 'blurry, low quality, watermark, text, deformed, extra fingers';
    const d = WF_DEFAULTS[QWEN]; $('#steps').value = d.steps; $('#cfg').value = d.cfg;   // Qwen is the default workflow
    return;
  }
  IMG_FIELDS.forEach(id => { if (s[id] != null && !COMFY_SELECTS.includes(id)) $('#' + id).value = s[id]; });
  $('#overrideSize').checked = s.overrideSize !== false; $('#unloadBeforeImg').checked = s.unload !== false;
  $$('.custom-size').forEach(e => e.hidden = $('#sizePreset').value !== 'custom');
}
$('#view-image').addEventListener('change', saveImgForm);
$('#view-image').addEventListener('input', e => { if (e.target.closest('#fineTune')) updateFineSummary(); });
$('#imgPrompt').addEventListener('input', () => { clearTimeout(saveImgForm.t); saveImgForm.t = setTimeout(saveImgForm, 400); });

// ---- Saved settings presets: [{id, name, s: {...}}]
let imgPresets = LS.get('imgPresets', []);
const PRESET_SKIP = ['imgPrompt', 'seed'];   // prompt is opt-in; seed is per-image
function renderPresets(selId = $('#presetSel').value) {
  $('#presetSel').innerHTML = '<option value="">Choose a preset</option>' +
    imgPresets.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  $('#presetSel').value = imgPresets.some(p => p.id === selId) ? selId : '';
  const has = !!$('#presetSel').value;
  $('#presetRen').hidden = $('#presetDel').hidden = !has;
  $('#presetBtn').textContent = has ? $('#presetSel').selectedOptions[0].textContent : 'Presets';   // the loaded preset, at a glance
}
function capturePreset(withPrompt) {
  const s = { wf: $('#wfSelect').value, mode: imgMode };
  IMG_FIELDS.forEach(id => { if (!PRESET_SKIP.includes(id)) s[id] = $('#' + id).value; });
  if (withPrompt) s.imgPrompt = $('#imgPrompt').value;
  s.overrideSize = $('#overrideSize').checked; s.unload = $('#unloadBeforeImg').checked;
  s.loras = imgLoras.map(l => ({ ...l }));
  return s;
}
function applyPreset(p) {
  const s = p.s, missing = [];
  if (s.mode && s.mode !== imgMode) setImgMode(s.mode);
  const wfOk = isBuiltinWf(s.wf) || workflows.some(w => w.id === s.wf);
  if (!wfOk) missing.push('workflow');
  else if ($('#wfSelect').value !== s.wf) { $('#wfSelect').value = s.wf; onWfChange(); }
  for (const id of IMG_FIELDS) {
    if (s[id] == null || PRESET_SKIP.includes(id) && id !== 'imgPrompt') continue;
    const el = $('#' + id);
    if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === s[id])) { if (s[id]) missing.push(s[id]); continue; }
    el.value = s[id];
  }
  $('#overrideSize').checked = s.overrideSize !== false; $('#unloadBeforeImg').checked = s.unload !== false;
  $$('.custom-size').forEach(e => e.hidden = $('#sizePreset').value !== 'custom');
  imgLoras = (s.loras || []).map(l => ({ ...l }));
  imgLoras.filter(l => allLoras.length && !allLoras.includes(l.name)).forEach(l => missing.push(l.name));
  LS.set('imgLoras', imgLoras);
  rememberRecipe($('#wfSelect').value);
  renderLoraRows(); updateNegHint(); saveImgForm();
  return missing;
}
$('#presetSel').onchange = () => {
  renderPresets();
  const p = imgPresets.find(x => x.id === $('#presetSel').value);
  if (!p) return;
  const missing = applyPreset(p);
  if (missing.length) toast(`Loaded "${p.name}", but skipped what isn't available right now:\n• ${[...new Set(missing)].join('\n• ')}`, { kind: 'warn', timeout: 12000 });
};
$('#presetSave').onclick = async () => {
  const cur = imgPresets.find(x => x.id === $('#presetSel').value);
  const name = await askText('Save these settings as a preset', cur?.name || '', { ok: 'Save',
    message: 'Use an existing name to update that preset.', validate: v => v.length > 60 ? 'Keep it under 60 characters.' : '' });
  if (!name) return;
  const s = capturePreset($('#presetPrompt').checked);
  let p = imgPresets.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (p) {
    if (!await askConfirm('It will be replaced with the settings you have now.', { title: `Update "${p.name}"?`, ok: 'Update' })) return;
    p.s = s; p.name = name;
  }
  else { p = { id: uid(), name, s }; imgPresets.push(p); }
  imgPresets.sort((a, b) => a.name.localeCompare(b.name));
  LS.set('imgPresets', imgPresets); renderPresets(p.id); flash($('#presetSave'), 'Saved');
};
$('#presetRen').onclick = async () => {
  const p = imgPresets.find(x => x.id === $('#presetSel').value); if (!p) return;
  const name = await askText('Rename preset', p.name, { ok: 'Rename', validate: v =>
    imgPresets.some(x => x !== p && x.name.toLowerCase() === v.toLowerCase()) ? 'A preset with that name already exists.'
      : v.length > 60 ? 'Keep it under 60 characters.' : '' });
  if (!name || name === p.name) return;
  p.name = name; imgPresets.sort((a, b) => a.name.localeCompare(b.name));
  LS.set('imgPresets', imgPresets); renderPresets(p.id);
};
$('#presetDel').onclick = () => {
  const p = imgPresets.find(x => x.id === $('#presetSel').value);
  if (!p) return;
  imgPresets = imgPresets.filter(x => x !== p);
  LS.set('imgPresets', imgPresets); renderPresets('');
  toast(`Deleted the preset "${p.name}".`, { action: { label: 'Undo', fn: () => {
    if (imgPresets.includes(p)) return;
    imgPresets.push(p); imgPresets.sort((a, b) => a.name.localeCompare(b.name));
    LS.set('imgPresets', imgPresets); renderPresets(p.id);
  } } });
};
renderPresets('');

// Checkpoint recipes (SDXL, Pony, NoobAI, SD 1.5, SD 3.5, Lumina 2). p.pred: 'v' or 'eps' to set the prediction type; anything else leaves
// it to ComfyUI, which reads the same v_pred key from the file.
function builtinGraph(p) {
  const r = RECIPES[p.wf] || RECIPES[BUILTIN];
  const g = {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: p.ckpt } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: p.width, height: p.height, batch_size: p.batch } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: withTags(p.prompt, r.pos, r.has), clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: withTags(p.negative, r.neg, r.hasNeg), clip: ['4', 1] } },
    '3': { class_type: 'KSampler', inputs: { seed: p.seed, steps: p.steps, cfg: p.cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },   // server saves it to your output folder
  };
  if (r.latent === 'sd3') g['5'].class_type = 'EmptySD3LatentImage';   // 16-channel models
  if (r.lead) {   // the model's own instruction goes first, then the prompt
    const L = r.lead(p.ckpt);
    g['6'].inputs.text = L.pos + g['6'].inputs.text; g['7'].inputs.text = L.neg + g['7'].inputs.text;
  }
  if (r.shift) {
    g['12'] = { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['4', 0], shift: r.shift } };
    g['3'].inputs.model = ['12', 0];
  }
  if (p.te3) {   // an SD 3.5 file without text encoders: clip_g, clip_l and t5xxl from the text_encoders folder
    g['13'] = { class_type: 'TripleCLIPLoader', inputs: { clip_name1: p.te3[0], clip_name2: p.te3[1], clip_name3: p.te3[2] } };
    g['6'].inputs.clip = g['7'].inputs.clip = ['13', 0];
  }
  if (r.pred && (p.pred === 'v' || p.pred === 'eps')) {
    const v = p.pred === 'v';
    g['10'] = { class_type: 'ModelSamplingDiscrete', inputs: { model: ['4', 0], sampling: v ? 'v_prediction' : 'eps', zsnr: v } };
    g['3'].inputs.model = ['10', 0];
    if (v) {   // keeps colours from burning out at normal prompt strengths
      g['11'] = { class_type: 'RescaleCFG', inputs: { model: ['10', 0], multiplier: 0.7 } };
      g['3'].inputs.model = ['11', 0];
    }
  }
  return g;
}

// Mirrors ComfyUI's official "Text to Image (Qwen Image 2.1)" template (minus its optional prompt-enhancer branch).
function qwenGraph(p) {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: p.unet, weight_dtype: 'default' } },
    '2': { class_type: 'QwenImage21Cache', inputs: { model: ['1', 0], device: 'auto', dtype: 'default' } },
    '3': { class_type: 'CLIPLoader', inputs: { clip_name: p.clip, type: 'qwen_image', device: 'default' } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: p.vae } },
    '5': { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['3', 0], prompt: p.prompt, negative_prompt: p.negative, resolution: 1024 } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: p.width, height: p.height, batch_size: p.batch } },
    '7': { class_type: 'KSampler', inputs: { model: ['2', 0], positive: ['5', 0], negative: ['5', 1], latent_image: ['6', 0], seed: p.seed, steps: p.steps, cfg: p.cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['4', 0] } },
    '9': { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
  };
}

// Mirrors ComfyUI's official "Image Edit (Qwen Image 2.1)" template: the text encoder sees the reference
// images, and its 3rd output is a latent sized to image 1, which the sampler fills in.
function qwenEditGraph(p) {
  const g = qwenGraph({ ...p, batch: 1 });
  delete g['6'];   // no empty latent: the canvas comes from image 1
  g['5'].inputs.resolution = p.editRes;
  addQwenRefs(g, p.refs);
  g['7'].inputs.latent_image = ['5', 2];
  return g;
}
// The text encoder reads the reference images as <image1>, <image2>…
function addQwenRefs(g, refs) {
  g['5'].inputs.vae = ['4', 0];
  refs.forEach((r, i) => {
    const id = String(20 + i);
    g[id] = { class_type: 'LoadImage', inputs: { image: r.name } };
    g['5'].inputs[`images.image_${i + 1}`] = [id, 0];
  });
}

// The prompt box says what to write for the mode and recipe.
function updatePromptHelp() {
  if (!refsReady) return;
  const edit = imgMode === 'edit';
  $('#imgPrompt').placeholder = edit && !namesRefs() ? 'Describe the change, e.g. "make it a snowy winter night" or "turn the jacket red"'
    : edit ? 'Describe the change, e.g. "make it a snowy winter night" or "put the jacket from <image2> on the person"'
    : 'Describe the picture: what is in it, the light, the style';
}
// FLUX.1 dev / schnell, Chroma and Z-Image, after ComfyUI's own templates: an image model file, its text
// encoders and the VAE. At prompt strength 1, FLUX.1 and Z-Image Turbo ignore the negative prompt, so it is
// zeroed out. Above 1 it counts, so it gets a real text box (and with it the safety negative).
function unetGraph(p) {
  const r = RECIPES[p.wf], f = p.files || {}, zeroNeg = r.noNeg && !(+p.cfg > 1);
  const g = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: f.unet, weight_dtype: 'default' } },
    '2': r.files.clip2 ? { class_type: 'DualCLIPLoader', inputs: { clip_name1: f.clip1, clip_name2: f.clip2, type: 'flux', device: 'default' } }
      : { class_type: 'CLIPLoader', inputs: { clip_name: f.clip1, type: r.clipType || r.family, device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: f.vae } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: p.prompt, clip: ['2', 0] } },
    '5': zeroNeg ? { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } }
      : { class_type: 'CLIPTextEncode', inputs: { text: p.negative, clip: ['2', 0] } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: p.width, height: p.height, batch_size: p.batch } },
    '7': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0], seed: p.seed, steps: p.steps, cfg: p.cfg, sampler_name: p.sampler, scheduler: p.scheduler, denoise: 1 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
  };
  if (r.guidance) {
    g['10'] = { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: r.guidance } };
    g['7'].inputs.positive = ['10', 0];
  }
  if (r.shift) {   // Z-Image, after ComfyUI's own template
    g['11'] = { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: r.shift } };
    g['7'].inputs.model = ['11', 0];
  }
  return g;
}
// FLUX.1 Kontext, after ComfyUI's own Kontext template: each picture is scaled to a size Kontext likes and
// joined to the prompt as a reference. Editing starts from the first picture; Create starts from a blank canvas.
function kontextGraph(p) {
  const g = unetGraph({ ...p, batch: p.mode === 'edit' ? 1 : p.batch });
  let cond = ['4', 0];
  (p.refs || []).forEach((ref, i) => {
    const b = 20 + i * 4;
    g[b] = { class_type: 'LoadImage', inputs: { image: ref.name } };
    g[b + 1] = { class_type: 'FluxKontextImageScale', inputs: { image: [String(b), 0] } };
    g[b + 2] = { class_type: 'VAEEncode', inputs: { pixels: [String(b + 1), 0], vae: ['3', 0] } };
    g[b + 3] = { class_type: 'ReferenceLatent', inputs: { conditioning: cond, latent: [String(b + 2), 0] } };
    cond = [String(b + 3), 0];
  });
  g['10'].inputs.conditioning = cond;
  if (p.mode === 'edit') { delete g['6']; g['7'].inputs.latent_image = ['22', 0]; }   // the first picture's own latent
  return g;
}

// ---- edit mode state
var refsReady = false;   // var, not let: onWfChange can run before this part of the file has
let imgMode = LS.get('imgMode', 'create');
// Edit and Create keep separate lists. [{ url, name }]: name is what LoadImage expects, e.g. "x.png [output]"
const refsBy = { edit: LS.get('editRefs', []), create: LS.get('createRefs', []) };
const MAX_REFS = 4;
const curRefs = () => refsBy[imgMode === 'edit' ? 'edit' : 'create'];
// Create can take reference images too, but only the recipes marked refs (Qwen Image, Kontext) read them.
const refsOn = () => imgMode === 'edit' || !!RECIPES[$('#wfSelect').value]?.refs;
// Qwen Image reads <image1>, <image2>… in the prompt; Kontext just looks at the pictures.
const namesRefs = () => $('#wfSelect').value !== KONTEXT;
refsReady = true;

function refFromUrl(url) {
  const q = new URLSearchParams(url.split('?')[1] || '');
  const sub = q.get('subfolder'), file = q.get('filename'), type = q.get('type') || 'output';
  return { url, name: `${sub ? sub + '/' : ''}${file} [${type}]` };
}
async function uploadRef(file) {
  const fd = new FormData();
  fd.append('image', file, file.name || 'pasted.png');
  fd.append('type', 'input');
  const r = await fetch('/comfy/upload/image', { method: 'POST', body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.name) throw new Error(errText(j) || `Couldn't send the picture to ComfyUI (HTTP ${r.status}). Is ComfyUI running?`);
  const sub = j.subfolder || '';
  return {
    url: `/comfy/view?filename=${encodeURIComponent(j.name)}&subfolder=${encodeURIComponent(sub)}&type=${j.type || 'input'}`,
    name: `${sub ? sub + '/' : ''}${j.name} [${j.type || 'input'}]`,
  };
}
async function addRefFiles(files) {
  const imgs = [...files].filter(f => f.type.startsWith('image/'));
  for (const f of imgs) {
    if (curRefs().length >= MAX_REFS) { toast(`You can use up to ${MAX_REFS} images. Remove one to add another.`, { kind: 'warn' }); break; }
    try { curRefs().push(await uploadRef(f)); renderEditRefs(); }
    catch (e) { toastError(`Couldn't add ${f.name} to ComfyUI`, e); break; }
  }
}
function renderEditRefs() {
  LS.set('editRefs', refsBy.edit); LS.set('createRefs', refsBy.create);
  const edit = imgMode === 'edit', refs = curRefs();
  $('#editOpts').hidden = !refsOn();
  $('#editResRow').hidden = !edit || !namesRefs();   // Qwen Image's reading size; Kontext sizes the picture itself
  $('#refsLabel').innerHTML = !namesRefs()
    ? (edit ? 'Images <span class="muted">(the first is edited; Kontext also looks at the others)</span>'
      : 'Reference images <span class="muted">(optional; Kontext looks at them while it draws)</span>')
    : edit
    ? 'Images <span class="muted">(the first is edited; mention the others in the prompt as &lt;image2&gt;, &lt;image3&gt;…)</span>'
    : 'Reference images <span class="muted">(optional; mention them in the prompt as &lt;image1&gt;, &lt;image2&gt;…)</span>';
  $('#editFile').setAttribute('aria-label', edit ? 'Add images to edit' : 'Add reference images');
  const box = $('#editRefs');
  box.innerHTML = refs.map((r, i) => `
    <div class="ref"><img src="${esc(r.url)}" data-full="${esc(r.url)}" alt="Reference image"><span class="tag">${edit && i === 0 ? 'edit' : namesRefs() ? '&lt;image' + (i + 1) + '&gt;' : 'ref'}</span>
    <button data-rmref="${i}" title="Remove" data-asset="A013">Remove</button></div>`).join('') +
    (refs.length < MAX_REFS ? `<div class="ref add" id="addRef"${onTouch() ? '' : ' title="Click, drop or paste an image"'}>${refs.length ? 'Add reference image' : edit ? 'Add image to edit' : 'Add reference image'}</div>` : '');
  const add = $('#addRef');
  if (add) {
    add.onclick = () => $('#editFile').click();
    add.ondragover = e => { e.preventDefault(); add.classList.add('drag'); };
    add.ondragleave = () => add.classList.remove('drag');
    add.ondrop = e => { e.preventDefault(); add.classList.remove('drag'); addRefFiles(e.dataTransfer.files); };
  }
}
$('#editRefs').addEventListener('click', e => {
  const rm = e.target.closest('[data-rmref]');
  if (rm) { curRefs().splice(+rm.dataset.rmref, 1); renderEditRefs(); return; }
  const img = e.target.closest('img[data-full]');
  if (img) openLightbox(img.dataset.full, '');
});
$('#editFile').onchange = e => { addRefFiles(e.target.files); e.target.value = ''; };
$('#imgPrompt').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length && refsOn()) { e.preventDefault(); addRefFiles(files); }
});

function setImgMode(mode) {
  // Create and Edit keep their own prompt + negative, so switching never carries a Create prompt into an edit.
  if (mode !== imgMode) {
    const pm = LS.get('imgPromptByMode', {});
    pm[imgMode] = { p: $('#imgPrompt').value, n: $('#imgNeg').value };
    const next = pm[mode];
    $('#imgPrompt').value = next ? next.p : '';
    if (next) $('#imgNeg').value = next.n;
    LS.set('imgPromptByMode', pm);
  }
  imgMode = mode; LS.set('imgMode', mode);
  $$('#imgMode button').forEach(b => { b.classList.toggle('active', b.dataset.mode === mode); b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); });
  const edit = mode === 'edit';
  // Edit uses an editing recipe (the last one picked there); leaving Edit goes back to the recipe from before.
  const wfNow = $('#wfSelect').value;
  if (edit && !RECIPES[wfNow]?.edit) {
    LS.set('wfBeforeEdit', wfNow);
    const want = LS.get('editWf', QWEN);
    imgMode = mode;   // so the change below lists only the editing recipes
    $('#wfSelect').value = RECIPES[want]?.edit ? want : QWEN; $('#wfSelect').onchange();
  } else if (!edit && LS.get('wfBeforeEdit', null)) {
    const back = LS.get('wfBeforeEdit', null); LS.set('wfBeforeEdit', null);
    imgMode = mode;
    if ([...$('#wfSelect').options].some(o => o.value === back) && back !== wfNow) { $('#wfSelect').value = back; $('#wfSelect').onchange(); }
  }
  imgMode = mode;
  onWfChange();
  $('#sizeOpts').hidden = edit;
  $('#batchOpts').hidden = edit;
  if (!generating) $('#genBtn').textContent = edit ? 'Edit image' : 'Generate';
  renderEditRefs();
  renderGallery();   // shows/hides the "Ref" buttons
  renderLoraRows();
  saveImgForm();
  updateImgModelCheck();
}
$('#imgMode').onclick = e => {
  if (e.target.closest('#imgGalTab')) return showPhoneGallery(true);
  const b = e.target.closest('[data-mode]'); if (b) { showPhoneGallery(false); setImgMode(b.dataset.mode); }
};
/** Phone widths: Create, Edit image and Gallery take turns, so your pictures aren't below every setting. */
function showPhoneGallery(on) {
  $('.img-layout').classList.toggle('gallery-only', on);
  $('#imgGalTab').classList.toggle('active', on); $('#imgGalTab').setAttribute('aria-pressed', String(on));
  if (on) $('.img-layout').scrollTop = 0;
}

const TEXT_KEYS = ['text', 'prompt', 'text_g', 'text_l', 'clip_l', 't5xxl'];
function textNodeFrom(g, link, depth = 0) {
  if (!Array.isArray(link) || depth > 6) return null;
  const n = g[link[0]]; if (!n) return null;
  if (/ZeroOut/i.test(n.class_type)) return null;
  if (TEXT_KEYS.some(k => typeof n.inputs?.[k] === 'string')) return link[0];
  for (const k of ['conditioning', 'positive', 'conditioning_1', 'conditioning_to']) {
    const r = textNodeFrom(g, n.inputs?.[k], depth + 1); if (r) return r;
  }
  return null;
}
function customGraph(graph, p) {
  const g = structuredClone(graph);
  let gotPos = false, gotNeg = false;
  for (const n of Object.values(g)) for (const [k, v] of Object.entries(n.inputs || {})) {
    if (typeof v !== 'string') continue;
    if (v.includes('{{prompt}}')) { n.inputs[k] = v.replaceAll('{{prompt}}', p.prompt); gotPos = true; }
    if (n.inputs[k].includes('{{negative}}')) { n.inputs[k] = n.inputs[k].replaceAll('{{negative}}', p.negative); gotNeg = true; }
  }
  if (!gotPos || !gotNeg) {
    let pos = null, neg = null;
    for (const n of Object.values(g)) {
      const i = n.inputs || {};
      pos ||= textNodeFrom(g, i.positive) || (/Guider/i.test(n.class_type) ? textNodeFrom(g, i.conditioning) : null);
      neg ||= textNodeFrom(g, i.negative);
    }
    if (!pos) pos = Object.keys(g).find(id => /TextEncode/i.test(g[id].class_type) && !/neg/i.test(g[id]._meta?.title || ''));
    const setText = (id, text) => { const n = g[id]; const k = TEXT_KEYS.filter(k => typeof n.inputs[k] === 'string'); (k.length ? k : ['text']).forEach(key => n.inputs[key] = text); };
    if (!gotPos && pos) setText(pos, p.prompt);
    if (!gotNeg && neg && neg !== pos && p.negative) setText(neg, p.negative);
    if (!gotPos && !pos) throw new Error('Lumi can\'t tell where the prompt goes in this workflow. Put {{prompt}} in its prompt text box in ComfyUI and export it again.');
  }
  for (const n of Object.values(g)) {
    const i = n.inputs || {};
    if (n.class_type === 'SaveImage') { n.class_type = 'PreviewImage'; delete i.filename_prefix; }
    if (typeof i.seed === 'number') i.seed = p.seed;
    if (typeof i.noise_seed === 'number') i.noise_seed = p.seed;
    if (p.overrideSize && typeof i.width === 'number' && typeof i.height === 'number' && /latent|empty/i.test(n.class_type)) {
      i.width = p.width; i.height = p.height;
      if (typeof i.batch_size === 'number') i.batch_size = p.batch;
    }
  }
  return g;
}

// ---- LoRAs
/** Insert LoraLoaderModelOnly nodes between the model source and every node that uses it (sampler/guider). */
/** Insert LoRA loaders between the model (and, for checkpoint models, the text encoder) and everything that uses them.
 *  SDXL/Illustrious LoRAs usually train the text encoder too, and that half is what gives the trigger word its
 *  meaning, so checkpoint workflows use LoraLoader (model + CLIP). Qwen Image LoRAs only change the image
 *  model, so its workflows use LoraLoaderModelOnly. */
function applyLoras(g, loras) {
  const user = Object.values(g).find(n => Array.isArray(n.inputs?.model) && /Sampler|Guider/i.test(n.class_type));
  if (!user) return;
  const origModel = user.inputs.model;
  const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple');
  const ownClip = !Object.values(g).some(n => /CLIPLoader$/.test(n.class_type));   // SD 3.5 may load its text encoders apart
  const origClip = ckpt && ownClip ? [ckpt[0], 1] : null;
  let model = origModel, clip = origClip;
  const ids = new Set();
  loras.forEach((l, i) => {
    const id = String(900 + i); ids.add(id);
    if (clip) {
      g[id] = { class_type: 'LoraLoader', inputs: { model, clip, lora_name: l.name, strength_model: +l.strength, strength_clip: +l.strength } };
      model = [id, 0]; clip = [id, 1];
    } else {
      g[id] = { class_type: 'LoraLoaderModelOnly', inputs: { model, lora_name: l.name, strength_model: +l.strength } };
      model = [id, 0];
    }
  });
  const same = (a, b) => Array.isArray(a) && a[0] === b[0] && a[1] === b[1];
  for (const [id, n] of Object.entries(g)) {
    if (ids.has(id) || !n.inputs) continue;
    if (same(n.inputs.model, origModel)) n.inputs.model = model;
    if (origClip && same(n.inputs.clip, origClip)) n.inputs.clip = clip;
  }
}
let studioLoras = {};   // file -> {trigger, family, …} for LoRAs trained in the app
const loraMeta = name => studioLoras[(name || '').split(/[\\/]/).pop()] || null;
/** Prepend the trigger words of app-trained LoRAs when the prompt doesn't contain them yet. */
function withTriggers(prompt, loras) {
  const trig = (loras || []).map(l => l.trigger || loraMeta(l.name)?.trigger).filter(t => t && !prompt.toLowerCase().includes(t.toLowerCase()));
  return trig.length ? trig.join(', ') + ', ' + prompt : prompt;
}
let imgLoras = LS.get('imgLoras', []);   // [{name, strength}]
let allLoras = [];
async function loadLoraList() {
  try {
    const j = await api('/comfy/object_info/LoraLoaderModelOnly');
    allLoras = (j.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || []).filter(n => !/^_studio_training[\\/]/.test(n));
  } catch { allLoras = []; }
  try { studioLoras = (await api('/api/train/loras')).loras || {}; } catch {}
  renderLoraRows();
  window.rpComfyChanged?.();   // the Roleplay pictures panel lists these models and LoRAs too
}
// What a LoRA was made for: Lumi's own LoRAs know their model type; a downloaded one counts only when its file
// says so clearly (modelspec or kohya metadata). Unknown means no note.
var loraArch = {};   // downloaded LoRA -> arch, or null when the file doesn't say
function loraBase(name) {
  const m = loraMeta(name);
  if (MODEL_TYPES[m?.family]) return { family: m.family, arch: MODEL_TYPES[m.family].arch };
  if (!(name in loraArch)) {
    loraArch[name] = null;
    api('/api/train/model_info?folder=loras&name=' + encodeURIComponent(name))
      .then(j => { if (j.arch) { loraArch[name] = j.arch; renderLoraRows(); } }, () => {});
  }
  const arch = loraArch[name];   // Chroma is built on FLUX.1, so its LoRAs count as that type
  return !arch ? null : arch === 'chroma' ? { family: 'chroma', arch: MODEL_TYPES.chroma.arch } : { arch };
}
const baseLabel = b => b.family ? MODEL_TYPES[b.family].label : ARCH_LABEL[b.arch] || b.arch;
const basesDiffer = (a, b) => a.arch !== b.arch || (a.family && b.family && a.family !== b.family);
function loraNote(b, fam) {
  if (!b || !MODEL_TYPES[fam]) return '';
  const t = MODEL_TYPES[fam];
  if (b.arch !== t.arch) return `Problem: this LoRA was trained for ${baseLabel(b)} and won't work with this model`;
  if (b.family && b.family !== fam) return `Made for ${baseLabel(b)}, so it may look different with ${t.label}`;
  return '';
}
function renderLoraRows() {
  const fam = RECIPES[$('#wfSelect').value]?.family || null;
  const bases = imgLoras.map(l => loraBase(l.name));
  const notes = bases.map(b => loraNote(b, fam));
  const known = bases.filter(Boolean);
  const mixed = !notes.some(Boolean) && known.some(a => known.some(b => basesDiffer(a, b)));
  $('#loraRows').innerHTML = imgLoras.map((l, i) => {
    const m = loraMeta(l.name);
    const warn = notes[i] ? `<small data-asset="A031">${esc(notes[i])}</small>` : '';
    const short = esc(l.name.split(/[\\/]/).pop().replace(/\.safetensors$/, ''));
    return `<div class="lora-row" title="${esc(l.name)}${m?.trigger ? ' · trigger: ' + esc(m.trigger) : ''}">
      <span class="ellipsis text-2">${short}${m?.trigger ? ` <span class="muted">(${esc(m.trigger)})</span>` : ''}</span>
      <input type="range" min="0" max="1.5" step="0.05" value="${Math.min(1.5, Math.max(0, l.strength))}" data-lr="${i}" title="Drag to set the strength" aria-label="Strength of ${short}">
      <input type="number" class="input lora-num" min="-2" max="3" step="0.05" value="${l.strength}" data-ln="${i}" title="Strength: type a value (slider covers 0–1.5)" aria-label="Strength of ${short}, typed">
      <button class="x" data-lx="${i}" title="Remove" aria-label="Remove ${short}" data-asset="A013">Remove</button>${warn}</div>`;
  }).join('') + (mixed ? '<small class="lora-mix">These LoRAs were made for different model types, so they may not mix well.</small>' : '');
  $('#loraAdd').innerHTML = '<option value="">Add a LoRA…</option>' + allLoras.filter(n => !imgLoras.some(l => l.name === n))
    .map(n => { const m = loraMeta(n); return `<option value="${esc(n)}">${esc(n.replace(/\.safetensors$/, ''))}${m ? ` · ${MODEL_TYPES[m.family]?.short || 'SDXL'}` : ''}</option>`; }).join('');
  if (!allLoras.length) $('#loraAdd').innerHTML = (!comfy.samplers.length ? '<option value="">Start ComfyUI to see LoRAs</option>' : '<option value="">No LoRAs. Train one in the LoRA tab</option>');
}
$('#loraAdd').onchange = e => {
  if (!e.target.value) return;
  imgLoras.push({ name: e.target.value, strength: 0.8 }); LS.set('imgLoras', imgLoras); renderLoraRows();
};
// Slider and number box stay in sync; the number box also accepts values outside the slider's 0–1.5.
$('#loraRows').addEventListener('input', e => {
  const r = e.target.closest('[data-lr]'), n = e.target.closest('[data-ln]');
  if (r) {
    const i = +r.dataset.lr, v = Math.round(+r.value * 100) / 100;
    imgLoras[i].strength = v;
    const box = $(`[data-ln="${i}"]`, $('#loraRows')); if (box) box.value = v;
  } else if (n) {
    if (n.value === '' || isNaN(+n.value)) return;   // mid-typing (e.g. "-" or "0.")
    const i = +n.dataset.ln, v = Math.max(-2, Math.min(3, +n.value));
    imgLoras[i].strength = v;
    const sl = $(`[data-lr="${i}"]`, $('#loraRows')); if (sl) sl.value = Math.min(1.5, Math.max(0, v));
  } else return;
  LS.set('imgLoras', imgLoras);
});
$('#loraRows').addEventListener('change', e => {   // tidy the typed value when leaving the box
  const n = e.target.closest('[data-ln]'); if (!n) return;
  n.value = imgLoras[+n.dataset.ln].strength;
});
$('#loraRows').addEventListener('click', e => {
  const x = e.target.closest('[data-lx]'); if (!x) return;
  imgLoras.splice(+x.dataset.lx, 1); LS.set('imgLoras', imgLoras); renderLoraRows();
});

/** Queue a job in ComfyUI and wait for its images. onStatus(text) gets progress text. */
const imageTag = p => p.mode === 'edit' ? (p.wf === KONTEXT ? 'kontext-edit' : 'edit') : RECIPES[p.wf]?.tag || 'custom';
const imageModelName = p => p.mode === 'edit' ? `${p.wf === KONTEXT ? 'FLUX.1 Kontext' : 'Qwen Image 2.1'} edit` : p.wf === QWEN ? 'Qwen Image 2.1'
  : isCkptWf(p.wf) ? $('#ckpt').value : isUnetWf(p.wf) ? RECIPES[p.wf].label : (workflows.find(w => w.id === p.wf)?.name || 'workflow');
async function generateImages(p, onStatus = () => {}) {
  if (!p.prompt) throw new Error('Write a prompt first, then press Generate.');
  const seed = Number.isFinite(p.seed) && p.seed >= 0 ? p.seed : Math.floor(Math.random() * 2 ** 48);
  p = { ...p, seed, prompt: withTriggers(p.prompt, p.loras) };
  let graph;
  const needFiles = () => {
    const f = p.files || {}, r = RECIPES[p.wf];
    if (!f.unet || !f.clip1 || (r.files.clip2 && !f.clip2) || !f.vae) throw new Error("Choose the image model, text readers and colour decoder under Model. If those lists are empty, ComfyUI isn't running yet, or the files aren't in its models folders.");
  };
  if (p.mode === 'edit' && p.wf === KONTEXT) {
    if (!p.refs?.length) throw new Error('Add the picture you want to edit first.');
    needFiles();
    graph = kontextGraph(p);
  } else if (p.mode === 'edit') {
    if (!p.refs?.length) throw new Error('Add the picture you want to edit first.');
    if (!p.unet || !p.clip || !p.vae) throw new Error("Choose the image model, text reader and colour decoder under Model. If those lists are empty, ComfyUI isn't running yet.");
    graph = qwenEditGraph(p);
  } else if (isUnetWf(p.wf)) {
    needFiles();
    graph = p.wf === KONTEXT ? kontextGraph(p) : unetGraph(p);
  } else if (p.wf === QWEN) {
    if (!p.unet || !p.clip || !p.vae) throw new Error("Choose the image model, text reader and colour decoder under Model. If those lists are empty, ComfyUI isn't running yet.");
    graph = qwenGraph(p);
    if (p.refs?.length) addQwenRefs(graph, p.refs);   // a new picture at the chosen size; the references only guide it
  } else if (isCkptWf(p.wf)) {
    if (!p.ckpt) throw new Error('No art model (checkpoint) is selected. If the list is empty, start ComfyUI and put a model in its models/checkpoints folder.');
    if (RECIPES[p.wf].pred && !['v', 'eps'].includes(p.pred)) p.pred = await ckptPrediction(p.ckpt) === 'v' ? 'v' : null;   // Auto
    if (RECIPES[p.wf].te3 && (await ckptInfo(p.ckpt))?.text_encoders === false) {
      const c = comfy.clips || [], find = (...res) => res.map(re => c.find(x => re.test(x))).find(Boolean);
      p.te3 = [find(/clip_g/i), find(/clip_l/i), find(/t5xxl_fp16/i, /t5xxl/i)];
      if (!p.te3.every(Boolean)) throw new Error('This SD 3.5 file has no text readers of its own. Put clip_g, clip_l and a t5xxl file in ComfyUI\u2019s models/text_encoders folder, then press Check again.');
    }
    graph = builtinGraph(p);
  } else {
    const w = workflows.find(x => x.id === p.wf);
    if (!w) throw new Error('This workflow isn\'t here any more. Choose another workflow under Model.');
    graph = customGraph(w.graph, p);
  }
  if (p.loras?.length) applyLoras(graph, p.loras);
  if (p.unload) {
    onStatus('Freeing graphics memory…');
    await unloadOllama();
    LS.set('comfyHoldsGpu', true);
  }
  onStatus('Sending the prompt to ComfyUI…');
  const t0 = Date.now();
  const q = await api('/comfy/prompt', { json: { prompt: graph, client_id: clientId } });
  const id = q.prompt_id;
  p.onJob?.(id);
  if (!p.noSave || p.watch?.persona) {   // the server saves it too, in case this page is closed or a phone drops its connection
    await flushSync();
    await api('/api/image/watch', { json: { id, tag: imageTag(p), label: p.prompt.slice(0, 80), ...p.watch,
      entry: { prompt: p.prompt, negative: p.negative, seed, w: p.width, h: p.height, model: imageModelName(p), mode: p.mode } } }).catch(() => {});
  }
  const job = { promptId: id, cancelled: false };
  imgJob = job;
  for (let n = 0; ; n++) {
    await sleep(n < 5 ? 400 : 900);
    if (job.cancelled) throw new Error('Cancelled');
    const h = await apiPatient('/comfy/history/' + id);
    const entry = h[id];
    if (entry) {
      const st = entry.status || {};
      if (st.status_str === 'error') {
        const em = (st.messages || []).find(x => x[0] === 'execution_error')?.[1];
        throw new Error(em ? `${em.node_type}: ${em.exception_message}` : 'ComfyUI stopped because of an error. Check its log, then try again.');
      }
      if (st.completed === false && st.status_str !== 'success') continue;
      const all = [];
      for (const out of Object.values(entry.outputs || {})) for (const im of out.images || []) all.push(im);
      if (!all.length) throw new Error('ComfyUI finished, but the workflow made no pictures. Check that it ends in a Save Image node.');
      if (imgJob === job) imgJob = null;
      if (p.noSave) {   // previews only (e.g. LoRA comparison grid), served straight from ComfyUI's temp folder
        const images = all.map(im => ({ url: `/comfy/view?filename=${encodeURIComponent(im.filename)}&subfolder=${encodeURIComponent(im.subfolder || '')}&type=${im.type}` }));
        return { images, seed, prompt: p.prompt, promptId: id, secs: ((Date.now() - t0) / 1000).toFixed(1) };
      }
      // ComfyUI only previews (temp folder); the app's server saves each image into your output folder.
      onStatus('Saving to your folder…');
      const images = [];
      for (const im of all) {
        const s = await apiPatient('/api/save', { json: { filename: im.filename, subfolder: im.subfolder || '', type: im.type, tag: imageTag(p), prompt_id: id } });
        images.push({ url: s.url, fileId: s.id, path: s.path });
      }
      setAwayNote('img', images.length > 1 ? `${images.length} pictures ready` : 'Picture ready');
      return { images, seed, prompt: p.prompt, negative: p.negative, width: p.width, height: p.height, wf: p.wf, mode: p.mode, secs: ((Date.now() - t0) / 1000).toFixed(1) };
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    if (n % 3 === 0) {
      try {
        const qs = await api('/comfy/queue');
        const running = (qs.queue_running || []).some(x => x[1] === id);
        const pos = (qs.queue_pending || []).sort((a, b) => a[0] - b[0]).findIndex(x => x[1] === id);
        onStatus(running ? `Drawing… ${secs}s` : pos >= 0 ? `Queued (position ${pos + 1})… ${secs}s` : `Drawing… ${secs}s`);
      } catch { onStatus(`Drawing… ${secs}s`); }
    } else onStatus(`Drawing… ${secs}s`);
  }
}

async function cancelImage() {
  const job = imgJob; if (!job) return;
  job.cancelled = true;
  try { await api('/comfy/queue', { json: { delete: [job.promptId] } }); } catch {}
  try { await api('/comfy/interrupt', { json: { prompt_id: job.promptId } }); } catch {}
}

let generating = false;
$('#genBtn').onclick = async () => {
  if (generating) { if (!tooSoonToStop('gen')) cancelImage(); return; }
  { const why = imgModelBlock(); if (why) return toast(why, { kind: 'warn' }); }
  const p = readImageForm(); saveImgForm();
  generating = true; markStarted('gen');
  const btn = $('#genBtn'), status = $('#genStatus');
  btn.textContent = 'Cancel'; btn.classList.replace('primary', 'danger');
  const ph = document.createElement('div'); ph.className = 'gitem pending';
  ph.innerHTML = '<div><span class="lamp working" aria-hidden="true"></span><span class="ph-text">Preparing…</span></div>';
  $('#gallery').prepend(ph);
  try {
    const res = await generateImages(p, t => { status.textContent = t; $('.ph-text', ph).textContent = t; });
    addToGallery(res);
    status.textContent = `Done in ${res.secs}s · seed ${res.seed}`;
    if (phoneWidth.matches) {
      const go = document.createElement('button'); go.type = 'button'; go.className = 'btn tiny'; go.textContent = 'View result';
      go.onclick = () => { showPhoneGallery(true); $('#gallery .gitem')?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); };
      status.append(' ', go);
    }
  } catch (e) {
    status.innerHTML = e.message === 'Cancelled' ? 'Cancelled. Nothing was saved.'
      : `<span class="err" data-asset="A031">Problem: ${esc(e.message).replace(/\n/g, '<br>')}</span>`;
    if (e.message !== 'Cancelled' && $('#dotComfy').classList.contains('bad'))
      toast("ComfyUI isn't running, so the picture wasn't made. Start it, then press Generate again.", { kind: 'error', action: { label: 'Start ComfyUI', fn: () => startService('comfy') } });
  } finally {
    ph.remove(); generating = false;
    btn.textContent = imgMode === 'edit' ? 'Edit image' : 'Generate'; btn.classList.replace('danger', 'primary');
    refreshStatus();
  }
};
$('#imgPrompt').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#genBtn').click(); });

function addToGallery(res) {
  const wfName = imageModelName(res);
  for (const im of res.images.slice().reverse()) {
    if (gallery.some(g => g.fileId && g.fileId === im.fileId)) continue;   // the server filed it already
    gallery.unshift({ id: im.fileId || uid(), url: im.url, fileId: im.fileId, path: im.path, prompt: res.prompt, negative: res.negative, seed: res.seed, w: res.width, h: res.height, model: wfName, mode: res.mode, time: Date.now() });
  }
  gallery = gallery.slice(0, 1000);
  LS.set('gallery', gallery);
  renderGallery();
}
function renderGallery() {
  const pend = $$('.gitem.pending');
  $('#gallery').innerHTML = gallery.map(g => `
    <div class="gitem" data-id="${g.id}">
      <img loading="lazy" decoding="async" src="${esc(g.url.startsWith('/files/') ? g.url + (g.url.includes('?') ? '&' : '?') + 'w=512' : g.url)}" alt="${esc(g.prompt) || 'Generated image'}" data-full="${esc(g.url)}" data-info="${esc(g.prompt)} · seed ${g.seed}" onerror="this.classList.add('gone')">
      <div class="gi-body">
        <div class="gi-prompt" title="${esc(g.prompt)}">${esc(g.prompt)}</div>
        <div class="muted" title="${esc(g.path || '')}">${esc(g.model)} · seed ${g.seed}</div>
        <div class="gi-actions">
          ${g.mode === 'edit' ? '' : '<button class="btn tiny" data-g="reuse" title="Load this picture\'s prompt and settings" data-asset="A020">Reuse</button>'}
          <button class="btn tiny" data-g="edit" title="Edit this picture with a new prompt" data-asset="A017">Edit</button>
          ${refsOn() ? '<button class="btn tiny" data-g="ref" title="Add as a reference image" data-asset="A011">Ref</button>' : ''}
          <div class="menu-wrap gi-more">
            <button type="button" class="btn tiny ghost menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="More actions for this picture" data-asset="A014">More</button>
            <div class="menu" role="menu" hidden>
              <button role="menuitem" data-g="open">Open full size</button>
              <button role="menuitem" data-g="chat">Ask about it in a new chat</button>
              <hr>
              <button role="menuitem" data-g="del" class="danger" data-asset="A018">Delete picture…</button>
            </div>
          </div>
        </div>
      </div>
    </div>`).join('') || `<div class="gallery-empty">
      <p><span class="lamp" aria-hidden="true"></span>No pictures yet.</p><p>Write a prompt and press Generate. Only pictures made in Lumi appear here.</p></div>`;
  pend.forEach(p => $('#gallery').prepend(p));
  if (pend.length) $('.gallery-empty')?.remove();
  $('#galleryMenu').hidden = !gallery.length;   // nothing to delete yet
}

/** Delete gallery items: removes the files the app saved, and forgets them everywhere in the app. */
async function deleteImages(items) {
  // Send everything the server needs to find the file: registry id, saved path, or (for older images saved
  // by ComfyUI itself) the ComfyUI file reference parsed from the URL.
  const payload = items.map(g => {
    const it = { id: g.fileId || null, path: g.path || null };
    if (!g.fileId && g.url?.startsWith('/comfy/view')) {
      const q = new URLSearchParams(g.url.split('?')[1]);
      it.comfy = { filename: q.get('filename'), subfolder: q.get('subfolder') || '', type: q.get('type') || 'output' };
    }
    return it;
  });
  const r = await api('/api/delete', { json: { items: payload } });
  if (r.failed?.length) {
    const why = [...new Set(r.failed.map(f => f.error))].join('; ');
    if (!await askConfirm(`${r.failed.length} file${r.failed.length > 1 ? 's' : ''} couldn't be deleted from disk (${why}).`,
      { title: 'Remove them from the gallery anyway?', ok: 'Remove from gallery' })) return;
  }
  const urls = new Set(items.map(g => g.url));
  gallery = gallery.filter(g => !urls.has(g.url));
  LS.set('gallery', gallery);
  for (const k of ['edit', 'create']) refsBy[k] = refsBy[k].filter(r => !urls.has(r.src)); renderEditRefs();
  // Drop the image from chat messages that showed it.
  let changed = false;
  for (const c of convs) for (const m of c.messages) if (m.urls?.some(u => urls.has(u))) {
    m.urls = m.urls.filter(u => !urls.has(u)); m.deleted = true; changed = true;
  }
  if (changed) { saveConvs(); renderMessages(); }
  renderGallery();
}

/** Gallery/chat image -> a reference ComfyUI can load (app files are uploaded to ComfyUI's input folder). */
async function refFromAppImage(url) {
  if (url.startsWith('/comfy/view')) return { ...refFromUrl(url), src: url };
  const blob = await (await fetch(url)).blob();
  const ref = await uploadRef(new File([blob], `studio_${url.split('?')[0].split('/').pop().replace(/[^\w.-]+/g, '_')}.png`, { type: blob.type || 'image/png' }));
  return { ...ref, url, src: url };
}
$('#gallery').onclick = async e => {
  const img = e.target.closest('img[data-full]');
  if (img) {
    // Open with the whole gallery as the browsing list, so ‹ › and ←/→ move through it in display order.
    const list = gallery.map(x => ({ src: x.url, info: `${x.prompt} · seed ${x.seed}` }));
    return openLightbox(img.dataset.full, img.dataset.info, { list, index: list.findIndex(x => x.src === img.dataset.full) });
  }
  const b = e.target.closest('[data-g]'); if (!b) return;
  const g = gallery.find(x => x.id === b.closest('.gitem').dataset.id); if (!g) return;
  if (b.dataset.g === 'open') { window.open(g.url, '_blank'); return; }
  if (['reuse', 'edit', 'ref'].includes(b.dataset.g)) showPhoneGallery(false);
  if (b.dataset.g === 'reuse') {
    $('#imgPrompt').value = g.prompt; $('#imgNeg').value = g.negative || ''; $('#seed').value = g.seed;
    const preset = `${g.w}x${g.h}`;
    if ([...$('#sizePreset').options].some(o => o.value === preset)) $('#sizePreset').value = preset;
    else { $('#sizePreset').value = 'custom'; $('#width').value = g.w; $('#height').value = g.h; }
    $$('.custom-size').forEach(el => el.hidden = $('#sizePreset').value !== 'custom');
    saveImgForm();
  } else if (b.dataset.g === 'del') {
    const shown = g.path || decodeURIComponent((g.url.split('filename=')[1] || '').split('&')[0]);
    if (!await askConfirm(`${shown}\n\nThe file will go to the Recycle Bin.`, { title: 'Delete this image?', ok: 'Delete', danger: true })) return;
    try { await deleteImages([g]); } catch (err) { toastError("Couldn't delete the image", err); }
  } else if (b.dataset.g === 'edit' || b.dataset.g === 'ref') {
    if (b.dataset.g === 'ref' && curRefs().length >= MAX_REFS) return toast(`You can use up to ${MAX_REFS} images. Remove one to add another.`, { kind: 'warn' });
    b.disabled = true;
    try {
      const ref = await refFromAppImage(g.url);
      if (b.dataset.g === 'edit') { refsBy.edit = [ref]; setImgMode('edit'); $('#imgPrompt').value = ''; $('#imgPrompt').focus(); }
      else { curRefs().push(ref); renderEditRefs(); }
    } catch (err) { toastError("Couldn't load the image into ComfyUI", err); }
    finally { b.disabled = false; }
  } else if (b.dataset.g === 'chat') {
    // Attach the image to a new chat so a vision model can describe / critique it.
    try {
      const blob = await (await fetch(g.url)).blob();
      currentId = null; saveConvs(); openConv(); showView('chat');   // switch first, so the image lands in the new chat
      await addFiles([new File([blob], 'image.png', { type: blob.type })]);
      promptEl.value = 'Describe this image in detail.'; autosize();
    } catch (err) { toastError("Couldn't send the image to a chat", err); }
  }
};
$('#clearGallery').onclick = async () => {
  if (!gallery.length) return;
  const files = gallery.filter(g => g.fileId).length;
  if (!await askConfirm(`${files ? `${files} file${files > 1 ? 's' : ''} will go to the Recycle Bin.\n\n` : ''}Other files in the output folder are not touched.`,
    { title: `Delete all ${gallery.length} images made by Lumi?`, ok: 'Delete all', danger: true })) return;
  try { await deleteImages([...gallery]); } catch (err) { toastError("Couldn't delete the images", err); }
};

// ---- prompt enhancer
// One-shot (non-streaming) request. Uses the same num_ctx as chat so Ollama doesn't reload the model.
// num_predict caps the reply so a model stuck in a repetition loop can't run for minutes.
/** heldOk: false makes a reply held by a content check an error, for callers that would otherwise keep its note
    as if the model wrote it (titles). */
async function ollamaOnce(model, messages, { temperature = 0.8, signal, maxTokens = 2048, format, heldOk = true } = {}) {
  const body = { model, messages, stream: false, think: false, keep_alive: settings.keep_alive || '10m',
    options: { temperature, num_ctx: +settings.num_ctx || 32768, num_predict: maxTokens, repeat_penalty: 1.1 } };
  if (format) body.format = format;   // JSON schema: Ollama constrains the reply to valid JSON of that shape
  await freeComfyForChat();
  const reply = j => { if (j.lumi_blocked && !heldOk) throw new Error('held by a content check'); return j.message?.content || ''; };
  try { return reply(await api('/ollama/api/chat', { json: body, signal })); }
  catch (e) {
    if (!/think/i.test(e.message)) throw e;
    delete body.think;
    return reply(await api('/ollama/api/chat', { json: body, signal }));
  }
}
$('#enhanceBtn').onclick = async () => {
  const idea = $('#imgPrompt').value.trim();
  if (!idea) { toast('Type a short idea in the prompt box first, then press Enhance prompt.'); $('#imgPrompt').focus(); return; }
  const model = settings.enhanceModel || $('#chatModel').value;
  if (!model) return toastError(null, 'No chat model is available to write the prompt. Is Ollama running?');
  const btn = $('#enhanceBtn'); btn.disabled = true; setLabel(btn, 'Enhancing…');
  const ckpt = (isCkptWf($('#wfSelect').value) ? $('#ckpt').value : '').toLowerCase();
  const anime = RECIPES[$('#wfSelect').value]?.anime || /illustrious|pony|anime|wai|noob/.test(ckpt);
  try {
    let out = await ollamaOnce(model, [
      { role: 'system', content: imgMode === 'edit'
        ? 'You rewrite image-editing instructions for Qwen Image Edit. Turn the user\'s request into ONE clear, specific English instruction (20-70 words) that says exactly what to change and what to keep unchanged (identity, pose, composition, lighting, style). Keep references like <image2> exactly as written. If text should appear, quote it exactly. Output ONLY the instruction.'
        : anime
        ? 'You write prompts for an anime-style SDXL (Illustrious/Danbooru-tag) image model. Turn the user\'s idea into one prompt of comma-separated Danbooru-style tags, starting with "masterpiece, best quality". Include subject, appearance, pose, clothing, setting, lighting and composition. Output ONLY the prompt — no quotes, no explanation.'
        : $('#wfSelect').value === QWEN
        ? 'You write prompts for Qwen Image, a text-to-image model that understands long natural language and renders text accurately. Rewrite the user\'s idea as ONE detailed English paragraph (80-160 words) describing the finished image as if you were looking at it: main subject and their appearance, action, setting, composition and camera angle, lighting, colours, mood and art style. If the idea includes words that should appear in the image, quote them exactly.' + (curRefs().length ? ' Keep references like <image1> exactly as written.' : '') + ' Output ONLY the paragraph — no quotes around it, no preamble.'
        : 'You write prompts for a text-to-image model. Expand the user\'s idea into one vivid, specific prompt of 40-80 words: subject, details, setting, lighting, mood, camera/art style and composition. Output ONLY the prompt — no quotes, no preamble, no explanation.' },
      { role: 'user', content: idea },
    ], { maxTokens: 400 });
    out = splitThink(out).rest.replace(/^["'`]+|["'`]+$/g, '').replace(/^(prompt|here.*?):\s*/i, '').trim();
    if (out) { $('#imgPrompt').value = out; saveImgForm(); }
  } catch (e) { toastError("Couldn't enhance the prompt", e); }
  finally { btn.disabled = false; setLabel(btn, 'Enhance prompt'); }
};

// ==== Settings
function fillSettingsForm() {
  $('#setTemp').value = settings.temperature;
  $('#setCtx').value = settings.num_ctx;
  $('#setCompact').value = settings.compactAt;
  $('#setKeepMsgs').value = settings.keepMsgs;
  $('#setKeep').value = settings.keep_alive;
  for (const k of Object.keys(DEFAULT_SETTINGS.prompts)) $('#sp-' + k).value = settings.prompts[k];
  $('#setEnhanceModel').value = models.includes(settings.enhanceModel) ? settings.enhanceModel : '';
  $('#youName').value = settings.you.name; $('#youAbout').value = settings.you.about; setYouPic(settings.you.avatar);
  $('#setRpTemp').value = settings.rp.temperature;
  $('#setRpMax').value = settings.rp.maxReply; $('#setRpMem').value = settings.rp.memPct; $('#setRpAuto').checked = settings.rp.autoMemory;
  updateSettingsState();
}
function settingsFromForm() {
  const prompts = {};
  for (const k of Object.keys(DEFAULT_SETTINGS.prompts)) prompts[k] = $('#sp-' + k).value;
  return {
    temperature: parseFloat($('#setTemp').value) || 0,
    num_ctx: Math.max(2048, parseInt($('#setCtx').value) || DEFAULT_SETTINGS.num_ctx),
    compactAt: Math.min(95, Math.max(0, parseInt($('#setCompact').value) || 0)),
    keepMsgs: Math.min(20, Math.max(2, parseInt($('#setKeepMsgs').value) || DEFAULT_SETTINGS.keepMsgs)),
    keep_alive: $('#setKeep').value.trim() || '10m',
    enhanceModel: $('#setEnhanceModel').value,
    prompts,
    you: { name: $('#youName').value.trim().slice(0, 40), about: $('#youAbout').value.trim().slice(0, 1500), avatar: $('#youPic').dataset.id || '' },
    rp: {
      temperature: (t => Number.isFinite(t) ? Math.min(2, Math.max(0, t)) : DEFAULT_SETTINGS.rp.temperature)(parseFloat($('#setRpTemp').value)),
      maxReply: Math.min(8192, Math.max(0, parseInt($('#setRpMax').value) || 0)),
      memPct: Math.min(40, Math.max(5, parseInt($('#setRpMem').value) || DEFAULT_SETTINGS.rp.memPct)),
      autoMemory: $('#setRpAuto').checked,
    },
  };
}
// Compared with what the form shows for the saved settings (a helper model that isn't installed shows as "same as chat model").
function settingsDirty() {
  const f = settingsFromForm(), enh = models.includes(settings.enhanceModel) ? settings.enhanceModel : '';
  return ['temperature', 'num_ctx', 'compactAt', 'keepMsgs', 'keep_alive'].some(k => f[k] !== settings[k]) || f.enhanceModel !== enh
    || Object.keys(f.prompts).some(k => f.prompts[k] !== settings.prompts[k])
    || Object.keys(f.rp).some(k => f.rp[k] !== settings.rp[k])
    || Object.keys(f.you).some(k => f.you[k] !== settings.you[k]);
}
// ---- your picture: checked and stored by the server like a chat attachment, kept only once you press Save settings
function setYouPic(id) {
  const box = $('#youPic'), ok = CHAT_IMG_RE.test(id || '');
  box.dataset.id = ok ? id : '';
  box.innerHTML = ok ? `<img src="${chatImgUrl(id)}" alt="Your picture">` : '';
  box.classList.toggle('you-pic-empty', !ok);
  $('#youPicRemove').hidden = !ok;
}
$('#youPicPick').onclick = () => $('#youPicFile').click();
$('#youPicFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const btn = $('#youPicPick'); btn.disabled = true; setLabel(btn, 'Checking the picture…');
  try { setYouPic(await uploadChatImage(await squareJpeg(f))); updateSettingsState(); }
  catch (err) { toastError("Couldn't use that picture", err); }
  finally { btn.disabled = false; setLabel(btn, 'Choose a picture'); }
};
$('#youPicRemove').onclick = () => { setYouPic(''); updateSettingsState(); };
function updateSettingsState() {
  const dirty = settingsDirty(), note = $('#settingsSaved');
  $('#saveSettings').disabled = !dirty;
  $('#discardSettings').disabled = !dirty;   // always in place, so Reset doesn't jump when a setting changes
  if (dirty) { note.textContent = 'Unsaved changes'; note.classList.add('t-wait'); }
  else if (note.classList.contains('t-wait')) { note.textContent = ''; note.classList.remove('t-wait'); }
}
for (const ev of ['input', 'change']) $('.set-cols').addEventListener(ev, e => { if (!e.target.closest('#outDir')) updateSettingsState(); });
$('#discardSettings').onclick = () => fillSettingsForm();
$('#saveSettings').onclick = () => {
  Object.assign(settings, settingsFromForm());
  updateCtxMeter();
  LS.set('settings', settings);
  renderMessages(); window.rpSettingsChanged?.();   // your name and picture show on messages already on screen
  updateSettingsState();
  $('#settingsSaved').textContent = 'Saved'; setTimeout(() => { if ($('#settingsSaved').textContent === 'Saved') $('#settingsSaved').textContent = ''; }, 1500);
};
// ==== Character counts
// A box with a limit (maxlength) shows how many characters are used while the cursor is in it: "24 / 160". The count
// sits at the right of the box's label, or under the box when it has no visible label. New boxes need nothing extra.
(() => {
  const count = document.createElement('span'), says = document.createElement('div');
  count.className = 'char-count'; count.setAttribute('aria-hidden', 'true');
  says.className = 'sr-only'; says.setAttribute('role', 'status');
  document.body.append(says);
  let field = null;
  const show = () => {
    const n = field.value.length, max = field.maxLength, full = n >= max;
    count.textContent = `${n.toLocaleString()} / ${max.toLocaleString()}`;
    count.classList.toggle('full', full);
    const say = full ? `Character limit reached: ${max}` : '';
    if (says.textContent !== say) says.textContent = say;   // read out once, not on every key
  };
  const hide = () => { count.remove(); says.textContent = ''; field = null; };
  document.addEventListener('focusin', e => {
    const el = e.target;
    if (!el.matches?.('input[maxlength], textarea[maxlength]')) return;
    field = el;
    const label = [...(el.labels || [])].find(l => !l.contains(el));
    if (label && !label.classList.contains('sr-only')) label.append(count); else el.after(count);
    show();
  });
  document.addEventListener('focusout', e => { if (e.target === field) hide(); });
  document.addEventListener('input', e => { if (e.target === field) show(); });
})();

// ---- output folder (stored by server.py, since the server writes the files)
async function loadOutputDir() {
  try {
    const c = await api('/api/config');
    $('#outDir').value = c.output_dir; $('#outDir').dataset.def = c.default_output_dir;
    $('#outDirMsg').textContent = '';
  } catch { $('#outDirMsg').textContent = 'Lumi couldn\'t load this setting. Restart Lumi and try again.'; }
}
async function setOutputDir(path) {
  const msg = $('#outDirMsg');
  try {
    const r = await api('/api/config', { json: { output_dir: path } });
    $('#outDir').value = r.output_dir;
    msg.innerHTML = `<span class="t-done" data-asset="A030">New images will be saved to ${esc(r.output_dir)}</span>`;
  } catch (e) { msg.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`; }
}
$('#saveOutDir').onclick = () => setOutputDir($('#outDir').value);
$('#defaultOutDir').onclick = () => setOutputDir('');
$('#outDir').addEventListener('keydown', e => { if (e.key === 'Enter') setOutputDir($('#outDir').value); });

$('#resetSettings').onclick = () => {
  const before = structuredClone(settings);
  settings = { ...structuredClone(DEFAULT_SETTINGS), you: before.you, setupDone: before.setupDone }; LS.set('settings', settings); fillSettingsForm();
  toast("Chat settings and chat modes were reset to their defaults. Your name, your picture and the picture folder didn't change.", { action: { label: 'Undo', fn: () => {
    settings = before; LS.set('settings', settings); fillSettingsForm();
  } } });
};

// ==== Lightbox
let lbNav = null;   // { list: [{src, info, extra}], index } when browsing the gallery
let lbExtra = '';   // extra HTML for the side panel (e.g. the AI review of a training image), shown above the settings
let lbReturnFocus = null;
let lbLoad = null, lbRest = 0;   // the picture being shown: { src, full }; a timer for its full-size file
const lbReady = new Set();       // neighbours already fetched
/** Show a picture. The last one is never left on screen. A phone first gets the small copy it already has, then one that
    fills its screen, then (when you stay or zoom in) the full file. */
async function lbShow(src) {
  const im = lbImg(), mine = lbLoad = { src, full: null }, view = pageImg(src);
  clearTimeout(lbRest);
  im.classList.add('waiting');
  if (view === src) mine.full = lbPut(src);
  else if (!lbReady.has(view)) {
    const here = $$('img[data-full]').find(x => x.dataset.full === src && x.complete && x.naturalWidth);
    await lbPut(here?.getAttribute('src') || sizedImg(src, 512), true);
    if (lbLoad !== mine || mine.full) return;
  }
  const shown = await (mine.full || lbPut(view));
  if (lbLoad !== mine) return;
  if (!shown) $('#lightbox .lb-info').textContent = 'The picture didn\'t load. Check the connection, then open it again.';
  lbRest = setTimeout(lbFull, 1000);
  for (const d of [1, -1]) {   // the next and previous ones, so stepping is quick
    const n = lbNav?.list[lbNav.index + d]?.src, u = n && pageImg(n);
    if (!u || lbReady.has(u) || sizedImg(n, 1) === n) continue;
    const p = new Image(); p.onload = () => lbReady.add(u); p.src = u;
  }
}
/** Load an address into the viewer; what is there stays until it arrives. small: stretch it to the size the picture will have. */
function lbPut(url, small = false) {
  const im = lbImg(), mine = lbLoad;
  return new Promise(done => {
    im.onload = im.onerror = e => {
      if (lbLoad !== mine) return;
      const good = e.type === 'load';
      if (good) {
        im.classList.remove('waiting'); im.style.width = '';
        if (small) { const c = getComputedStyle(im); im.style.width = Math.min(parseFloat(c.maxWidth), parseFloat(c.maxHeight) * im.naturalWidth / im.naturalHeight) + 'px'; }
        lbZoomApply();
      }
      done(good);
    };
    im.src = url;
  });
}
const lbFull = () => lbLoad && (lbLoad.full ||= lbPut(lbLoad.src));
function closeLightbox() {
  const lb = $('#lightbox');
  if (lb.hidden) return;
  lb.hidden = true; lbNav = null; lbExtra = '';
  lbLoad = null; clearTimeout(lbRest); lbPts.clear(); lbDragEnd();
  lbImg().removeAttribute('src'); lbImg().style.width = '';
  const panel = $('.lb-details', lb); panel.hidden = true; panel.innerHTML = '';   // next open starts clean
  if (lbReturnFocus && document.contains(lbReturnFocus)) lbReturnFocus.focus({ preventScroll: true });
  lbReturnFocus = null;
}
function openLightbox(src, info, nav, extra = '') {
  const lb = $('#lightbox');
  if (lb.hidden) { lbReturnFocus = document.activeElement; lb.hidden = false; lb.focus({ preventScroll: true }); }   // modal: focus moves in, and back on close
  $('.lb-info', lb).textContent = info || '';
  lbExtra = extra || '';
  lbZoomReset();
  if (nav !== undefined) lbNav = nav && nav.index >= 0 && nav.list.length > 1 ? nav : null;
  lbShow(src);
  const multi = !!lbNav;
  $$('.lb-nav', lb).forEach(b => { b.hidden = !multi; });
  $('.lb-count', lb).hidden = !multi;
  if (multi) {
    $('.lb-nav.prev', lb).disabled = lbNav.index <= 0;
    $('.lb-nav.next', lb).disabled = lbNav.index >= lbNav.list.length - 1;
    $('.lb-count', lb).textContent = `${lbNav.index + 1} / ${lbNav.list.length}`;
  }
  const panel = $('.lb-details', lb);
  // Generated images carry their settings inside the PNG: show them next to the picture.
  // The panel's space is kept from the start (a placeholder, or the previous image's settings faded
  // while stepping), so the picture doesn't open centred and then jump left when the settings arrive.
  if (/^\/(files\/|comfy\/view\?)/.test(src)) {
    if (panel.hidden || !panel.innerHTML) panel.innerHTML = lbExtra + '<h4>Generation settings</h4><div class="muted">Reading settings…</div>';
    panel.hidden = false; panel.classList.add('loading');
    showImageSettings(src, panel);
  } else if (lbExtra) { panel.innerHTML = lbExtra; panel.hidden = false; panel.classList.remove('loading'); }
  else { panel.hidden = true; panel.innerHTML = ''; }
}
function lbStep(dir) {
  if (!lbNav) return;
  const i = lbNav.index + dir;
  if (i < 0 || i >= lbNav.list.length) return;
  lbNav.index = i;
  openLightbox(lbNav.list[i].src, lbNav.list[i].info, undefined, lbNav.list[i].extra);   // keeps lbNav
}
let lbInfo = null;   // settings of the image in the lightbox
async function showImageSettings(src, panel) {
  let i;
  try { i = await api('/api/imginfo?src=' + encodeURIComponent(src)); } catch { i = null; }
  if (lbLoad?.src !== src) return;   // already moved on to another picture
  if (!i?.found) { panel.innerHTML = lbExtra; panel.hidden = !lbExtra; panel.classList.remove('loading'); return; }
  lbInfo = i;
  $('#lightbox .lb-info').textContent = '';
  const row = (k, v) => v == null || v === '' ? '' : `<div><div class="k">${k}</div><div class="v">${esc(String(v))}</div></div>`;
  const models = Object.entries(i.models || {}).map(([k, v]) => `<div class="v"><span class="muted">${esc(k)}:</span> ${esc(v)}</div>`).join('');
  panel.innerHTML = lbExtra + `<h4>Generation settings</h4>
    ${i.prompt ? `<div class="k">Prompt</div><div class="txt">${esc(i.prompt)}</div>` : ''}
    ${i.negative ? `<div class="k">Negative prompt</div><div class="txt">${esc(i.negative)}</div>` : ''}
    <div class="row2">
      ${row('Seed', i.seed)}${row('Size', i.width && `${i.width} × ${i.height}`)}
      ${row('Steps', i.steps)}${row('Prompt strength', i.cfg)}
      ${row('Drawing method', i.sampler_name)}${row('Step spacing', i.scheduler)}
      ${i.denoise != null && i.denoise !== 1 ? row('Denoise', i.denoise) : ''}${i.mode === 'edit' ? row('Mode', `edit (${i.edit_refs} reference image${i.edit_refs > 1 ? 's' : ''})`) : i.refs ? row('Reference images', i.refs) : ''}
    </div>
    ${i.loras?.length ? `<div class="k">LoRAs</div>${i.loras.map(l => `<div class="v">${esc(String(l.name).replace(/\.safetensors$/, ''))} <span class="muted">@ ${esc(String(l.strength))}</span></div>`).join('')}` : ''}
    ${models ? `<div class="mt-2 k">Models</div>${models}` : ''}
    <div class="btns">
      <button class="btn tiny primary" data-lb="use" title="Load these settings into the Images tab">Use these settings</button>
      <button class="btn tiny" data-lb="copy">Copy</button>
      <button class="btn tiny ghost" data-lb="close">Close</button>
    </div>`;
  panel.hidden = false; panel.classList.remove('loading');
}
const UNET_RECIPE = { flux_dev: FLUX_DEV, flux_schnell: FLUX_SCHNELL, kontext: KONTEXT, chroma: CHROMA, zimage: ZIMAGE, zimage_turbo: ZTURBO };   // as the server reads them
function useImageSettings(i) {
  showView('image');
  showPhoneGallery(false);
  if (i.mode === 'edit' && imgMode !== 'edit') setImgMode('edit');
  if (i.mode !== 'edit' && imgMode === 'edit') setImgMode('create');
  const m = i.models || {};
  if (m.checkpoint) {   // stays on Pony or NoobAI when one of those is picked; SD 3.5 and Lumina 2 go to their own recipe
    const own = { sd35: SD35, lumina2: LUMINA }[i.recipe];
    if (own && $('#wfSelect').value !== own) { $('#wfSelect').value = own; $('#wfSelect').onchange(); }
    else if (!own && (!isCkptWf($('#wfSelect').value) || RECIPES[$('#wfSelect').value].latent)) { $('#wfSelect').value = BUILTIN; $('#wfSelect').onchange(); }
    if ([...$('#ckpt').options].some(o => o.value === m.checkpoint)) { $('#ckpt').value = m.checkpoint; $('#ckpt').dispatchEvent(new Event('change', { bubbles: true })); }
  }
  else if (UNET_RECIPE[i.recipe]) {   // FLUX.1 dev, schnell, Kontext, Chroma, Z-Image: that recipe and its files
    if ($('#wfSelect').value !== UNET_RECIPE[i.recipe]) { $('#wfSelect').value = UNET_RECIPE[i.recipe]; $('#wfSelect').onchange(); }
    for (const [sel, v] of [['#uUnet', m['image model']], ['#uClip1', m['text encoder']], ['#uClip2', m['text encoder 2']], ['#uVae', m.vae]])
      if (v && [...$(sel).options].some(o => o.value === v)) $(sel).value = v;
    $('#unetOpts').dispatchEvent(new Event('change'));
  }
  else if (m['image model']) {
    if ($('#wfSelect').value !== QWEN) { $('#wfSelect').value = QWEN; $('#wfSelect').onchange(); }
    for (const [sel, v] of [['#qUnet', m['image model']], ['#qClip', m['text encoder']], ['#qVae', m.vae]])
      if (v && [...$(sel).options].some(o => o.value === v)) $(sel).value = v;
  }
  const noLead = t => t.replace(/^You are an assistant designed to [^<]*<Prompt Start>\s*/, '');   // Lumi adds Lumina's instruction itself
  if (i.prompt != null) $('#imgPrompt').value = noLead(i.prompt);
  if (i.negative != null) $('#imgNeg').value = noLead(i.negative);
  if (i.seed != null) $('#seed').value = i.seed;
  if (i.steps != null) $('#steps').value = i.steps;
  if (i.cfg != null) $('#cfg').value = i.cfg;
  if (i.sampler_name && [...$('#sampler').options].some(o => o.value === i.sampler_name)) $('#sampler').value = i.sampler_name;
  if (i.scheduler && [...$('#scheduler').options].some(o => o.value === i.scheduler)) $('#scheduler').value = i.scheduler;
  if (i.width && i.mode !== 'edit') {
    const preset = `${i.width}x${i.height}`;
    if ([...$('#sizePreset').options].some(o => o.value === preset)) $('#sizePreset').value = preset;
    else { $('#sizePreset').value = 'custom'; $('#width').value = i.width; $('#height').value = i.height; }
    $$('.custom-size').forEach(el => el.hidden = $('#sizePreset').value !== 'custom');
  }
  // LoRAs: match by file name against what ComfyUI has installed
  imgLoras = (i.loras || []).map(l => ({ name: allLoras.find(n => n.split(/[\\/]/).pop() === String(l.name).split(/[\\/]/).pop()) || l.name, strength: +l.strength || 0.8 }));
  LS.set('imgLoras', imgLoras);
  renderLoraRows(); updateNegHint(); saveImgForm();
}
// ---- zoom: wheel / + − / double-click or double-tap / two fingers to zoom (toward that point), drag to move around
const lbZ = { s: 1, x: 0, y: 0, drag: null, pinch: null, moved: false, tap: null };
const lbPts = new Map();   // fingers (or the mouse button) that are down: id -> { x, y }
const lbImg = () => $('#lightbox img');
function lbZoomMax() {   // at least 8×, and enough to see the real pixels at 2× of 1:1
  const im = lbImg(); return Math.max(8, im.naturalWidth && im.offsetWidth ? 2 * im.naturalWidth / im.offsetWidth : 8);
}
function lbZoomApply() {
  const im = lbImg(), lb = $('#lightbox');
  if (lbZ.s <= 1.001) { lbZ.s = 1; lbZ.x = lbZ.y = 0; }
  else {   // keep at least part of the picture on screen
    const mx = im.offsetWidth * lbZ.s / 2 + innerWidth / 2 - 60, my = im.offsetHeight * lbZ.s / 2 + innerHeight / 2 - 60;
    lbZ.x = Math.max(-mx, Math.min(mx, lbZ.x)); lbZ.y = Math.max(-my, Math.min(my, lbZ.y));
  }
  im.style.transform = lbZ.s === 1 ? '' : `translate(${lbZ.x}px, ${lbZ.y}px) scale(${lbZ.s})`;
  lb.classList.toggle('zoomed', lbZ.s > 1);
  if (lbZ.s > 1) lbFull();
  const real = im.naturalWidth && im.offsetWidth ? lbZ.s * im.offsetWidth / im.naturalWidth : 0;
  $('.lb-zpct', lb).textContent = real ? Math.round(real * 100) + '%' : lbZ.s.toFixed(1) + '×';
  $('[data-lbz="fit"]', lb).setAttribute('aria-pressed', String(lbZ.s === 1));
  $('[data-lbz="real"]', lb).setAttribute('aria-pressed', String(!!real && Math.abs(real - 1) < 0.01));
}
function lbZoomReset() { lbZ.s = 1; lbZ.x = lbZ.y = 0; lbZoomApply(); }
function lbZoomTo(s, cx, cy) {   // cx, cy: screen point that stays under the pointer (default: the picture's centre)
  const im = lbImg(), r = im.getBoundingClientRect();
  const c0x = r.left + r.width / 2 - lbZ.x, c0y = r.top + r.height / 2 - lbZ.y;   // un-moved centre
  const dx = (cx ?? r.left + r.width / 2) - c0x, dy = (cy ?? r.top + r.height / 2) - c0y;
  const s2 = Math.max(1, Math.min(lbZoomMax(), s));
  lbZ.x = dx - (dx - lbZ.x) * s2 / lbZ.s; lbZ.y = dy - (dy - lbZ.y) * s2 / lbZ.s; lbZ.s = s2;
  lbZoomApply();
}
const lbReal = () => { const im = lbImg(); return im.naturalWidth && im.offsetWidth ? im.naturalWidth / im.offsetWidth : 2; };
$('#lightbox').addEventListener('wheel', e => {
  if (e.target.closest('.lb-details')) return;   // let the settings panel scroll
  e.preventDefault();
  lbZoomTo(lbZ.s * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), e.clientX, e.clientY);
}, { passive: false });
const lbTwice = (x, y) => { lbZ.s > 1 ? lbZoomReset() : lbZoomTo(Math.max(2, lbReal()), x, y); };
let lbTouch = false;
lbImg().addEventListener('dblclick', e => { if (!lbTouch) lbTwice(e.clientX, e.clientY); });   // double-taps are counted below: not every phone sends this
const lbDragStart = p => { lbZ.drag = { px: p.x, py: p.y, x: lbZ.x, y: lbZ.y }; $('#lightbox').classList.add('dragging'); };
const lbDragEnd = () => { lbZ.drag = lbZ.pinch = null; $('#lightbox').classList.remove('dragging'); };
const lbPair = () => { const [a, b] = [...lbPts.values()]; return { d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
$('#lightbox').addEventListener('pointerdown', e => {
  if (!lbPts.size) lbZ.moved = false;
  lbTouch = e.pointerType === 'touch';
  if (e.button !== 0 || e.target.closest('button, .lb-details, .lb-zoom') || !lbTouch && e.target !== lbImg()) return;
  lbPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (lbPts.size === 2) {   // two fingers, anywhere on the screen
    lbZ.moved = true; lbZ.drag = null; lbZ.tap = null;
    $('#lightbox .lb-wrap').scrollTop = 0; $('#lightbox').classList.add('dragging');
    lbZ.pinch = { ...lbPair(), s: lbZ.s };
  } else if (lbPts.size === 1 && lbZ.s > 1) {
    e.preventDefault(); if (!lbTouch) lbImg().setPointerCapture(e.pointerId);
    lbDragStart(lbPts.get(e.pointerId));
  }
});
$('#lightbox').addEventListener('pointermove', e => {
  if (!lbPts.has(e.pointerId)) return;
  lbPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const p = lbZ.pinch, d = lbZ.drag;
  if (p && lbPts.size === 2) {
    const n = lbPair();
    lbZ.x += n.x - p.x; lbZ.y += n.y - p.y; p.x = n.x; p.y = n.y; lbZoomApply();
    lbZoomTo(p.s * n.d / p.d, n.x, n.y);
  } else if (d) {
    if (Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) > 3) lbZ.moved = true;
    lbZ.x = d.x + e.clientX - d.px; lbZ.y = d.y + e.clientY - d.py; lbZoomApply();
  }
});
const lbUp = e => {
  if (!lbPts.delete(e.pointerId)) return;
  const pinched = !!lbZ.pinch;
  if (lbPts.size < 2) lbDragEnd();
  if (pinched && lbZ.s < 1.05) lbZoomReset();
  if (pinched && lbPts.size === 1 && lbZ.s > 1) lbDragStart([...lbPts.values()][0]);   // the finger still down moves the picture
  if (e.type !== 'pointerup' || !lbTouch || pinched || lbZ.moved || lbPts.size || e.target !== lbImg()) return;
  const t = lbZ.tap; lbZ.tap = { at: e.timeStamp, x: e.clientX, y: e.clientY };
  if (t && e.timeStamp - t.at < 320 && Math.hypot(t.x - e.clientX, t.y - e.clientY) < 30) { lbZ.tap = null; lbTwice(e.clientX, e.clientY); }
};
$('#lightbox').addEventListener('pointerup', lbUp);
$('#lightbox').addEventListener('pointercancel', lbUp);

$('#lightbox').onclick = e => {
  const z = e.target.closest('[data-lbz]');
  if (z) {
    const k = z.dataset.lbz;
    if (k === 'in') lbZoomTo(lbZ.s * 1.5); else if (k === 'out') lbZoomTo(lbZ.s / 1.5);
    else if (k === 'real') Promise.resolve(lbFull()).then(() => { if (lbLoad) lbZoomTo(lbReal()); }); else lbZoomReset();
    return;
  }
  if (e.target.closest('.lb-zoom')) return;
  if (e.target === lbImg() || lbZ.moved && !e.target.closest('button')) return;   // clicking the picture never closes it (double-click zooms, drag moves)
  const nav = e.target.closest('[data-lbnav]');
  if (nav) { if (!nav.disabled) lbStep(+nav.dataset.lbnav); return; }   // arrows don't close the viewer
  const b = e.target.closest('[data-lb]');
  if (b) {
    if (b.dataset.lb === 'use' && lbInfo) { closeLightbox(); useImageSettings(lbInfo); }
    else if (b.dataset.lb === 'copy' && lbInfo) {
      const i = lbInfo;
      navigator.clipboard.writeText([`Prompt: ${i.prompt || ''}`, i.negative ? `Negative: ${i.negative}` : '', `Seed: ${i.seed}  Steps: ${i.steps}  CFG: ${i.cfg}  Sampler: ${i.sampler_name}/${i.scheduler}  Size: ${i.width}x${i.height}`,
        ...(i.loras || []).map(l => `LoRA: ${l.name} @ ${l.strength}`), ...Object.entries(i.models || {}).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join('\n'));
      flash(b, 'Copied');
    } else if (b.dataset.lb === 'close') closeLightbox();
    return;
  }
  if (e.target.closest('.lb-details')) return;   // clicks inside the panel (e.g. selecting text) keep it open
  closeLightbox();
};
document.addEventListener('keydown', e => {
  if ($('#lightbox').hidden) return;
  if (e.key === 'Escape') { if (lbZ.s > 1) lbZoomReset(); else closeLightbox(); }
  else if (!e.target?.closest?.('input, textarea, select') && ['+', '=', '-', '_', '0', '1'].includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    if (e.key === '+' || e.key === '=') lbZoomTo(lbZ.s * 1.5); else if (e.key === '-' || e.key === '_') lbZoomTo(lbZ.s / 1.5);
    else if (e.key === '1') lbZoomTo(lbReal()); else lbZoomReset();
  }
  else if (e.key === 'Tab') {   // keep focus inside the viewer while it is open
    const items = [...$('#lightbox').querySelectorAll('button, a[href]')].filter(el => !el.disabled && el.offsetParent);
    const i = items.indexOf(document.activeElement);
    if (!items.length) { e.preventDefault(); return; }
    if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
    else if (!e.shiftKey && (i === -1 || i === items.length - 1)) { e.preventDefault(); items[0].focus(); }
  }
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && lbNav && !e.target?.closest?.('input, textarea, select')) {
    e.preventDefault(); lbStep(e.key === 'ArrowLeft' ? -1 : 1);
  }
});

// ==== Init
(async function init() {
  $('#chatPreset').value = LS.get('preset', 'general');
  $('#thinkMode').value = LS.get('think', 'auto');
  loadImgForm();
  renderWfSelect();
  setImgMode(imgMode);
  loadOutputDir();
  renderGallery();
  // Show the page right away; Ollama/ComfyUI may still be starting (an offline check takes ~2 s each).
  fillSettingsForm();
  openConv();
  showView(LS.get('view', 'chat'));
  await refreshStatus(true);
  statusChecked = true;
  if (!currentConv()?.messages.length) renderMessages();   // swap "waking up" for the real greeting
  setInterval(() => refreshStatus(), 15000);
})();

/* Narrow windows: side lists slide in from the left instead of taking a column.
   Phone widths: the sidebar becomes a bottom tab bar; the chat list and service status open from "Menu".
   Up to 860px: LoRA projects ("Projects") and Code folders ("Folders") open from a button in their view.
   Each panel closes from its button, Esc, a tap outside it, or picking something in it. */
const phoneWidth = matchMedia('(max-width: 700px)'), narrowSide = matchMedia('(max-width: 860px)');
// Phone widths: Chat mode, Think and the memory meters leave the top bars for the Chat settings and Session settings
// panels, so each bar keeps one row. They move back on wider windows. A [data-slot] names the element it holds.
const phoneMoves = $$('[data-slot]').map(slot => { const el = document.getElementById(slot.dataset.slot); return { el, slot, home: el.parentNode, next: el.nextSibling }; });
function placePhoneMoves() {
  closeMenus();
  for (const m of phoneMoves) { if (phoneWidth.matches) m.slot.append(m.el); else m.home.insertBefore(m.el, m.next); }
}
placePhoneMoves();
phoneWidth.addEventListener('change', placePhoneMoves);
function closeSideMore(focus = false) {
  const b = $('#sideMore'); if (!b) return;
  const wasOpen = $('#sidebar').classList.contains('open');
  $('#sidebar').classList.remove('open'); b.setAttribute('aria-expanded', 'false');
  if (wasOpen && focus && $('#sidePanel').contains(document.activeElement)) b.focus({ preventScroll: true });
}
$('#sideMore')?.addEventListener('click', () => {
  const open = $('#sidebar').classList.toggle('open');
  $('#sideMore').setAttribute('aria-expanded', String(open));
  if (open) [...$('#sidePanel').querySelectorAll('input, button:not(#sideClose)')].find(el => el.offsetParent)?.focus({ preventScroll: true });   // first visible field: the chat search, or the status buttons
});
$('#sideClose')?.addEventListener('click', () => closeSideMore(true));
function setSidePanel(btn, open, focus = true) {
  const panel = document.getElementById(btn.getAttribute('aria-controls'));
  if (!narrowSide.matches) open = false;
  panel.parentElement.classList.toggle('side-open', open);
  btn.setAttribute('aria-expanded', String(open));
  if (open && focus) panel.querySelector('button, input, [tabindex="0"]')?.focus({ preventScroll: true });
  else if (!open && focus && panel.contains(document.activeElement)) btn.focus({ preventScroll: true });
}
const sideToggles = $$('.side-toggle');
function closeSidePanels(focus = false) { $$('.side-toggle').forEach(b => b.getAttribute('aria-expanded') === 'true' && setSidePanel(b, false, focus)); }
sideToggles.forEach(b => b.addEventListener('click', () => setSidePanel(b, b.getAttribute('aria-expanded') !== 'true')));
narrowSide.addEventListener('change', () => closeSidePanels());
phoneWidth.addEventListener('change', () => closeSideMore());
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || document.querySelector('.dlg-back, .menu:not([hidden])')) return;
  const sideOpen = $('#sidebar').classList.contains('open'), listOpen = sideToggles.some(b => b.getAttribute('aria-expanded') === 'true');
  if (!sideOpen && !listOpen) return;
  e.preventDefault(); e.stopPropagation();
  closeSideMore(true); closeSidePanels(true);
}, true);
document.addEventListener('pointerdown', e => {
  if (e.target.closest('.dlg-back, .menu')) return;
  if (!e.target.closest('#sidePanel, #sideMore')) closeSideMore();
  sideToggles.forEach(b => {
    if (b.getAttribute('aria-expanded') === 'true' && !e.target.closest('#' + b.getAttribute('aria-controls')) && e.target.closest('.side-toggle') !== b) setSidePanel(b, false, false);
  });
});
// Picking something in a panel is the reason it was opened: show the result.
$('#convList').addEventListener('click', e => { if (e.target.closest('.conv') && !e.target.closest('[data-ren], [data-del]')) closeSideMore(); });
$('#newChat').addEventListener('click', () => closeSideMore());
$('#trProjects').addEventListener('click', e => { if (e.target.closest('[data-p]') && !e.target.closest('button')) closeSidePanels(); });
$('#trNew').addEventListener('click', () => closeSidePanels());

/* Phones: while the on-screen keyboard is up, the tab bar steps aside so the message box sits right above the keyboard.
   Browsers that only shrink the visual viewport (iOS Safari) get the covered height as --kb, which #app gives up. */
const touchOnly = matchMedia('(hover: none)');
function trackKeyboard() {
  const vv = window.visualViewport;
  const covered = vv ? Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop)) : 0;
  const typing = document.activeElement?.matches?.('textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file])');
  const kb = phoneWidth.matches && touchOnly.matches && !!typing;
  document.documentElement.classList.toggle('kb-open', kb);
  document.documentElement.style.setProperty('--kb', (kb ? covered : 0) + 'px');
  if (kb && covered) scrollTo(0, 0);   // iOS scrolls the page to show the field; #app already moved it
}
// Not at once: the tab bar coming back would move a button from under the finger that is tapping it.
const trackSoon = () => setTimeout(trackKeyboard, 150);
document.addEventListener('focusin', trackSoon);
document.addEventListener('focusout', trackSoon);
window.visualViewport?.addEventListener('resize', trackKeyboard);

// ==== Dropped files
// A file dragged in from Explorer would make the window open it in place of Lumi. Every drop of files is caught here
// and handed to the tab on screen. Drop zones with their own handler (the Code composer, the LoRA image box, the
// Edit picture tiles) take theirs first and stop it from reaching this one.
const dragHasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
const isImageFile = f => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name);
/** Gives one picture to a hidden file input, as if it had been picked there (its own change handler does the rest). */
function feedFileInput(input, file) {
  const dt = new DataTransfer(); dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
document.addEventListener('dragover', e => { if (dragHasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
document.addEventListener('drop', e => {
  if (!dragHasFiles(e)) return;
  if (e.defaultPrevented) return;   // a drop zone already took it
  e.preventDefault();
  const files = [...e.dataTransfer.files], pics = files.filter(isImageFile);
  if (!files.length) return;
  const view = $('.view.active')?.id.replace('view-', '');
  const onlyPics = what => { if (pics.length < files.length) toast(`Only pictures can be added ${what}, so ${files.length - pics.length === 1 ? 'one file was' : `${files.length - pics.length} files were`} left out.`, { kind: 'warn' }); };
  if (view === 'chat') { onlyPics('to a chat'); if (pics.length) { addFiles(pics); promptEl.focus(); } }
  else if (view === 'code') window.codeAddFiles?.(files);
  else if (view === 'image') {
    onlyPics('here');
    if (!pics.length) return;
    if (!refsOn()) setImgMode('edit');   // a dropped picture is something to edit
    addRefFiles(pics);
  } else if (view === 'train') {
    if ($('#trDrop')?.offsetParent) window.trAddFiles?.(pics), onlyPics('to a LoRA project');
    else toast('Open a project at step 2, Images, to add pictures to it.', { kind: 'warn' });
  } else if (view === 'roleplay') {
    const input = $('#view-roleplay input[data-pic="upload"]');
    if (!input) return toast("Open a character's page, then drop a picture on it to add it to their pictures.", { kind: 'warn' });
    if (!pics.length) return toast('Only pictures can be added to a character.', { kind: 'warn' });
    feedFileInput(input, pics[0]);
    if (pics.length > 1) toast('One picture was added. Drop the others one at a time.', { kind: 'warn' });
  } else if (view === 'settings') {
    if (pics.length) feedFileInput($('#youPicFile'), pics[0]);
  }
});

// ==== App window
// Inside Lumi's own window (app\LumiWindow.exe, WebView2) there is no Windows title bar: this strip is where the
// window is dragged (CSS app-region), double-clicked to maximize, and has Minimize, Maximize and Close. In a browser
// tab or an Edge app window it isn't added.
(() => {
  const host = window.chrome?.webview;
  if (!host) return;
  document.documentElement.classList.add('in-app');
  const bar = document.createElement('div');
  bar.id = 'winbar';
  bar.innerHTML = `<div class="winbar-drag"></div>
    <button type="button" data-win="minimize" data-asset="A012" title="Minimize" aria-label="Minimize">Minimize</button>
    <button type="button" data-win="maximize" data-asset="A054" title="Maximize" aria-label="Maximize">Maximize</button>
    <button type="button" data-win="close" class="close" data-asset="A013" title="Close Lumi" aria-label="Close Lumi">Close</button>`;
  document.body.prepend(bar);
  bar.addEventListener('click', e => { const b = e.target.closest('[data-win]'); if (b) host.postMessage(b.dataset.win); });
  host.addEventListener('message', e => {
    const max = e.data === 'maximized';
    document.documentElement.classList.toggle('win-max', max);
    const b = $('[data-win="maximize"]', bar);
    b.dataset.asset = max ? 'A055' : 'A054';
    b.title = b.ariaLabel = b.textContent = max ? 'Restore' : 'Maximize';
  });
  host.postMessage('state');
})();

// ==== Reply settings
// For streamed Chat and Code replies. Thinking models (Qwen3 and similar) fall into repetition loops at low
// temperatures, and very low-bit quants loop on their own. So: Qwen's recommended thinking settings, a length cap,
// and a check that stops a reply whose thinking keeps repeating the same text.
const REPLY_CAP = 8192;   // tokens: a stuck reply ends here at the latest
const thinkCaps = new Map();
function modelThinks(model) {
  if (!thinkCaps.has(model)) thinkCaps.set(model, api('/ollama/api/show', { json: { model } })
    .then(r => (r.capabilities || []).includes('thinking'))
    .catch(() => { thinkCaps.delete(model); return /qwen3|qwq|deepseek-r1|think/i.test(model); }));
  return thinkCaps.get(model);
}
/** Ollama options for a streamed reply. thinkMode is the Think select's value: auto, on or off. */
async function replyOptions(model, thinkMode, temperature, numPredict = REPLY_CAP) {
  const o = { temperature, num_ctx: +settings.num_ctx || 32768, num_predict: numPredict };
  if (thinkMode !== 'off' && await modelThinks(model))
    Object.assign(o, { temperature: Math.max(temperature, 0.6), top_p: 0.95, top_k: 20, presence_penalty: 1.5 });
  return o;
}
/** Returns a checker: true once the last 200 characters of the text have appeared 3 times (a model stuck in a loop).
 *  It only looks again after the text has grown by 256 characters, so it stays cheap on long replies. */
function loopCheck(tail = 200, times = 3) {
  let next = 1500;
  return text => {
    if (text.length < next) return false;
    next = text.length + 256;
    const end = text.slice(-tail);
    let n = 0;
    for (let i = text.indexOf(end); i >= 0; i = text.indexOf(end, i + 1)) if (++n >= times) return true;
    return false;
  };
}

// ==== Quit
// The app window has no Windows title bar, so Lumi can be quit from the page: the sidebar's Quit Lumi, or Esc when
// nothing else would use it. Quitting stops the server, and with it the Ollama, ComfyUI and training Lumi started.
async function quitLumi() {
  if (document.querySelector('.dlg-back')) return;
  const ok = await askConfirm('Anything still running stops too: replies, pictures and LoRA training.',
    { title: 'Quit Lumi?', ok: 'Quit Lumi', danger: true });
  if (!ok) return;
  try { await api('/api/quit', { json: {} }); } catch { /* already stopped */ }
  if (window.chrome?.webview) return window.chrome.webview.postMessage('close');
  document.body.innerHTML = '<main class="quit-done"><h1>Lumi has stopped</h1><p class="muted">You can close this window. To start Lumi again, open Lumi.exe.</p></main>';
  window.close();
}
$('#quitLumi').onclick = quitLumi;
// Esc asks to quit only when nothing else would use it. What is open is noted before any other Esc handler runs,
// because some close their thing without marking the key as used.
let escHadUse = false;
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') escHadUse = !!document.querySelector('.dlg-back, .menu:not([hidden]), #lightbox:not([hidden]), #cSlash:not([hidden])');
}, true);
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || escHadUse) return;
  const field = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (field) return field.blur();   // the first Esc leaves the field; the next one asks to quit
  e.preventDefault(); quitLumi();
});
