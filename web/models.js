/* The model guide: find a chat model on Hugging Face and download it, get image models, and open the folders for models
   you already have. Opens from the setup's bonus step, from Settings, Models, and from an empty chat without a model.
   The setup uses the same install buttons and downloads (window.getModels). Only on the PC: a phone can't install things there.
   The server side is getmodels.py. Uses from app.js: $, esc, api, toast, toastError, announce, svcState, models, refreshStatus,
   startService, REMOTE. */
'use strict';
(() => {
// Starter chat models from Ollama's own library, smallest first. vram: the graphics memory they run well in, in GB.
const STARTERS = [
  { name: 'gemma3:4b', size: 3.4e9, vram: 6, note: 'Small and fast. Can see pictures.' },
  { name: 'qwen3:8b', size: 5.2e9, vram: 8, note: 'Strong at code and reasoning. Can’t see pictures.' },
  { name: 'gemma3:12b', size: 8.2e9, vram: 12, note: 'Higher quality. Can see pictures.' },
];
const APPS = {
  ollama: { label: 'Ollama', page: 'https://ollama.com/download', licence: 'https://github.com/ollama/ollama/blob/main/LICENSE', need: 'about 4 GB' },
  comfy: { label: 'ComfyUI', page: 'https://www.comfy.org/download', licence: 'https://github.com/Comfy-Org/desktop/blob/main/LICENSE', need: 'about 5 GB, plus space for models' },
};
const TABS = [['chat', 'Chat'], ['pictures', 'Image'], ['own', 'Import']];
const HF_PICTURES = 'https://huggingface.co/models?pipeline_tag=text-to-image&library=diffusion-single-file&sort=downloads';

let st = null, back = null, tab = 'chat', timer = 0, was = null, onClose = null;
let words = '', kind = '', results = null, searching = false, problem = '', openRepo = '', more = false;
const sizes = {}, listeners = new Set();   // listeners are told when a job starts, ends or fails
const gb = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
const count = n => n >= 1e6 ? (n / 1e6).toFixed(1) + ' million' : n >= 1e4 ? Math.round(n / 1e3) + ' thousand' : String(n);
const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>`;
const lamp = (state, html) => `<p class="setup-status"><span class="lamp ${state}" aria-hidden="true"></span><span>${html}</span></p>`;
const job = id => st?.jobs.find(j => j.id === id);
const have = name => models.includes(name) || models.includes(name + ':latest');

// ---- talking to the server
async function load() { if (!REMOTE) take(await api('/api/getmodels')); return st; }
function take(next) {
  const before = st ? Object.fromEntries(st.jobs.map(j => [j.id, j.state])) : null;
  st = next;
  let changed = !before;
  for (const j of st.jobs) {
    if (before?.[j.id] === j.state) continue;
    changed = true;
    if (before?.[j.id] !== 'running') continue;
    if (j.state === 'done') finished(j);
    else if (j.state === 'error') announce(`${j.label}: ${j.error}`);
  }
  clearTimeout(timer);
  if (st.jobs.some(j => j.state === 'running')) timer = setTimeout(poll, 1000);
  drawJobs();
  if (changed) redraw();
}
function poll() { load().catch(() => { timer = setTimeout(poll, 4000); }); }
function redraw() { draw(); listeners.forEach(f => f()); }
async function finished(j) {
  toast(j.kind !== 'install' ? `${j.label} is ready to use.`
    : j.name === 'comfy' && !st.comfy ? 'Comfy Desktop is installed. Open it to finish ComfyUI.' : `${j.label} is installed.`, { kind: 'ok' });
  await refreshStatus(true);
  if (j.kind === 'install') setTimeout(() => refreshStatus(true).then(redraw), 4000);   // it takes a few seconds to start
  redraw();
}
async function act(body) {
  const j = await api('/api/getmodels/do', { json: body });
  take(j);
  return j;
}

// ---- pieces the setup uses too
/** Install Ollama or ComfyUI: a button, what it does, and the other way. */
function installHtml(name) {
  const a = APPS[name], j = job('install-' + name);
  const manual = `${link(a.page, `Download ${a.label}`)} from its website, then press Check again.`;
  if (j?.state === 'running') return lamp('working', esc(j.note)) + '<p class="set-hint">You can keep using Lumi. If Windows asks for permission, its window may be behind the taskbar icon.</p>';
  if (name === 'comfy' && (j?.state === 'done' || st?.comfy_app)) return lamp('', 'Comfy Desktop is installed. Finish the ComfyUI setup in it.')
    + `<ol class="get-how"><li>Open Comfy Desktop.</li><li>Keep the suggested settings and press Install.</li><li>When ComfyUI has opened, return here and press Check again.</li></ol>
      <div class="mt-2"><button type="button" class="btn" data-get="open_comfy">Open Comfy Desktop</button></div>`;
  const failed = j?.state === 'error' ? lamp('bad', esc(j.error)) : '';
  if (st?.winget === false) return failed + `<p class="mt-2">${manual}</p>`;
  return failed + `<div class="mt-2"><button type="button" class="btn" data-get="install" data-name="${name}">${failed ? 'Try again' : `Install ${a.label}`}</button></div>
    <p class="set-hint mt-2">Free. Needs ${a.need}. By installing, you accept ${link(a.licence, 'the licence')}.</p>
    <p class="set-hint">Manual install: ${manual}</p>`;
}
/** One model with its Download button. */
function getRow({ title, about, tag = false, id, done, attrs, off = false }) {
  const j = job(id), busy = j?.state === 'running', again = j && j.state !== 'done' && !busy;
  return `<li><div class="grow"><b>${esc(title)}</b>${tag ? '<span class="get-tag">Recommended</span>' : ''}<p class="set-hint">${about}</p>${j?.state === 'error' ? `<p class="set-hint err">${esc(j.error)}</p>` : ''}</div>
    ${done ? '<span class="set-hint get-have">Installed</span>' : `<button type="button" class="btn tiny" ${attrs} ${busy || off ? 'disabled' : ''} aria-label="Download ${esc(title)}">${busy ? 'Downloading…' : again ? 'Try again' : 'Download'}</button>`}</li>`;
}
function startersHtml() {
  const fits = STARTERS.filter(s => st?.pc.vram >= s.vram * .95e9), best = (fits.at(-1) || STARTERS[0]).name;
  return `<ul class="get-rows">${STARTERS.map(s => getRow({ title: s.name, about: `${gb(s.size)}. ${s.note}`, id: 'pull-' + s.name, done: have(s.name),
    tag: st && s.name === best, off: svcState.ollama !== 'online', attrs: `data-get="pull" data-name="${s.name}" data-size="${s.size}"` })).join('')}</ul>`;
}
function picturesHtml() {
  if (!st) return '';
  const best = [...st.pictures].reverse().find(p => p.suits) || st.pictures[0];
  return `<ul class="get-rows">${st.pictures.map(p => getRow({ title: p.name, about: `${gb(p.size)}. ${esc(p.note)} ${link(p.page, 'Details and licence')}`, id: 'picture-' + p.key, done: p.have,
    tag: p === best, off: !st.comfy, attrs: `data-get="picture" data-name="${p.key}"` })).join('')}</ul>`;
}
/** Everything being downloaded, with how far it is. Redrawn every second, apart from the rest. */
function jobsHtml() {
  return (st?.jobs || []).filter(j => j.kind !== 'install' && j.state === 'running').map(j => {
    const part = j.total ? Math.min(100, j.done / j.total * 100) : 0, far = !j.total ? '' : j.kind === 'add' ? `, ${Math.round(part)}%` : `, ${gb(j.done)} of ${gb(j.total)}`;
    return `<div class="get-job"><div class="row between"><b>${esc(j.label)}</b><button type="button" class="btn tiny" data-get="stop" data-id="${esc(j.id)}" aria-label="Stop ${esc(j.label)}">Stop</button></div>
      <div class="pbar" role="progressbar" aria-label="${esc(j.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(part)}"><div style="width:${part}%"></div></div>
      <span class="set-hint">${esc(j.note)}${far}</span></div>`;
  }).join('');
}
function drawJobs() {
  document.querySelectorAll('[data-get-jobs]').forEach(el => {
    const focus = el.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    el.innerHTML = jobsHtml(); el.hidden = !el.innerHTML;
    if (focus) (el.querySelector(`[data-id="${CSS.escape(focus)}"]`) || el.closest('.dlg')?.querySelector('.dlg-btns .btn'))?.focus();
  });
}
const FAILED = { folder: 'Couldn’t open the folder', install: 'Couldn’t start the install', add: 'Couldn’t add the file', open_comfy: 'Couldn’t open Comfy Desktop', stop: 'Couldn’t stop it' };
/** A click on any data-get button, here or in the setup. True when it was one. */
function press(b) {
  const a = b.dataset.get; if (!a) return false;
  if (a === 'guide') { open(b.dataset.tab); return true; }
  b.disabled = true;
  act({ action: a, name: b.dataset.name, id: b.dataset.id, size: b.dataset.size })
    .then(j => { if (j.opened) toast('Folder opened. Add your files, then press Check again in the model guide.'); })
    .catch(e => toastError(FAILED[a] || 'Couldn’t start the download', e))
    .finally(() => { if (b.isConnected && !['install', 'pull', 'picture', 'add'].includes(a)) b.disabled = false; else redraw(); });
  return true;
}

// ---- the guide
function pcLine() {
  const p = st.pc, card = p.vram >= 2e9;
  return `<p class="set-hint">This PC has ${card ? `${esc(p.gpu)} with ${Math.round(p.vram / 1.0737e9)} GB of graphics memory` : 'no separate graphics card (small models are recommended)'}${p.ram ? `, ${Math.round(p.ram / 1.0737e9)} GB of memory` : ''} and ${gb(p.free)} of free space.</p>`;
}
const FIT = { good: ['done', 'Runs well'], slow: ['working', 'Runs slowly'], no: ['bad', 'Too large for this PC'] };
function sizesHtml(repo) {
  const all = sizes[repo];
  if (!all) return lamp('working', 'Loading sizes…');
  if (all.error) return lamp('bad', esc(all.error));
  const i = all.findIndex(s => s.best), near = more ? all : all.filter((s, n) => i < 0 ? n < 3 : Math.abs(n - i) <= 1);
  return `<p class="set-hint">${i < 0 ? 'Every size is too large for this PC. Choose a smaller model.' : 'Larger files give better answers but need more memory.'}</p>
    <ul class="get-rows">${near.map(s => { const name = `hf.co/${repo}:${s.tag}`; return getRow({ title: s.tag, id: 'pull-' + name, done: have(name), about: `${gb(s.size)}. <span class="lamp ${FIT[s.fit][0]}" aria-hidden="true"></span> ${FIT[s.fit][1]}`,
      tag: s.best, off: svcState.ollama !== 'online', attrs: `data-get="pull" data-name="${esc(name)}" data-size="${s.size}"` }); }).join('')}</ul>
    ${near.length < all.length ? `<button type="button" class="btn tiny ghost mt-2" data-mg="more">Show all ${all.length} sizes</button>` : ''}`;
}
function resultsHtml() {
  if (searching) return lamp('working', 'Searching Hugging Face…');
  if (problem) return lamp('bad', esc(problem));
  if (!results) return '';
  if (!results.length) return lamp('', 'No results. Try a model family, such as gemma, qwen, llama or mistral.');
  return `<ul class="get-results" aria-label="Search results">${results.map(r => { const on = openRepo === r.id; return `<li>
    <div class="row between"><div class="grow"><b>${esc(r.name)}</b><p class="set-hint">By ${esc(r.maker)}. ${count(r.downloads)} downloads.${r.sees ? ' Can see pictures.' : ''}</p></div>
      <button type="button" class="btn tiny" data-mg="sizes" data-repo="${esc(r.id)}" aria-expanded="${on}" aria-label="${on ? 'Hide' : 'Choose'} a size of ${esc(r.name)}">${on ? 'Hide sizes' : 'Choose a size'}</button></div>
    ${on ? `<div class="get-sizes">${sizesHtml(r.id)}<p class="set-hint mt-2">${link('https://huggingface.co/' + r.id, 'View on Hugging Face')}${r.licence ? `. Licence: ${esc(r.licence)}` : ''}</p></div>` : ''}</li>`; }).join('')}</ul>`;
}
const pages = {
  chat() {
    return `${pcLine()}
      ${svcState.ollama === 'online' ? '' : st.ollama ? lamp('bad', 'Ollama isn’t running. Start it to download models.') + '<div class="mt-2"><button type="button" class="btn" data-mg="start">Start Ollama</button></div>'
        : '<h3 class="setup-sub">Install Ollama</h3><p>Ollama is required to run chat models.</p>' + installHtml('ollama')}
      <h3 class="setup-sub">Starter models</h3>${startersHtml()}
      <h3 class="setup-sub">Search Hugging Face</h3>
      <p class="set-hint">An online library of free AI models. Results are limited to chat models that work in Lumi.</p>
      <form class="get-search"><label for="mgWords" class="sr-only">Search words</label><input id="mgWords" class="input" maxlength="80" value="${esc(words)}" placeholder="e.g. gemma" autocomplete="off">
        <label for="mgKind" class="sr-only">Type of model</label><select id="mgKind" class="input"><option value="">Any chat model</option><option value="vision">Can see pictures</option><option value="code">Coding</option></select>
        <button type="submit" class="btn" ${searching ? 'disabled' : ''}>Search</button></form>
      <p class="set-hint">Leave empty to list the most downloaded. Searches are sent to huggingface.co.</p>
      <div role="status">${resultsHtml()}</div>
      <details class="set-fold"><summary>Understanding model names</summary>
        <p class="mt-2">Example: <b>gemma-3-12b-it-Q4_K_M</b></p>
        <dl class="setup-tour mt-2"><dt>gemma-3</dt><dd>Model family and version.</dd>
          <dt>12b</dt><dd>Model size, in billions of values. 1b to 4b is fast, 7b to 14b gives better answers, and 27b or more needs a high-end graphics card.</dd>
          <dt>it, instruct, chat</dt><dd>Made for chat. Avoid models marked “base”.</dd>
          <dt>Q4_K_M</dt><dd>Compression level. Q4_K_M is recommended. Q8 is larger with slightly better quality, and Q2 loses the most quality.</dd>
          <dt>GGUF</dt><dd>The file type Ollama uses. Search results only include this type.</dd></dl></details>`;
  },
  pictures() {
    const rows = [['checkpoints', 'Checkpoints', 'SD 1.5, SDXL and models based on them. Usually 2 to 7 GB.'],
      ['loras', 'LoRAs', 'Add a style or a character to a model. Usually under 1 GB.'],
      ['diffusion', 'Diffusion models', 'FLUX, Qwen Image and Z-Image. Each also needs a text encoder and a VAE.'],
      ['text', 'Text encoders', 'File names often include “clip”, “t5” or “qwen”.'],
      ['vae', 'VAEs', 'File names often include “vae” or “ae”.']];
    return `${st.comfy ? '' : '<h3 class="setup-sub">Install ComfyUI</h3><p>ComfyUI is required to make pictures.</p>' + installHtml('comfy')}
      <h3 class="setup-sub">Starter models</h3>${st.comfy ? '' : '<p class="set-hint">Available after ComfyUI is installed.</p>'}${picturesHtml()}
      <h3 class="setup-sub">Find more on Hugging Face</h3>
      <ol class="get-how"><li>Open ${link(HF_PICTURES, 'image models on Hugging Face')} and choose one with many downloads. Anyone can publish there.</li>
        <li>Check its licence. Some models require you to sign in and accept their terms.</li>
        <li>Open <b>Files and versions</b> and download the <b>.safetensors</b> file. Avoid .ckpt and .pt files, which can contain harmful programs.</li>
        <li>Move the file to the matching folder below, then press Check again.</li></ol>
      <h3 class="setup-sub">Model folders</h3>
      <ul class="get-rows">${rows.map(([k, t, d]) => `<li><div class="grow"><b>${t}</b><p class="set-hint">${d}</p></div><button type="button" class="btn tiny" data-get="folder" data-name="${k}" aria-label="Open the folder for ${t}" ${st.comfy ? '' : 'disabled'}>Open folder</button></li>`).join('')}</ul>`;
  },
  own() {
    const on = svcState.ollama === 'online', files = st.files.map(f => {
      const j = job('add-' + f.file), busy = j?.state === 'running', done = have(f.name);
      return `<li><div class="grow"><b>${esc(f.file)}</b><p class="set-hint">${gb(f.size)}${done ? `. Added as ${esc(f.name)}. You can delete this file, because Ollama keeps its own copy` : ''}.</p>${j?.state === 'error' ? `<p class="set-hint err">${esc(j.error)}</p>` : ''}</div>
        ${done ? '' : `<button type="button" class="btn tiny" data-get="add" data-name="${esc(f.file)}" ${busy || !on ? 'disabled' : ''} aria-label="Add ${esc(f.file)} to Lumi">${busy ? 'Adding…' : 'Add to Lumi'}</button>`}</li>`; }).join('');
    return `<h3 class="setup-sub">Chat models</h3>
      <ol class="get-how"><li>Open the folder and add your <b>.gguf</b> files.</li><li>Press Check again, then Add to Lumi next to each file.</li></ol>
      <div class="mt-2"><button type="button" class="btn" data-get="folder" data-name="chat">Open chat model folder</button></div>
      ${on ? '' : st.ollama ? lamp('bad', 'Ollama isn’t running. Start it to add files.') + '<div class="mt-2"><button type="button" class="btn tiny" data-mg="start">Start Ollama</button></div>'
        : lamp('bad', 'Ollama is required to add files.') + '<div class="mt-2"><button type="button" class="btn tiny" data-mg="tab" data-tab="chat">Install Ollama</button></div>'}
      ${files ? `<ul class="get-rows">${files}</ul>` : '<p class="set-hint mt-2">No model files in this folder.</p>'}
      <p class="set-hint mt-2">Models with several files, or with an “mmproj” file for pictures, need their own subfolder.</p>
      <h3 class="setup-sub">Image models and LoRAs</h3>
      ${st.comfy ? `<p>Add <b>.safetensors</b> files to these folders, then press Check again.</p>
        <div class="row gap mt-2 get-wrap"><button type="button" class="btn" data-get="folder" data-name="checkpoints">Open image model folder</button><button type="button" class="btn" data-get="folder" data-name="loras">Open LoRA folder</button></div>
        <p class="set-hint mt-2">For diffusion models, text encoders and VAEs, open the Image tab.</p>`
        : '<p>ComfyUI is required for image models.</p><div class="mt-2"><button type="button" class="btn" data-mg="tab" data-tab="pictures">Install ComfyUI</button></div>'}`;
  },
};
/** What finds the focused control again after a redraw. */
function selectorOf(el) {
  if (el.id) return '#' + el.id;
  if (el.matches('summary')) return 'summary';
  return Object.entries(el.dataset).filter(([k]) => ['get', 'mg', 'name', 'repo', 'tab', 'id'].includes(k)).map(([k, v]) => `[data-${k}="${CSS.escape(v)}"]`).join('');
}
function draw() {
  if (!back) return;
  const body = $('#mgBody', back), a = document.activeElement, inside = body.contains(a) && a !== body, find = inside ? selectorOf(a) : '';
  if ($('#mgWords', body)) { words = $('#mgWords', body).value; kind = $('#mgKind', body).value; }
  const unfolded = !!$('details[open]', body), caret = a.id === 'mgWords' ? a.selectionStart : null, y = body.scrollTop;
  body.innerHTML = st ? pages[tab]() : lamp('working', 'Checking this PC…');
  if ($('#mgKind', body)) $('#mgKind', body).value = kind;
  if (unfolded && $('details', body)) $('details', body).open = true;
  body.scrollTop = y;
  back.querySelectorAll('.seg [data-tab]').forEach(b => { const on = b.dataset.tab === tab; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on); });
  if (!inside) return;
  const el = find && $(find, body), to = el && !el.disabled ? el : $('#mgCheck', back);
  to.focus({ preventScroll: true });
  if (caret != null) to.setSelectionRange?.(caret, caret);
}
async function open(which = 'chat', then = null) {
  if (REMOTE || back) return;
  tab = TABS.some(t => t[0] === which) ? which : 'chat'; onClose = then; was = document.activeElement;
  back = document.createElement('div');
  back.className = 'dlg-back';
  back.innerHTML = `<div class="dlg setup guide" role="dialog" aria-modal="true" aria-labelledby="mgT">
    <h2 class="dlg-title" id="mgT" tabindex="-1">Model guide</h2>
    <div class="seg" role="group" aria-label="Parts of the guide">${TABS.map(([k, t]) => `<button type="button" data-mg="tab" data-tab="${k}">${t}</button>`).join('')}</div>
    <div class="get-jobs" data-get-jobs hidden></div>
    <div class="setup-body" id="mgBody"></div>
    <div class="dlg-btns setup-btns"><button type="button" class="btn ghost" id="mgCheck" data-mg="check">Check again</button><span class="grow"></span><button type="button" class="btn primary" data-mg="close">Done</button></div></div>`;
  document.body.append(back);
  back.addEventListener('click', onClick); back.addEventListener('keydown', onKey);
  back.addEventListener('submit', e => { e.preventDefault(); search(); });
  draw(); drawJobs(); $('#mgT', back).focus();
  try { await load(); } catch (e) { toastError('Couldn’t check this PC', e); }
  draw();
}
function close() {
  if (!back) return;
  back.remove(); back = null;
  if (was?.isConnected) was.focus({ preventScroll: true });
  const f = onClose; onClose = null; f?.();
}
async function search() {
  if (searching) return;
  words = $('#mgWords', back).value.trim(); kind = $('#mgKind', back).value;
  searching = true; problem = ''; openRepo = ''; draw();
  try { results = (await act({ action: 'search', words, kind })).results; } catch (e) { results = null; problem = e.message || String(e); }
  searching = false; draw();
}
async function showSizes(repo) {
  openRepo = openRepo === repo ? '' : repo; more = false;
  if (openRepo && !Array.isArray(sizes[repo])) delete sizes[repo];
  draw();
  if (!openRepo || sizes[repo]) return;
  try { sizes[repo] = (await act({ action: 'sizes', name: repo })).sizes; } catch (e) { sizes[repo] = { error: e.message || String(e) }; }
  draw();
}
async function onClick(e) {
  const b = e.target.closest('button'); if (!b || press(b)) return;
  const a = b.dataset.mg;
  if (a === 'close') close();
  else if (a === 'tab') { tab = b.dataset.tab; draw(); $('#mgBody', back).scrollTop = 0; if (!b.isConnected) $(`.seg [data-tab="${tab}"]`, back).focus(); }
  else if (a === 'sizes') showSizes(b.dataset.repo);
  else if (a === 'more') { more = true; draw(); }
  else if (a === 'start') { b.disabled = true; await startService('ollama'); setTimeout(async () => { await refreshStatus(true); draw(); }, 2500); }
  else if (a === 'check') {
    b.disabled = true; b.textContent = 'Checking…';
    try { await refreshStatus(true); await load(); announce('Checked'); } catch (err) { toastError('Couldn’t check', err); }
    b.disabled = false; b.textContent = 'Check again'; if (back) { draw(); b.focus(); }
  }
}
function onKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
  if (e.key !== 'Tab') return;
  const items = [...back.querySelectorAll('button, input, select, a[href], summary')].filter(x => !x.disabled && x.offsetParent);
  const i = items.indexOf(document.activeElement);
  if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
  else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
}

window.getModels = { load, open, press, installHtml, startersHtml, picturesHtml, drawJobs, changed: f => listeners.add(f) };

// ---- ways in
if (REMOTE) $('#modelsCard').hidden = true;   // these open windows and install programs on the PC
else {
  $('#modelsCard').addEventListener('click', e => { const b = e.target.closest('button'); if (b) press(b); });
  document.addEventListener('click', e => { if (e.target.closest('#messages [data-get="guide"]')) open('chat'); });
  load().catch(() => {});   // picks up a download that was already going before a reload
}
})();
