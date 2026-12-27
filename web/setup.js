/* Lumi, first-run setup: a short guide shown the first time Lumi opens, and again from Settings, Setup.
   Five steps: your name, a chat model (Ollama), pictures (ComfyUI, and how to fix it when nothing can check pictures), an optional
   step that opens the model guide, and an overview of the tabs. models.js (window.getModels) does the installing and downloading.
   Uses helpers from app.js: $, esc, api, LS, settings, models, visionModels, modelOption, svcState, refreshStatus,
   startService, fillModelSelects, fillSettingsForm, toast, comfy. */
'use strict';
(() => {

const TITLES = ['Welcome to Lumi', 'Chat model', 'Image model (optional)', 'More models (optional)', 'Overview'];
let step = 0, back = null, pick = '', checker = null, svcInfo = {};
// /api/config says Lumi checks pictures, and /api/safety says which checker it uses; without that, setup doesn't ask.
let allAges = false;
api('/api/config').then(c => c.all_ages ? api('/api/safety') : null).then(c => { if (!c || typeof c !== 'object' || !('nudenet' in c)) return; checker = c; allAges = true; }, () => {});

function open() {
  if (back) return;
  step = 0; pick = '';
  back = document.createElement('div');
  back.className = 'dlg-back';
  back.innerHTML = `<div class="dlg setup" role="dialog" aria-modal="true" aria-labelledby="setupT">
    <p class="setup-step muted small" id="setupStep"></p>
    <h2 class="dlg-title" id="setupT"></h2>
    <div class="get-jobs" data-get-jobs hidden></div>
    <div class="setup-body" id="setupBody"></div>
    <div class="dlg-btns setup-btns">
      <button type="button" class="btn ghost" data-su="skip">Skip setup</button>
      <span class="grow"></span>
      <button type="button" class="btn ghost" data-su="back">Back</button>
      <button type="button" class="btn primary" data-su="next">Next</button>
    </div></div>`;
  document.body.appendChild(back);
  back.addEventListener('click', onClick);
  back.addEventListener('keydown', onKey);
  back.addEventListener('change', e => { if (e.target.id === 'setupModel') pick = e.target.value; });
  render(true); getModels.drawJobs();
}
function close() {
  if (!back) return;
  back.remove(); back = null;
  if (!settings.setupDone) { settings.setupDone = true; LS.set('settings', settings); }
}

async function render(focus = false) {
  if (!back) return;
  $('#setupStep', back).textContent = `Step ${step + 1} of ${TITLES.length}`;
  $('#setupT', back).textContent = TITLES[step];
  $('[data-su="skip"]', back).hidden = step === TITLES.length - 1;
  $('[data-su="back"]', back).hidden = step === 0;
  $('[data-su="next"]', back).textContent = step === TITLES.length - 1 ? 'Start using Lumi' : 'Next';
  const body = $('#setupBody', back), s = step;
  // Steps 2 and 3 show what Lumi already knows straight away, then again once the checks answer (the picture
  // check can take a few seconds), so the box never shows the last step's text under the new title.
  const showChat = () => { body.innerHTML = chatHtml(); const sel = $('#setupModel', back); if (sel) sel.value = pick; };
  if (s === 0) body.innerHTML = welcomeHtml();
  else if (s === 1) { showChat(); svcInfo = await services(); if (!back || step !== s) return; showChat(); }
  else if (s === 2) {
    body.innerHTML = picturesHtml();
    svcInfo = await services(); if (allAges) checker = await api('/api/safety').catch(() => checker);
    if (!back || step !== s) return;
    body.innerHTML = picturesHtml();
  }
  else if (s === 3) body.innerHTML = bonusHtml();
  else body.innerHTML = doneHtml();
  if (!back) return;
  if (focus) ($('#setupName', back) || $('[data-su="next"]', back)).focus();
  else if (document.activeElement === document.body) $('[data-su="next"]', back).focus();   // the button that was pressed is gone
}
const services = async () => { await getModels.load().catch(() => {}); return api('/api/services').catch(() => ({})); };   // load() also looks for new installs

// ---- steps
function welcomeHtml() {
  return `<p>Lumi runs AI on this PC for chat, roleplay, images, coding and LoRA training.
      What you write and make stays on this PC.</p>
    <label for="setupName" class="mt-3 setup-label">Your name (optional)</label>
    <input id="setupName" class="input" maxlength="40" value="${esc(settings.you.name)}" placeholder="Your name" aria-describedby="setupNameHint">
    <p class="set-hint" id="setupNameHint">You can add a picture and more details later in Settings, under You.</p>`;
}
function status(kind, text) {   // a lamp and one line: kind = '' (off), 'working', 'done' or 'bad'
  return `<p class="setup-status"><span class="lamp ${kind}" aria-hidden="true"></span><span>${text}</span></p>`;
}
function chatHtml() {
  const st = svcState.ollama, info = svcInfo.ollama || {};
  let html = '<p>Chat, Roleplay and Code need a chat model. Ollama, a free program, runs it.</p>';
  if (st === 'online' && models.length) {
    const seeing = models.filter(m => visionModels.has(m)).length;
    if (!models.includes(pick)) pick = models.includes(LS.get('chatModel', '')) ? LS.get('chatModel', '') : models.find(m => visionModels.has(m)) || models[0];
    html += status('done', `Ollama is running with ${models.length} ${models.length === 1 ? 'model' : 'models'}${seeing ? `, ${seeing} of them can see pictures` : ''}.`)
      + `<label for="setupModel" class="mt-3 setup-label">Default chat model</label>
        <select id="setupModel" class="input">${models.map(modelOption).join('')}</select>
        <p class="set-hint">You can change the model at the top of any chat.</p>`;
  } else if (st === 'online') {
    html += status('', 'Ollama is running. No models are installed.')
      + `<p class="mt-2">Choose a model to download. You can continue the setup while it downloads.</p>${getModels.startersHtml()}`;
  } else if (st === 'unknown') {
    html += status('working', 'Checking Ollama…');
  } else if (st === 'starting' || info.state === 'starting') {
    html += status('working', 'Ollama is starting. This takes a few seconds.');
  } else if (info.state === 'missing') {
    html += status('bad', 'Ollama isn’t installed on this PC.')
      + getModels.installHtml('ollama');
  } else {
    html += status('bad', 'Ollama is installed but not running.')
      + '<div class="mt-2"><button type="button" class="btn" data-su="start-ollama">Start Ollama</button></div>';
  }
  return html + '<div class="mt-3"><button type="button" class="btn ghost" data-su="check">Check again</button></div>';
}
function picturesHtml() {
  const st = svcState.comfy, info = svcInfo.comfy || {};
  let html = '<p>The Images tab and character portraits need ComfyUI, a free program. Chat, Roleplay and Code work without it.</p>';
  if (st === 'online') {
    const n = (comfy.ckpts?.length || 0) + [...($('#qUnet')?.options || [])].filter(o => o.value).length;
    html += status('done', n ? `ComfyUI is running with ${n} image ${n === 1 ? 'model' : 'models'}. You can change the model on the Images tab, under Model.`
      : 'ComfyUI is running. No image models are installed. Choose one to download.') + (n ? '' : getModels.picturesHtml());
  } else if (st === 'unknown') {
    html += status('working', 'Checking ComfyUI…');
  } else if (st === 'starting' || info.state === 'starting') {
    html += status('working', 'ComfyUI is starting. This can take up to a minute.');
  } else if (info.state === 'missing') {
    html += status('', 'ComfyUI wasn’t found on this PC.')
      + getModels.installHtml('comfy');
  } else {
    html += status('bad', 'ComfyUI is installed but not running.')
      + '<div class="mt-2"><button type="button" class="btn" data-su="start-comfy">Start ComfyUI</button></div>';
  }
  if (!allAges) return html + '<div class="mt-3"><button type="button" class="btn ghost" data-su="check">Check again</button></div>';
  // Only when it stops pictures from showing: nothing to say while a checker works.
  if (!checker?.nudenet && !checker?.vision_model) html += '<h3 class="setup-sub">Showing pictures</h3>'
    + status('bad', 'Pictures stay hidden until Lumi can check them.')
    + `<p class="mt-2">Run this in PowerShell or Command Prompt, then restart Lumi:</p>
      <div class="row gap"><code>pip install nudenet</code><button type="button" class="btn tiny" data-copy="pip install nudenet">Copy</button></div>
      <p class="set-hint">Or install a chat model that can see pictures, such as gemma3.</p>`;
  return html + '<div class="mt-3"><button type="button" class="btn ghost" data-su="check">Check again</button></div>';
}
function bonusHtml() {
  return `<p>The model guide helps you find, add and compare models.</p>
    <dl class="setup-tour mt-3"><dt>Download</dt><dd>Search Hugging Face and see which sizes run on this PC.</dd>
      <dt>Import</dt><dd>Add models you already have.</dd>
      <dt>Compare</dt><dd>Learn what the terms in model names mean.</dd></dl>
    <div class="row gap mt-3 get-wrap"><button type="button" class="btn" data-get="guide" data-tab="chat">Open model guide</button>
      <button type="button" class="btn ghost" data-get="guide" data-tab="own">Import models</button></div>
    <p class="set-hint mt-3">You can open the guide later in Settings, under Models.</p>`;
}
function doneHtml() {
  const rows = [
    ['Chat', 'Chat with your models. Type /img and a description to make a picture.'],
    ['Roleplay', 'Chat with Lumi or with characters you create.'],
    ['Images', 'Create and edit pictures.'],
    ['Code', 'Work on files in a folder with a coding agent. It asks before making changes.'],
    ['LoRA', 'Train an image model on a character, an object or a style.'],
    ['Settings', 'Your profile, chat options, phone access and models.'],
  ];
  return `<dl class="setup-tour">${rows.map(([t, d]) => `<dt>${t}</dt><dd>${d}</dd>`).join('')}</dl>
    <p class="set-hint mt-2">You can run this setup again in Settings, under Setup.</p>`;
}

// ---- actions
function keep() {   // store what this step asked for before leaving it
  if (step === 0) {
    const n = $('#setupName', back)?.value.trim().slice(0, 40) ?? settings.you.name;
    if (n !== settings.you.name) { settings.you.name = n; LS.set('settings', settings); fillSettingsForm(); }
  }
  if (step === 1) {
    const sel = $('#setupModel', back);
    if (sel?.value) { pick = sel.value; LS.set('chatModel', pick); fillModelSelects(); }
  }
}
async function onClick(e) {
  if (e.target === back) return;
  const b = e.target.closest('button'); if (!b) return;
  if (getModels.press(b)) return;
  if (b.dataset.copy) {
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); }
    catch { toast('Couldn’t copy. Select the text and press Ctrl+C.', { kind: 'warn' }); }
    return;
  }
  const a = b.dataset.su; if (!a) return;
  if (a === 'skip') { keep(); close(); toast('You can run the setup again in Settings, under Setup.'); return; }
  if (a === 'back') { keep(); step--; return render(true); }
  if (a === 'next') { keep(); if (step === TITLES.length - 1) return close(); step++; return render(true); }
  if (a === 'check') { b.disabled = true; b.textContent = 'Checking…'; await refreshStatus(true); return render(); }
  if (a === 'start-ollama' || a === 'start-comfy') {
    b.disabled = true;
    await startService(a === 'start-ollama' ? 'ollama' : 'comfy');
    setTimeout(async () => { await refreshStatus(true); render(); }, 2500);
  }
}
function onKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); keep(); close(); toast('You can run the setup again in Settings, under Setup.'); return; }
  if (e.key === 'Enter' && e.target.id === 'setupName') { e.preventDefault(); $('[data-su="next"]', back).click(); return; }
  if (e.key === 'Tab') {   // keep focus inside the dialog
    const items = [...back.querySelectorAll('button:not([hidden]), input, select, a[href]')].filter(x => !x.disabled);
    const i = items.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
    else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
  }
}
// The model and service lines follow what Lumi learns in the background (a model finished downloading, a service came up).
const redraw = () => { if (back && (step === 1 || step === 2) && !back.contains(document.activeElement?.closest('select'))) render(); };
window.setupStatusChanged = redraw; getModels.changed(redraw);

$('#rerunSetup').onclick = open;
if (!settings.setupDone && !REMOTE) setTimeout(open, 400);   // it sets up the PC, so not on a phone
})();
