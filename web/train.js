/* Lumi, Train LoRA tab: a 5-step wizard around trainer.py.
   Uses helpers from app.js: $, $$, esc, api, LS, models, comfy, gallery, ollamaOnce, splitThink, generateImages,
   openLightbox, loadLoraList, studioLoras, imgLoras, showView, STUDIO_TOKEN, QWEN, BUILTIN. */
'use strict';
(() => {

let info = { engines: {}, job: null };
let proj = null;          // { name, meta, images: [{file, caption, size}] }
let step = 1;
let plan = null;
let poll = 0;
const dims = {};          // file -> [w, h]
const FAM = { sdxl: 'Illustrious / SDXL', qwen21: 'Qwen Image 2.1' };
const imgUrl = f => `/api/train/img/${encodeURIComponent(proj.name)}/${encodeURIComponent(f)}?t=${encodeURIComponent(STUDIO_TOKEN)}`;
const THUMB_W = 384;   // width of the small cached previews in grids; the lightbox still opens the full picture
const thumbUrl = f => imgUrl(f) + '&w=' + THUMB_W;
const thumbOf = u => u.startsWith('/files/') ? u + (u.includes('?') ? '&' : '?') + 'w=' + THUMB_W : u;
const post = (action, body = {}) => api('/api/train/do', { json: { action, ...body } });

// ==== Sidebar
async function refreshSide() {
  try { info = await api('/api/train/info'); } catch { return; }
  let ds = [];
  try { ds = (await api('/api/train/datasets')).datasets; } catch {}
  const running = info.job && ['starting', 'running', 'stopping'].includes(info.job.status) ? info.job : null;
  $('#trProjects').innerHTML = ds.map(d => `<div class="tr-item ${proj?.name === d.name ? 'active' : ''}" data-p="${esc(d.name)}">
      <span class="n">${esc(d.name)}</span>
      <small title="${running?.dataset === d.name ? 'Training now' : d.images + ' training images'}">${running?.dataset === d.name ? 'Training' : d.images + ' img'}</small>
      <span class="item-acts"><button data-p-ren="${esc(d.name)}" title="Rename project" aria-label="Rename project ${esc(d.name)}" data-asset="A017">Rename</button><button data-p-del="${esc(d.name)}" title="Delete project" aria-label="Delete project ${esc(d.name)}" data-asset="A018">Delete</button></span></div>`).join('') || '<div class="small muted">None yet.</div>';
  try {   // replace (not merge), so renamed/deleted LoRAs disappear
    const fresh = (await api('/api/train/loras')).loras || {};
    for (const k of Object.keys(studioLoras)) if (!(k in fresh)) delete studioLoras[k];
    Object.assign(studioLoras, fresh);
  } catch {}
  const ls = Object.values(studioLoras).sort((a, b) => b.created - a.created);
  $('#trLoras').innerHTML = ls.map(l => `<div class="tr-item" data-l="${esc(l.file)}" title="Click to use it in the Images tab">
      <span class="n">${esc(l.file.replace(/\.safetensors$/, ''))}<br><small>${esc(l.trigger || '')} · ${l.family === 'qwen21' ? 'Qwen' : 'SDXL'}</small></span>
      <span class="item-acts"><button data-l-ren="${esc(l.file)}" title="Rename LoRA" aria-label="Rename LoRA" data-asset="A017">Rename</button><button data-l-del="${esc(l.file)}" title="Delete LoRA" aria-label="Delete LoRA" data-asset="A018">Delete</button></span></div>`).join('')
    || '<div class="small muted">LoRAs you train will show up here.</div>';
  const e = info.engines || {};
  $('#trEngines').innerHTML = `SDXL trainer: ${e.onetrainer?.ready ? 'ready' : 'not installed'}<br>Qwen Image trainer: ${e.aitoolkit?.ready ? 'ready' : 'not installed'}`;
  $$('#trFamily .eng').forEach(el => {
    const ok = e[el.dataset.eng]?.ready;
    el.textContent = ok ? 'Ready' : 'Trainer not installed';
    el.style.color = ok ? 'var(--c-done)' : 'var(--c-wait)';
    el.closest('button').disabled = !ok;
  });
  if (running && !poll) startPolling();
}
$('#trProjects').onclick = async e => {
  const ren = e.target.closest('[data-p-ren]'), del = e.target.closest('[data-p-del]');
  if (ren) {
    const old = ren.dataset.pRen;
    const name = await askText('Rename project', old, { ok: 'Rename', message: 'Letters, numbers, - and _ only (no spaces).',
      validate: v => !/^[A-Za-z0-9_-]{1,48}$/.test(v) ? 'Use only letters, numbers, - and _ (no spaces, up to 48).' : '' });
    if (!name || name === old) return;
    try { await post('dataset_rename', { name: old, new: name }); } catch (err) { return toastError("Couldn't rename the project", err); }
    if (proj?.name === old) { proj.name = name; $('#trName').value = name; }
    refreshSide(); return;
  }
  if (del) {
    const name = del.dataset.pDel;
    let runs = [];
    try { runs = (await post('runs', { dataset: name })).runs; } catch {}
    const runSize = runs.reduce((t, r) => t + r.size + r.staged_size, 0);
    if (!await askConfirm('Its images and captions go to the Recycle Bin. LoRAs you kept from it stay in your loras folder.',
      { title: `Delete the project "${name}"?`, ok: 'Delete project', danger: true })) return;
    const withRuns = runs.length > 0 && await askConfirm(`They take up ${fmtSize(runSize)} and are erased, not sent to the Recycle Bin. If you keep them, you can still find them on disk later.`,
      { title: `Also delete its ${runs.length} training run${runs.length > 1 ? 's' : ''}?`, ok: 'Delete runs too', cancel: 'Keep the runs', danger: true });
    try {
      const { freed } = await post('dataset_delete', { name, with_runs: withRuns });
      if (proj?.name === name) { proj = null; $('#trWizard').hidden = true; $('#trEmpty').hidden = false; }
      refreshSide();
      toast(`Moved "${name}" to the Recycle Bin${freed ? ` and freed ${fmtSize(freed)} of runs` : ''}.`, { kind: 'ok' });
    } catch (err) { toastError("Couldn't delete the project", err); }
    return;
  }
  const it = e.target.closest('[data-p]'); if (it) openProject(it.dataset.p);
};
$('#trLoras').onclick = async e => {
  const ren = e.target.closest('[data-l-ren]'), del = e.target.closest('[data-l-del]');
  if (ren || del) {
    const file = (ren || del).dataset.lRen || (ren || del).dataset.lDel;
    const matchesFile = n => n.split(/[\/]/).pop() === file;
    if (ren) {
      const name = await askText('Rename LoRA file', file.replace(/\.safetensors$/, ''), { ok: 'Rename',
        validate: v => !/^[A-Za-z0-9_.-]{1,68}$/.test(v) ? 'Use only letters, numbers, dots, - and _ (no spaces).' : '' });
      if (!name || name + '.safetensors' === file) return;
      try {
        const entry = await post('lora_rename', { file, new: name });
        imgLoras.forEach(l => { if (matchesFile(l.name)) l.name = entry.file; });   // keep it selected in the Images tab
        LS.set('imgLoras', imgLoras);
      } catch (err) { return toastError("Couldn't rename the LoRA", err); }
    } else {
      if (!await askConfirm('The file moves from your loras folder to the Recycle Bin. Its training project and runs are not affected.',
        { title: `Delete the LoRA "${file}"?`, ok: 'Delete LoRA', danger: true })) return;
      try {
        await post('lora_delete', { file });
        const keep = imgLoras.filter(l => !matchesFile(l.name)); imgLoras.length = 0; imgLoras.push(...keep);
        LS.set('imgLoras', imgLoras);
      } catch (err) { return toastError("Couldn't delete the LoRA", err); }
    }
    await refreshSide(); loadLoraList(); return;
  }
  const it = e.target.closest('[data-l]'); if (!it) return;
  const comfyName = (window.allLorasList?.() || []).find(n => n.split(/[\\/]/).pop() === it.dataset.l) || it.dataset.l;
  if (!imgLoras.some(l => l.name === comfyName)) imgLoras.push({ name: comfyName, strength: 0.8 });
  LS.set('imgLoras', imgLoras);
  const fam = studioLoras[it.dataset.l]?.family;
  showView('image');
  if (fam === 'sdxl' && imgMode === 'edit') setImgMode('create');   // image editing only exists for Qwen
  if (fam && $('#wfSelect').value !== (fam === 'qwen21' ? QWEN : BUILTIN)) { $('#wfSelect').value = fam === 'qwen21' ? QWEN : BUILTIN; $('#wfSelect').onchange(); }
  loadLoraList();
};

// ==== Projects
function newProject() {
  proj = { name: '', meta: { kind: '', family: '', strength: 'balanced' }, images: [], isNew: true };
  $('#rvFocus').value = ''; $('#rvMin').value = ''; $('#rvMax').value = ''; $('#rvStatus').textContent = '';
  $('#trName').value = ''; $('#trTrigger').value = ''; $('#trClass').value = '';
  showWizard(); goStep(1);
}
$('#trNew').onclick = newProject;
$('#trStart').onclick = newProject;

async function openProject(name) {
  const d = await api('/api/train/dataset/' + encodeURIComponent(name));
  proj = { name, meta: d.meta || {}, images: d.images, rejected: d.rejected || [] };
  $('#rvFocus').value = ''; $('#rvMin').value = ''; $('#rvMax').value = ''; $('#rvStatus').textContent = '';   // per-project review settings
  $('#trName').value = name; $('#trTrigger').value = proj.meta.trigger || ''; $('#trClass').value = proj.meta.classword || '';
  showWizard();
  // jump to where the user left off
  const job = (await api('/api/train/jobs')).jobs.find(j => j.dataset === name);
  proj.job = job || null;
  const s = job ? 5 : !proj.images.length ? 2 : proj.images.some(i => !hasCaption(i)) ? 3 : 4;
  goStep(proj.meta.kind ? s : 1);
  refreshSide();
}
function showWizard() { $('#trEmpty').hidden = true; $('#trWizard').hidden = false; $('#trCancel').hidden = !proj?.isNew; }
$('#trCancel').onclick = () => { proj = null; $('#trWizard').hidden = true; $('#trEmpty').hidden = false; $('#trStart').focus(); };

async function saveMeta(extra = {}) {
  Object.assign(proj.meta, extra);
  if (proj.name) await post('dataset_meta', { name: proj.name, meta: proj.meta });
}

// ==== Stepper
function goStep(n) {
  step = n;
  $$('.tr-step').forEach(s => s.hidden = +s.dataset.step !== n);
  $$('#trSteps button').forEach(b => {
    const k = +b.dataset.s, locked = k > 1 && (!proj || proj.isNew || !proj.name);
    b.classList.toggle('active', k === n); b.classList.toggle('done', k < n);
    if (k === n) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    b.setAttribute('aria-disabled', locked ? 'true' : 'false');
    b.title = locked ? 'Finish step 1 first' : '';
  });
  ({ 1: renderStep1, 2: renderStep2, 3: renderStep3, 4: renderStep4, 5: renderStep5 })[n]();
  $('.tr-main').scrollTop = 0;
}
$('#trSteps').onclick = async e => {
  const b = e.target.closest('[data-s]'); if (!b || !proj) return;
  const n = +b.dataset.s;
  if (n > 1 && (proj.isNew || !proj.name)) return fieldError($('#trName'), 'Finish this first step (name and trigger word), then the other steps open up.');
  for (let k = step; k < n; k++) {
    if (k !== step) goStep(k);                 // show the step that needs attention
    if (!(await validate(k))) return;
  }
  goStep(n);
};
$('#trWizard').addEventListener('click', async e => {
  if (e.target.closest('[data-next]')) { if (await validate(step)) goStep(step + 1); }
  if (e.target.closest('[data-prev]')) goStep(step - 1);
});

// Show a problem right under the field it belongs to (and move focus there), instead of a pop-up.
function fieldError(el, msg) {
  if (!el) return toast(msg, { kind: 'warn' }), false;
  const holder = el.closest('div') || el.parentElement;
  let box = holder.querySelector(':scope > .field-err');
  if (!box) { box = document.createElement('div'); box.className = 'field-err'; box.id = 'fe' + Math.random().toString(36).slice(2, 8); box.setAttribute('role', 'alert'); holder.appendChild(box); }
  box.textContent = msg;
  el.setAttribute('aria-invalid', 'true'); el.setAttribute('aria-describedby', box.id);
  const clear = () => { box.remove(); el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); };
  el.addEventListener(el.matches('input, select, textarea') ? 'input' : 'click', clear, { once: true });
  el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  (el.matches('input, select, textarea, button') ? el : el.querySelector('button, input'))?.focus({ preventScroll: true });
  return false;
}
async function validate(s) {
  if (s === 1) {
    const m = proj.meta, name = $('#trName').value.trim(), trig = $('#trTrigger').value.trim(), cls = $('#trClass').value.trim();
    if (!m.kind) return fieldError($('#trKind'), 'Pick what you are teaching: a character, a style or an object.');
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) return fieldError($('#trName'), 'Give the project a name using letters, numbers, - or _ (no spaces).');
    if (!trig || /\s/.test(trig)) return fieldError($('#trTrigger'), `Pick a trigger word: one made-up word without spaces, for example "${suggestTrigger()}".`);
    if (m.kind !== 'style' && !cls) return fieldError($('#trClass'), 'Say what it is in a word or two (for example "cat", "woman", "red mug"). It helps the model a lot.');
    if (!m.family) return fieldError($('#trFamily'), 'Pick the image model to train for.');
    if (m.family === 'sdxl' && !$('#trModel').value) return fieldError($('#trModel'), 'Pick a base checkpoint.');
    if (proj.isNew) {
      let exists = false;
      try { exists = (await api('/api/train/datasets')).datasets.some(d => d.name === name); }
      catch (e) { return toastError("Couldn't check the project name", e), false; }
      if (exists) return fieldError($('#trName'), 'A project with that name already exists. Pick another name.');
    } else if (name !== proj.name) { $('#trName').value = proj.name; return fieldError($('#trName'), 'To rename a project, use Rename next to it in the list on the left.'); }
    proj.name = name; proj.isNew = false; $('#trCancel').hidden = true;   // saved now: leave it from the project list
    const extra = { trigger: trig, classword: cls };
    if (m.family === 'sdxl') extra.model = $('#trModel').value;
    else Object.assign(extra, { model: $('#qUnet').value, clip: $('#qClip').value, vae: $('#qVae').value });
    await saveMeta(extra);
    refreshSide();
    return true;
  }
  if (s === 2) {
    if (proj.images.length < 3) return fieldError($('#trDrop'), `Add at least 3 images (15–40 is best). You have ${proj.images.length}.`);
    if (proj.images.length < 10 && !await askConfirm('Results are usually better with 15–40 images.',
      { title: `Continue with only ${proj.images.length} images?`, ok: 'Continue anyway', cancel: 'Add more' })) return false;
    return true;
  }
  if (s === 3) {
    const missing = proj.images.filter(i => !hasCaption(i)).length;
    if (missing && !await askConfirm("They'll train with an empty caption, which usually works worse. Auto-caption can fill them in.",
      { title: `${missing} image${missing > 1 ? 's have' : ' has'} no caption`, ok: 'Continue anyway', cancel: 'Go back' })) return false;
    return true;
  }
  if (s === 4) { await saveMeta({ overrides: readOverrides() }); return true; }
  return true;
}

// ==== Step 1
function suggestTrigger() {
  const base = ($('#trName').value || $('#trClass').value || 'my').toLowerCase().replace(/[^a-z]/g, '').slice(0, 5) || 'my';
  return base + ['zx', 'qv', 'kx', 'vy'][Math.floor(Math.random() * 4)] + (proj?.meta.kind === 'style' ? 'style' : '');
}
$('#trSuggest').onclick = () => { $('#trTrigger').value = suggestTrigger(); };
$('#trKind').onclick = e => { const b = e.target.closest('[data-k]'); if (b) { proj.meta.kind = b.dataset.k; renderStep1(); } };
$('#trFamily').onclick = e => { const b = e.target.closest('[data-f]'); if (b && !b.disabled) { proj.meta.family = b.dataset.f; renderStep1(); } };
// Base checkpoints come from ComfyUI: refill the list whenever ComfyUI's lists reload, keeping the one picked.
window.comfyListsChanged = () => {
  if (!proj || $('#trModelBox').hidden) return;
  const cur = $('#trModel').value;
  renderStep1();
  if (cur && comfy.ckpts.includes(cur)) $('#trModel').value = cur;
};
function renderStep1() {
  const m = proj.meta;
  $$('#trKind button').forEach(b => b.classList.toggle('sel', b.dataset.k === m.kind));
  $$('#trFamily button').forEach(b => b.classList.toggle('sel', b.dataset.f === m.family));
  $('#trClassBox').hidden = m.kind === 'style';
  $('#trName').disabled = !proj.isNew;
  $('#trModelBox').hidden = m.family !== 'sdxl';
  const ck = comfy.ckpts || [];
  $('#trModel').innerHTML = ck.map(c => `<option>${esc(c)}</option>`).join('') || '<option value="">(no checkpoints found. Is ComfyUI running?)</option>';
  const want = m.model && ck.includes(m.model) ? m.model : ck.find(c => /illustrious/i.test(c)) || ck[0];
  if (want) $('#trModel').value = want;
  if (m.kind === 'style' && m.family === 'qwen21') $('#trModelBox').insertAdjacentHTML('afterend', '');
}

// ==== AI notes
// The small labels on thumbnails only fit a line, so the full AI note appears in a hover box (never cut off
// by the thumbnail) and in the picture viewer's side panel.
const VERDICT = { keep: 'Keep', maybe: 'Maybe', reject: 'Reject' };
function reviewNote(r) {
  return [`${VERDICT[r.verdict] || ''} · score ${r.score.toFixed(1)}/10 · rank #${r.rank}`,
    r.over ? 'Ranked past your maximum, so it would be set aside to stay in range.' : '',
    r.reason, r.issues?.length ? 'Issues: ' + r.issues.join(', ') : '',
    `Focus ${r.focus}/10${r.match != null ? ` · match ${r.match}/10` : ''} · quality ${r.quality}/10`].filter(Boolean).join('\n');
}
function reviewPanel(file) {
  const r = proj?.meta.review?.[file];
  if ((proj?.meta.refs || []).includes(file)) return "<div class=\"lb-ai\"><h4 data-asset=\"A033\">AI review</h4><div class=\"muted\">Starred reference image: the others are compared against it, so it isn't scored.</div></div>";
  if (!r) return '';
  const row = (k, v) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`;
  return `<div class="lb-ai"><h4 data-asset="A033">AI review</h4>
    <div class="row2">${row('Verdict', `<span class="vd-word ${r.verdict}">${VERDICT[r.verdict]}</span>`)}${row('Rank', `#${r.rank}`)}
      ${row('Score', `${r.score.toFixed(1)} / 10`)}${row('Focus', `${r.focus} / 10`)}
      ${r.match != null ? row('Match to starred', `${r.match} / 10`) : ''}${row('Quality', `${r.quality} / 10`)}</div>
    ${r.over ? '<div class="muted">Ranked past your maximum, so it would be set aside to stay in range.</div>' : ''}
    <div class="k">Comment</div><div class="txt">${esc(r.reason)}</div>
    ${r.issues?.length ? `<div class="k">Issues</div><div class="txt">${esc(r.issues.join(', '))}</div>` : ''}</div>`;
}
const judged = {};   // comparison label -> AI pick result, for the viewer
function judgeNote(r) {
  return `AI pick ${r.score.toFixed(1)} · style ${r.style} · prompt ${r.prompt} · copying ${r.copying} · quality ${r.quality}\n${r.reason}`;
}
function judgePanel(label) {
  const r = judged[label]; if (!r) return '';
  const row = (k, v) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`;
  return `<div class="lb-ai"><h4 data-asset="A033">AI pick: ${esc(label)}</h4>
    <div class="row2">${row('Score', `${r.score.toFixed(1)} / 10`)}${row('Style', `${r.style} / 10`)}
      ${row('Prompt', `${r.prompt} / 10`)}${row('Copying', `${r.copying} / 10`)}${row('Quality', `${r.quality} / 10`)}${r.best ? row('', '<span data-asset="A029">Best</span>') : ''}</div>
    <div class="k">Comment</div><div class="txt">${esc(r.reason)}</div></div>`;
}
// One floating note for every [data-note] element in the LoRA tab.
const hoverNote = document.createElement('div'); hoverNote.className = 'hover-note'; hoverNote.hidden = true; document.body.append(hoverNote);
document.addEventListener('mouseover', e => {
  const el = e.target.closest?.('[data-note]');
  if (!el) { hoverNote.hidden = true; return; }
  hoverNote.textContent = el.dataset.note; hoverNote.hidden = false;
  const r = el.getBoundingClientRect(), h = hoverNote.offsetHeight, w = hoverNote.offsetWidth;
  const top = r.bottom + 6 + h < innerHeight ? r.bottom + 6 : Math.max(6, r.top - 6 - h);
  hoverNote.style.top = top + 'px'; hoverNote.style.left = Math.max(6, Math.min(innerWidth - w - 6, r.left)) + 'px';
});
document.addEventListener('scroll', () => { hoverNote.hidden = true; }, true);

// ==== Step 2
function renderStep2() {
  $('#trGalleryPick').hidden = true;
  const n = proj.images.length, kind = proj.meta.kind;
  // The server reads each picture's real size from the file; that always wins over a measured preview.
  for (const i of proj.images) if (i.w) dims[i.file] = [i.w, i.h];
  const small = proj.images.filter(i => dims[i.file] && Math.min(...dims[i.file]) < 768).length;
  const sizes = {}; proj.images.forEach(i => { sizes[i.size] = (sizes[i.size] || 0) + 1; });
  const dupes = Object.values(sizes).filter(c => c > 1).reduce((a, c) => a + c - 1, 0);
  const tips = [
    [n >= 15 && n <= 40 ? 'ok' : n >= 8 ? 'warn' : 'bad', `${n} image${n === 1 ? '' : 's'}. Aim for 15–40`],
    ...(n ? [[small ? 'warn' : 'ok', small ? `${small} image(s) are smaller than 768 px. They may look blurry in results` : 'Image sizes look fine (no cropping needed, the trainer handles shapes)']] : []),
    ...(dupes ? [['warn', `${dupes} possible duplicate(s). Repeats make the LoRA copy them`]] : []),
    ...(() => {
      const bad = proj.images.filter(i => i.real && !SAFE_FORMATS.includes(i.real));
      if (!bad.length) return [];
      const kinds = [...new Set(bad.map(i => i.real.toUpperCase()))].join('/');
      return [['bad', `${bad.length} image(s) are really ${kinds} files inside (even if named .jpg). The trainers and the vision model may not read them. <button class="btn tiny primary" id="trFixFormats">Convert to real JPG</button>`]];
    })(),
    ['', kind === 'style' ? 'Style: use many <b>different subjects</b> (people, animals, objects, places) all in the same style.'
      : kind === 'character' ? 'Character: different <b>angles, outfits, expressions and backgrounds</b>. Mostly the subject, not crowds.'
      : 'Object: different <b>angles, lighting and surroundings</b>. The object should be clearly visible.'],
  ];
  $('#trTips').innerHTML = tips.map(([c, t]) => `<div class="${c}">${c === 'ok' ? 'OK: ' : c === 'warn' ? 'Check: ' : c === 'bad' ? 'Problem: ' : ''}${t}</div>`).join('');
  if ($('#trFixFormats')) $('#trFixFormats').onclick = convertBadFormats;
  $('#trClearAll').hidden = !proj.name || !(proj.images.length + (proj.rejected || []).length);
  const rv = proj.meta.review || {}, refs = proj.meta.refs || [];
  // After an AI review: starred references first, then best-ranked to worst, then any not reviewed.
  // While a review runs the grid keeps its order, so pictures don't jump around under the pointer.
  const group = i => refs.includes(i.file) ? 0 : rv[i.file]?.rank ? 1 : 2;
  const shown = reviewing ? proj.images : [...proj.images].sort((a, b) =>
    group(a) - group(b) || (group(a) === 1 ? rv[a.file].rank - rv[b.file].rank : 0));
  $('#trGrid').innerHTML = shown.map(i => {
    const d = dims[i.file], sm = d && Math.min(...d) < 768;
    const r = rv[i.file], isRef = refs.includes(i.file);
    const vd = isRef ? '<span class="vd keep" data-asset="A029">Reference</span>'
      : r ? `<span class="vd ${r.verdict}" data-note="${esc(reviewNote(r))}">${VERDICT[r.verdict]} ${r.score.toFixed(1)} · ${r.over ? 'over max · ' : ''}${esc(r.reason)}</span>`
      : i.real && !SAFE_FORMATS.includes(i.real) ? `<span class="flag" title="This file is really ${i.real.toUpperCase()} inside">${i.real.toUpperCase()} file</span>`
      : sm ? `<span class="flag">${d[0]}×${d[1]}</span>` : '';
    return `<div class="tr-thumb ${sm && !r ? 'warn' : ''} ${isRef ? 'ref' : ''} ${r && !isRef ? r.verdict : ''}" data-tf="${esc(i.file)}"><img loading="lazy" decoding="async" src="${thumbUrl(i.file)}" alt="${esc(i.file)}" data-f="${esc(i.file)}" data-full="${imgUrl(i.file)}">
      <button class="star ${isRef ? 'on' : ''}" data-star="${esc(i.file)}" aria-pressed="${isRef}" aria-label="Reference image: ${esc(i.file)}" title="${isRef ? 'Reference image (click to unmark)' : 'Mark as a reference: the look you want'}" data-asset="A029">${isRef ? 'Starred' : 'Star'}</button>
      ${vd}<button data-rm="${esc(i.file)}" aria-label="Remove ${esc(i.file)} from dataset" title="Remove from dataset" data-asset="A013">Remove</button></div>`;
  }).join('');
  renderReviewPanel();
  $$('#trGrid img').forEach(img => img.onload = () => {
    const f = img.dataset.f;
    // The grid shows 384px previews, so a measured size is only the real one when the preview is smaller
    // than that (previews are never enlarged). Otherwise wait for the server's size.
    if (!dims[f] && Math.max(img.naturalWidth, img.naturalHeight) < 384) { dims[f] = [img.naturalWidth, img.naturalHeight]; clearTimeout(renderStep2.t); renderStep2.t = setTimeout(() => step === 2 && renderStep2(), 300); }
  });
}
$('#trGrid').onclick = async e => {
  const st = e.target.closest('[data-star]');
  if (st) {
    // Only stars on pictures still in the project count (older versions left removed pictures starred).
    const refs = (proj.meta.refs || []).filter(x => proj.images.some(i => i.file === x)), f = st.dataset.star;
    if (refs.includes(f)) proj.meta.refs = refs.filter(x => x !== f);
    else if (refs.length >= 3) return toast('You can mark up to 3 reference images. Unmark one first.', { kind: 'warn' });
    else proj.meta.refs = [...refs, f];
    await saveMeta(); renderStep2(); return;
  }
  const rm = e.target.closest('[data-rm]');
  if (rm) {
    const f = rm.dataset.rm;
    await post('remove_image', { name: proj.name, file: f });
    proj.images = proj.images.filter(i => i.file !== f);
    if ((proj.meta.refs || []).includes(f)) { proj.meta.refs = proj.meta.refs.filter(x => x !== f); await saveMeta(); }   // a removed picture can't stay a starred reference
    renderStep2(); refreshSide(); return;
  }
  const img = e.target.closest('img[data-full]'); if (img) openLightbox(img.dataset.full, '', undefined, reviewPanel(img.dataset.f));
};
// Clear all images: for starting the picking over. The files are parked (not deleted) so Undo brings them back.
$('#trClearAll').onclick = async () => {
  const name = proj.name, n = proj.images.length, aside = (proj.rejected || []).length;
  const what = `${n} image${n === 1 ? '' : 's'}${aside ? ` and ${aside} set-aside one${aside === 1 ? '' : 's'}` : ''}`;
  if (!await askConfirm(`Their captions, starred references and AI review scores go too. You can undo this right after.`,
    { title: `Clear all ${what} from “${name}”?`, ok: 'Clear all', danger: true })) return;
  const before = { refs: proj.meta.refs, review: proj.meta.review };
  try { await post('clear_images', { name }); }
  catch (e) { return toastError("Couldn't clear the images", e); }
  await saveMeta({ refs: [], review: {} });
  await openProject(name); goStep(2);
  toast(`Cleared ${what}. The project is empty and ready for new pictures.`, { action: { label: 'Undo', fn: async () => {
    try { await post('undo_clear', { name }); }
    catch (e) { return toastError("Couldn't bring the images back", e); }
    if (proj?.name === name) { await saveMeta(before); await openProject(name); goStep(2); }
    toast(`${what[0].toUpperCase() + what.slice(1)} are back.`, { kind: 'ok' });
  } } });
};
const toB64 = blob => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });

// ==== AI review
// Every image gets its own request (no context limit): the vision model scores it on the user's focus,
// optionally against starred reference images, plus technical quality. Then all images are ranked and the
// "keep at least N" floor decides what may be set aside. Nothing is ever rejected below that number.
const REVIEW_FOCUS = {
  style: 'a consistent art style — rendering, line work, colour palette, shading and overall look',
  character: 'the subject shown clearly and consistently — face, features and defining details',
  object: 'the object shown clearly with accurate shape, materials and details',
};
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    focus: { type: 'integer', minimum: 1, maximum: 10 },
    match: { type: 'integer', minimum: 1, maximum: 10 },
    quality: { type: 'integer', minimum: 1, maximum: 10 },
    issues: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
  },
  required: ['focus', 'quality', 'issues', 'reason'],
};
const HARD_ISSUE = /watermark|signature|logo|text overlay|caption text|blurr?y|out of focus|low[- ]?res|pixelat|jpeg artifact|heavily compressed|cropped|cut off/i;
let reviewing = false;

function reviewSig() {   // reviews are only reused if the focus and references are unchanged
  return JSON.stringify([($('#rvFocus').value || '').trim(), [...(proj.meta.refs || [])].sort()]);
}
/** Any dataset image to a standard JPEG (≤ maxSide px) for the vision model.
 *  Ollama can't read some formats (notably AVIF, which web downloads often are even when named .jpg);
 *  the browser can, so it re-encodes them. Transparent areas become white instead of black. */
async function imageForModel(file, maxSide = 1024) {
  const img = new Image(); img.src = imgUrl(file);
  try { await img.decode(); }
  catch {
    const real = proj.images.find(i => i.file === file)?.real;
    throw new Error(`can't read "${file}"${real && real !== 'unknown' ? ` (it's really a ${real.toUpperCase()} file)` : ''}. Remove it or replace it with a JPG/PNG`);
  }
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.92).split(',')[1];
}
const shrinkForReview = file => imageForModel(file, 1024);
// "this model has no vision": the only error worth stopping a whole batch for
const NO_VISION = /does not support (images|vision)|multimodal|no vision|image input is not supported/i;
function reviewPrompt(focus, nRefs) {
  const m = proj.meta;
  return `You review candidate training images for an image-generation LoRA (${m.kind}${m.classword ? ': ' + m.classword : ''}).
The user cares most about: ${focus}
${nRefs ? `The first ${nRefs} image(s) are REFERENCES showing exactly the look the user wants. The LAST image is the CANDIDATE.` : 'You are shown one CANDIDATE image.'}
Score the CANDIDATE honestly, using the whole 1-10 scale (5 = average, 9-10 = excellent, 1-3 = poor):
- focus: how well the candidate shows what the user cares about — clear, detailed and representative of it.
${nRefs ? '- match: how closely the candidate matches the references on that focus (same look and quality level).\n' : ''}- quality: technical quality — sharpness, resolution, artifacts, compression, watermarks/text/logos, awkward cropping.
- issues: short concrete problems (e.g. "watermark bottom-right", "blurry face"); empty if none.
- reason: one short sentence explaining the scores, about the focus.
Judge only the candidate. Reply with JSON only.`;
}
function combine(r, hasRefs) {
  let s = hasRefs && r.match != null ? 0.45 * r.focus + 0.35 * r.match + 0.2 * r.quality : 0.7 * r.focus + 0.3 * r.quality;
  const hard = (r.issues || []).filter(x => HARD_ISSUE.test(x)).length;
  return Math.max(1, s - Math.min(2, hard));
}
const keepRange = () => {
  const min = Math.max(1, +$('#rvMin').value || 15);
  const max = Math.max(min, +$('#rvMax').value || Math.max(min, 20));
  return [min, max];
};
/** Rank everything and assign verdicts so the kept set lands in [min, max]:
 *  ranks 1..min are always kept (weak ones shown as "maybe"); min..max are kept unless they score badly;
 *  everything ranked past max is set aside. Starred references always stay and count toward both numbers. */
function assignVerdicts() {
  const rv = proj.meta.review || {}, refs = (proj.meta.refs || []).filter(f => proj.images.some(i => i.file === f));
  const [min, max] = keepRange();
  const ranked = proj.images.filter(i => rv[i.file] && !refs.includes(i.file)).map(i => i.file)
    .sort((a, b) => rv[b].score - rv[a].score);
  const protectedSlots = Math.max(0, min - refs.length), maxSlots = Math.max(0, max - refs.length);
  ranked.forEach((f, i) => {
    const s = rv[f].score;
    rv[f].over = i >= maxSlots;
    rv[f].verdict = i < protectedSlots ? (s >= 6.5 ? 'keep' : 'maybe')
      : i < maxSlots ? (s >= 7 ? 'keep' : s >= 5 ? 'maybe' : 'reject')
      : 'reject';
    rv[f].rank = i + 1;
  });
}
function renderReviewPanel() {
  const m = proj.meta;
  if (!$('#rvFocus').value) $('#rvFocus').value = m.focus || REVIEW_FOCUS[m.kind] || '';
  if (!$('#rvMin').value) $('#rvMin').value = m.keepMin || 15;
  if (!$('#rvMax').value) $('#rvMax').value = m.keepMax || Math.max(+$('#rvMin').value || 15, 20);
  const sel = $('#rvModel'), want = LS.get('capModel', '');
  if (!sel.options.length) {
    sel.innerHTML = models.map(modelOption).join('');
    sel.value = pickVisionModel(want);
  }
  const rv = m.review || {}, sig = reviewSig();
  const todo = proj.images.filter(i => !(m.refs || []).includes(i.file) && rv[i.file]?.sig !== sig).length;
  if (!reviewing) setLabel($('#rvRun'), todo ? `Review ${todo === proj.images.length ? 'all' : todo} image${todo === 1 ? '' : 's'}` : 'Review all again');
  const rej = proj.images.filter(i => rv[i.file]?.verdict === 'reject' && !(m.refs || []).includes(i.file));
  $('#rvApply').hidden = !rej.length || reviewing;
  $('#rvApply').textContent = `Set aside ${rej.length} rejected image${rej.length === 1 ? '' : 's'}`;
  $('#rvRestore').hidden = !(proj.rejected || []).length;
  $('#rvRestore').textContent = `Restore ${proj.rejected?.length || 0} set-aside image${proj.rejected?.length === 1 ? '' : 's'}`;
}

$('#rvRun').onclick = async () => {
  if (reviewing) { if (!tooSoonToStop('review')) reviewing = false; return; }
  const focus = $('#rvFocus').value.trim();
  if (!focus) return fieldError($('#rvFocus'), 'Say what matters most (for example "realistic skin texture"), so the review knows what to judge.');
  const model = $('#rvModel').value; LS.set('capModel', model);
  const min = Math.max(1, +$('#rvMin').value || 15);
  proj.meta.review = proj.meta.review || {};
  const refs = (proj.meta.refs || []).filter(f => proj.images.some(i => i.file === f));
  const sig = reviewSig();
  const all = $('#rvRun').textContent.startsWith('Review all again');
  const todo = proj.images.filter(i => !refs.includes(i.file) && (all || proj.meta.review[i.file]?.sig !== sig));
  if (!todo.length) return;
  reviewing = true; markStarted('review'); setLabel($('#rvRun'), 'Stop'); $('#rvApply').hidden = true;
  const status = $('#rvStatus'); const t0 = Date.now(); let n = 0, failed = 0; window.__reviewFails = [];
  try {
    const refB64 = await Promise.all(refs.map(shrinkForReview));
    for (const it of todo) {
      if (!reviewing) break;
      const cell = $(`.tr-thumb[data-tf="${CSS.escape(it.file)}"]`); cell?.classList.add('busy');
      const eta = n ? ` · about ${fmtDur((Date.now() - t0) / 1000 / n * (todo.length - n))} left` : ' · the first one loads the model';
      status.textContent = `Reviewing ${n + 1} / ${todo.length}${eta}`;
      try {
        const raw = await ollamaOnce(model, [
          { role: 'system', content: reviewPrompt(focus, refB64.length) },
          { role: 'user', content: refB64.length ? `References first, candidate last (${it.file}).` : `Candidate: ${it.file}`, images: [...refB64, await shrinkForReview(it.file)] },
        ], { temperature: 0.1, maxTokens: 220, format: REVIEW_SCHEMA });
        const r = JSON.parse(splitThink(raw).rest);
        // A reply without real scores must not turn into a made-up "5 / maybe": count it as not reviewed.
        const num = v => v != null && v !== '' && Number.isFinite(+v);
        if (!num(r?.focus) || !num(r?.quality)) throw new Error("the model's answer had no scores");
        const clamp = v => Math.max(1, Math.min(10, Math.round(+v || 5)));
        const res = { focus: clamp(r.focus), quality: clamp(r.quality), issues: (r.issues || []).slice(0, 4).map(String), reason: String(r.reason || '').slice(0, 160), sig };
        if (refB64.length) res.match = clamp(r.match);
        res.score = combine(res, refB64.length > 0);
        proj.meta.review[it.file] = res;
      } catch (e) {
        failed++;
        delete proj.meta.review[it.file];   // an old score for this image would no longer match what was asked
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Pick a model with vision.');
        (window.__reviewFails = window.__reviewFails || []).push(`${it.file}: ${e.message}`);
      }
      n++;
      assignVerdicts(); cell?.classList.remove('busy');
      if (n % 3 === 0 || n === todo.length) { await saveMeta({ focus, keepMin: keepRange()[0], keepMax: keepRange()[1] }); }
      renderStep2();
    }
    assignVerdicts();
    await saveMeta({ focus, keepMin: keepRange()[0], keepMax: keepRange()[1], review: proj.meta.review });
    const v = { keep: 0, maybe: 0, reject: 0 };
    proj.images.forEach(i => { const r = proj.meta.review[i.file]; if (r && !refs.includes(i.file)) v[r.verdict]++; });
    const done = n - failed;
    if (!done && failed) {
      status.innerHTML = `<span class="err" data-asset="A031">Problem: None of the ${failed} image${failed === 1 ? '' : 's'} could be reviewed. Try another vision model (it has to answer with scores).</span><br>${window.__reviewFails.slice(0, 3).map(esc).join('<br>')}`;
      return;
    }
    status.innerHTML = `${reviewing ? 'Reviewed' : 'Stopped after'} ${done} image${done === 1 ? '' : 's'} for “${esc(focus)}”: ` +
      `<b class="t-done">${v.keep} keep</b> · <b class="t-wait">${v.maybe} maybe</b> · <b class="t-danger">${v.reject} reject</b>` +
      (refs.length ? ` · ${refs.length} reference${refs.length > 1 ? 's' : ''}` : '') +
      `. Keeping ${Math.min(keepRange()[0], proj.images.length)}–${keepRange()[1]} images: the best ${Math.min(keepRange()[0], proj.images.length)} always stay, anything ranked past ${keepRange()[1]} is set aside.` +
      (failed ? `<br><span class="err" data-asset="A031">Problem: ${failed} couldn't be reviewed (they're kept and not ranked):</span> ${window.__reviewFails.map(esc).join('<br>')}` : '') +
      (proj.images.length < min ? ` <span class="t-wait">You have fewer than ${min} images, so nothing is rejected. Add more to choose from.</span>` : '') +
      '<br><span class="small">Hover an image for its scores and reason. Scores are the model\'s judgement. The final say is yours.</span>';
  } catch (e) {
    status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally {
    reviewing = false; $$('.tr-thumb.busy').forEach(c => c.classList.remove('busy')); renderStep2();
  }
};
for (const id of ['#rvMin', '#rvMax']) $(id).addEventListener('change', async () => {
  const [min, max] = keepRange();
  $('#rvMin').value = min; $('#rvMax').value = max;          // keep min <= max
  assignVerdicts(); await saveMeta({ keepMin: min, keepMax: max }); renderStep2();
});
$('#rvFocus').addEventListener('change', () => saveMeta({ focus: $('#rvFocus').value.trim() }).then(renderReviewPanel));
$('#rvApply').onclick = async () => {
  const rv = proj.meta.review || {};
  const files = proj.images.filter(i => rv[i.file]?.verdict === 'reject' && !(proj.meta.refs || []).includes(i.file)).map(i => i.file);
  if (!files.length) return;
  const left = proj.images.length - files.length;
  if (!await askConfirm(`${left} will remain. They're moved to a "_rejected" folder inside the project with their captions, not deleted. "Restore" brings them back.`,
    { title: `Set aside ${files.length} rejected image${files.length > 1 ? 's' : ''}?`, ok: 'Set them aside' })) return;
  try {
    await post('reject_images', { name: proj.name, files });
    proj.images = proj.images.filter(i => !files.includes(i.file));
    proj.rejected = [...new Set([...(proj.rejected || []), ...files])];
    renderStep2(); refreshSide();
  } catch (e) { toastError("Couldn't set the images aside", e); }
};
$('#rvRestore').onclick = async () => {
  try {
    await post('restore_rejected', { name: proj.name });
    const d = await api('/api/train/dataset/' + encodeURIComponent(proj.name));
    proj.images = d.images; proj.rejected = d.rejected || [];
    assignVerdicts(); renderStep2(); refreshSide();
  } catch (e) { toastError("Couldn't restore the images", e); }
};
// ---- image formats: the trainers and Ollama reliably read JPEG/PNG/WebP. Anything else (AVIF, often hiding
// behind a .jpg name, HEIC, GIF, BMP…) is re-encoded to a real JPEG in the browser.
const SAFE_FORMATS = ['jpeg', 'png', 'webp'];
async function sniffBlob(blob) {
  const h = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const s = (a, b) => String.fromCharCode(...h.slice(a, b));
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'jpeg';
  if (h[0] === 0x89 && s(1, 4) === 'PNG') return 'png';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'webp';
  if (s(0, 4) === 'GIF8') return 'gif';
  if (s(4, 8) === 'ftyp') return /^avi[fs]$/.test(s(8, 12)) ? 'avif' : 'heic';
  if (s(0, 2) === 'BM') return 'bmp';
  return 'unknown';
}
async function toRealJpeg(source) {   // Blob/File or URL to JPEG data URL at full size
  const blob = typeof source === 'string' ? await (await fetch(source)).blob() : source;
  let bmp;
  try { bmp = await createImageBitmap(blob); }
  catch { throw new Error("the browser can't open this format (HEIC isn't supported in Chrome, so export it as JPG first)"); }
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0);
  return c.toDataURL('image/jpeg', 0.95);
}

async function addFiles(files) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(avif|heic|heif|jpe?g|png|webp|gif|bmp)$/i.test(f.name));
  $('#trCount').textContent = '';
  let done = 0, converted = 0;
  const failed = [];
  for (const f of list) {
    $('#trCount').textContent = `Adding ${++done}/${list.length}…`;
    try {
      const real = await sniffBlob(f);
      let data, filename = f.name;
      if (SAFE_FORMATS.includes(real)) data = await toB64(f);
      else { data = await toRealJpeg(f); filename = f.name.replace(/\.[^.]+$/, '') + '.jpg'; converted++; }
      // A big batch can hit a brief connection hiccup: try the same image again a few times before giving up.
      let r;
      for (let attempt = 1; ; attempt++) {
        try { r = await post('add_image', { name: proj.name, filename, data }); break; }
        catch (e) {
          if (attempt >= 4 || !/reach the Lumi server/.test(e.message)) throw e;
          $('#trCount').textContent = `Adding ${done}/${list.length}… (connection hiccup, retrying)`;
          await new Promise(res => setTimeout(res, 800 * attempt));
        }
      }
      proj.images.push({ file: r.file, caption: '', size: f.size, real: SAFE_FORMATS.includes(real) ? real : 'jpeg' });
    } catch (e) {
      if (/out of date|reach the Lumi server/.test(e.message)) {   // server problem: stop, and say how far it got
        const added = done - 1 - failed.length;
        toastError('', new Error(`${e.message}\n${added} of ${list.length} images were added before this. Adding the same pictures again would make copies, so pick only the rest.`));
        break;
      }
      failed.push(`${f.name}: ${e.message}`);                                                          // bad file: skip it
    }
  }
  renderStep2(); refreshSide();
  $('#trCount').textContent = [converted && `${converted} converted to JPG`, failed.length && `${failed.length} skipped`].filter(Boolean).join(' · ');
  if (failed.length) toast(`${failed.length} image${failed.length > 1 ? 's' : ''} couldn't be added:\n${failed.slice(0, 6).join('\n')}${failed.length > 6 ? '\n…' : ''}`, { kind: 'error' });
}

async function convertBadFormats() {
  const bad = proj.images.filter(i => i.real && !SAFE_FORMATS.includes(i.real));
  const btn = $('#trFixFormats'); btn.disabled = true;
  const failed = [];
  for (const [k, it] of bad.entries()) {
    setLabel(btn, `Converting ${k + 1}/${bad.length}…`);
    try {
      const r = await post('replace_image', { name: proj.name, file: it.file, data: await toRealJpeg(imgUrl(it.file)) });
      it.real = r.real;
    } catch (e) { failed.push(`${it.file}: ${e.message}`); }
  }
  btn.disabled = false;
  renderStep2();
  if (failed.length) toast(`${failed.length} image${failed.length > 1 ? 's' : ''} couldn't be converted:\n${failed.slice(0, 6).join('\n')}${failed.length > 6 ? '\n…' : ''}`, { kind: 'error' });
}
window.trAddFiles = addFiles;   // files dropped anywhere on the LoRA tab (app.js)
$('#trAddFiles').onclick = () => $('#trFiles').click();
$('#trFiles').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
const drop = $('#trDrop');
drop.ondragover = e => { e.preventDefault(); drop.classList.add('drag'); };
drop.ondragleave = () => drop.classList.remove('drag');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('drag'); addFiles(e.dataTransfer.files); };

$('#trAddGallery').onclick = () => {
  const box = $('#trGalleryPick');
  if (!box.hidden) { box.hidden = true; return; }
  if (!gallery.length) return toast('Your gallery is empty. Make some images first, or add files.');
  box.innerHTML = `<div class="between mb-2 row gap"><b>Pick images from your gallery</b>
    <span><button class="btn tiny" id="gpAll">Select all</button> <button class="btn tiny primary" id="gpAdd">Add selected</button></span></div>
    <div class="tr-grid">${gallery.map(g => `<div class="tr-thumb" data-u="${esc(g.url)}"><img loading="lazy" decoding="async" src="${esc(thumbOf(g.url))}" alt=""></div>`).join('')}</div>`;
  box.hidden = false;
  box.querySelector('.tr-grid').onclick = e => { const t = e.target.closest('[data-u]'); if (t) t.classList.toggle('pick'); };
  $('#gpAll').onclick = () => $$('#trGalleryPick [data-u]').forEach(t => t.classList.add('pick'));
  $('#gpAdd').onclick = async () => {
    const urls = $$('#trGalleryPick .pick').map(t => t.dataset.u);
    box.hidden = true;
    const files = [];
    for (const u of urls) { const b = await (await fetch(u)).blob(); files.push(new File([b], 'gallery.png', { type: b.type || 'image/png' })); }
    addFiles(files);
  };
};

// ==== Step 3
/** A caption counts only if it says something beyond the trigger/class prefix: an empty reply saved as just
 *  "trigger, class," must still count as missing for "Auto-caption missing". */
function hasCaption(i, m = proj.meta) {
  const rest = (i.caption || '').toLowerCase()
    .replace(m.trigger ? m.trigger.toLowerCase() : '', '').replace(m.classword ? m.classword.toLowerCase() : '', '');
  return /[\p{L}\p{N}]{2,}/u.test(rest);
}
// Caption format depends on the model: Qwen Image reads natural language (its text encoder is a Qwen VL
// language model), while Illustrious/SDXL was trained on comma-separated tags.
const CAP_FORMAT = {
  qwen21: { how: 'as comma-separated phrases or tags, max 40 words', tokens: 160 },
  sdxl: { how: 'as comma-separated phrases or tags, max 40 words', tokens: 160 },
};
const CAP_SYS = {
  character: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific ${c}.
Write ONE caption for the image ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe: pose and action, clothing or accessories that could change, expression, camera framing (close-up, full body…), setting/background and lighting.
Do NOT describe the ${c}'s permanent identity (face shape, eye colour, fur or skin pattern, hair colour, body type) — the trigger word must learn those.
Output only the caption, nothing else.`,
  object: (t, c, f) => `You write training captions for an image-generation LoRA that learns one specific ${c}.
Write ONE caption ${f.how}. Start EXACTLY with "${t}, ${c}" and continue naturally from there.
Describe the viewing angle, what surrounds it, background, lighting and framing — NOT the ${c}'s own design details (shape, colours, logos, materials); the trigger word must learn those.
Output only the caption, nothing else.`,
  style: (t, c, f) => `You write training captions for an image-generation LoRA that learns an ART STYLE.
Write ONE caption ${f.how}. Start EXACTLY with "${t}," and continue naturally from there.
Describe only the CONTENT: the subject(s) and what they look like, what they are doing, the setting, composition and framing.
Do NOT mention the style, medium, colour palette, line work, shading, or words like "illustration", "drawing", "painting", "anime", "art", "style" — the trigger word must learn the style.
Output only the caption, nothing else.`,
};
function renderStep3() {
  const m = proj.meta;
  $('#trCapHelp').innerHTML = m.kind === 'style'
    ? `Captions describe <b>what's in</b> each picture, not the style, so the style gets attached to your trigger word <b>${esc(m.trigger)}</b>.`
    : `Captions start with <b>${esc(m.trigger)}, ${esc(m.classword)}</b> and describe everything that <i>changes</i> between pictures (pose, outfit, background), but not the ${esc(m.classword)}'s permanent look, so that gets attached to the trigger word.`;
  $('#trCapHelp').innerHTML += m.family === 'qwen21'
    ? ' <br>For Qwen Image, captions are written as <b>plain sentences</b>.'
    : ' <br>For SDXL / Illustrious, captions are written as short <b>comma-separated tags</b>.';
  const sel = $('#trCapModel'), want = LS.get('capModel', '');
  sel.innerHTML = models.map(modelOption).join('');
  sel.value = pickVisionModel(want);
  $('#trCaps').innerHTML = proj.images.map(i => `<div class="tr-cap" data-f="${esc(i.file)}">
      <img loading="lazy" decoding="async" src="${thumbUrl(i.file)}" data-full="${imgUrl(i.file)}" alt="${esc(i.file)}">
      <textarea class="input" placeholder="(no caption yet)" aria-label="Caption for ${esc(i.file)}">${esc(i.caption)}</textarea></div>`).join('');
}
$('#trCapModel').onchange = e => LS.set('capModel', e.target.value);
// When Lumi learns which models can see pictures, a menu still on its automatic choice moves to the first of them.
window.trVisionChanged = () => {
  if (models.includes(LS.get('capModel', ''))) return;
  for (const sel of [$('#trCapModel'), $('#rvModel')]) if (sel.options.length) sel.value = pickVisionModel('');
};
$('#trCaps').addEventListener('change', async e => {
  const row = e.target.closest('.tr-cap'); if (!row) return;
  const it = proj.images.find(i => i.file === row.dataset.f);
  it.caption = e.target.value.trim();
  await post('caption', { name: proj.name, file: it.file, caption: it.caption });
});
$('#trCaps').addEventListener('click', e => { if (e.target.matches('img[data-full]')) openLightbox(e.target.dataset.full, ''); });

let capping = false;
async function autoCaption(all) {
  if (capping) { if (!tooSoonToStop('caption')) capping = false; return; }
  const todo = proj.images.filter(i => all || !hasCaption(i));
  if (!todo.length) return toast('All images already have captions. Use "Rewrite all captions" to replace them.');
  if (all && !await askConfirm('Captions you wrote or edited yourself are replaced too.', { title: `Rewrite all ${todo.length} captions?`, ok: 'Rewrite all' })) return;
  const model = $('#trCapModel').value;
  const m = proj.meta, name = proj.name;   // the project this run belongs to, even if you open another one
  const fmt = CAP_FORMAT[m.family] || CAP_FORMAT.sdxl;
  const sys = CAP_SYS[m.kind](m.trigger, m.classword || '', fmt);
  capping = true; markStarted('caption');
  const btn = all ? $('#trRecap') : $('#trAutoCap'); const label = btn.textContent; setLabel(btn, 'Stop');
  let n = 0, done = 0, stoppedFor = '';
  const failed = [];
  try {
    for (const it of todo) {
      if (!capping) break;
      if (proj.name !== name) { stoppedFor = 'you opened another project'; break; }
      const row = $(`.tr-cap[data-f="${CSS.escape(it.file)}"]`);
      row?.classList.add('busy');
      $('#trCapStatus').textContent = `Captioning ${++n}/${todo.length}… (first one loads the model)${failed.length ? ` · ${failed.length} skipped` : ''}`;
      try {
        // Always send a re-encoded JPEG: works for every format the browser can open (AVIF included), and it's smaller.
        const b64 = await imageForModel(it.file, 1280);
        let cap = splitThink(await ollamaOnce(model, [{ role: 'system', content: sys }, { role: 'user', content: 'Caption this image.', images: [b64] }], { temperature: 0.3, maxTokens: fmt.tokens })).rest;
        cap = cap.replace(/^["'`\s]+|["'`\s]+$/g, '').replace(/^caption:\s*/i, '').replace(/\s*\n+\s*/g, ' ').trim();
        const prefix = m.kind === 'style' ? m.trigger : `${m.trigger}, ${m.classword}`;
        if (!cap.toLowerCase().startsWith(m.trigger.toLowerCase())) cap = `${prefix}, ${cap}`;
        if (!hasCaption({ caption: cap }, m)) throw new Error('the model gave an empty caption (try again, or pick another model)');
        // Save first, retrying once on a connection hiccup; only then count it as captioned.
        try { await post('caption', { name, file: it.file, caption: cap }); }
        catch { await new Promise(r => setTimeout(r, 800)); await post('caption', { name, file: it.file, caption: cap }); }
        it.caption = cap;
        const live = proj.name === name && proj.images.find(i => i.file === it.file);   // the project may have been reloaded
        if (live) live.caption = cap;
        if (row?.isConnected) row.querySelector('textarea').value = cap;
        done++;
      } catch (e) {
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Pick a model with vision.');
        failed.push(`${it.file}: ${e.message}`);       // one bad file doesn't stop the rest
      } finally { row?.classList.remove('busy'); }
    }
    $('#trCapStatus').innerHTML = (stoppedFor ? `Stopped because ${stoppedFor} (${done} captioned in “${esc(name)}”).`
      : capping ? `Captioned ${done} image(s). Read through them and fix anything wrong.` : `Stopped after ${n} (${done} captioned).`) +
      (failed.length ? `<br><span class="err" data-asset="A031">Problem: ${failed.length} skipped:</span> ${failed.map(esc).join('<br>')}` : '');
  } catch (e) {
    $('#trCapStatus').innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally { capping = false; setLabel(btn, label); $$('.tr-cap.busy').forEach(r => r.classList.remove('busy')); }
}
$('#trAutoCap').onclick = () => autoCaption(false);
$('#trRecap').onclick = () => autoCaption(true);

// ==== Step 4
$('#trStrength').onclick = async e => { const b = e.target.closest('[data-st]'); if (!b) return; proj.meta.strength = b.dataset.st; proj.meta.overrides = {}; await saveMeta(); renderStep4(); };
const fmtDur = s => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
function estimate(p, n) {
  if (proj.meta.family === 'sdxl') { const steps = Math.ceil(n / p.batch_size) * p.epochs; return [steps, steps * 1.9 * (p.batch_size / 2) + 60, steps * 2.4 + 120]; }
  // measured on a 16 GB card (low-VRAM mode): ~1.15 s/step at 512 px; 1024 px is roughly 3x slower
  const big = !Array.isArray(p.resolution) || Math.max(...p.resolution) >= 1024;
  return [p.steps, p.steps * (big ? 2.2 : 1.15) + 240, p.steps * (big ? 4 : 1.6) + 420];
}
async function renderStep4() {
  const m = proj.meta;
  $$('#trStrength button').forEach(b => b.classList.toggle('sel', b.dataset.st === (m.strength || 'balanced')));
  plan = await post('plan', { family: m.family, images: proj.images.length, strength: m.strength || 'balanced' });
  Object.assign(plan, m.overrides || {});
  const [steps, lo, hi] = estimate(plan, proj.images.length);
  const sd = m.family === 'sdxl';
  $('#trPlan').innerHTML = `Training <b>${esc(FAM[m.family])}</b> on <b>${proj.images.length}</b> images with trigger <b>${esc(m.trigger)}</b>.<br>
    ${sd ? `<b>${plan.epochs}</b> passes over your images (~${steps} steps), saving a version after each pass.`
         : `<b>${plan.steps}</b> steps, saving a version every <b>${plan.save_every}</b> steps.`}<br>
    Estimated time: <b>${fmtDur(lo)} – ${fmtDur(hi)}</b>${sd ? '' : ' (includes about 4 min to load Qwen and cache your images)'}.`;
  // Every setting the trainer accepts, with plain-language labels. kind: num | sel | chk | res
  const opt = (v, l) => `<option value="${v}">${l}</option>`;
  const F = sd ? [
    ['epochs', 'Passes (epochs)', 'num', 1],
    ['batch_size', 'Batch size', 'num', 1],
    ['learning_rate', 'Learning rate', 'num', 0.00001],
    ['rank', 'Rank (capacity)', 'num', 4],
    ['alpha', 'Alpha', 'num', 1],
    ['resolution', 'Resolution (px)', 'num', 64],
    ['precision', 'Precision', 'sel', [['bf16', 'bf16 (recommended)'], ['fp16', 'fp16'], ['fp32', 'fp32 (slow, more graphics memory)']]],
    ['optimizer', 'Optimizer', 'sel', [['adamw', 'AdamW'], ['adamw8bit', 'AdamW 8-bit (less graphics memory)'], ['adafactor', 'Adafactor'], ['prodigy', 'Prodigy (set LR to 1.0)']]],
    ['flip', 'Random flip: mirror images sometimes (avoid for text or one-sided details)', 'chk'],
    ['random_crop', 'Random crop: slight crop jitter for variety', 'chk'],
  ] : [
    ['steps', 'Steps', 'num', 50],
    ['save_every', 'Save every N steps', 'num', 50],
    ['learning_rate', 'Learning rate', 'num', 0.00001],
    ['rank', 'Rank (capacity)', 'num', 4],
    ['alpha', 'Alpha', 'num', 1],
    ['batch_size', 'Batch size (2+ needs more graphics memory)', 'num', 1],
    ['resolution', 'Largest training size: pictures keep their own shape and are never upscaled', 'res'],
    ['precision', 'Precision', 'sel', [['bf16', 'bf16 (recommended)'], ['fp16', 'fp16']]],
    ['optimizer', 'Optimizer', 'sel', [['adamw8bit', 'AdamW 8-bit (recommended, less graphics memory)'], ['adamw', 'AdamW'], ['adafactor', 'Adafactor'], ['prodigy', 'Prodigy (set LR to 1.0)']]],
    ['flip', 'Random flip: adds mirrored copies (avoid for text or one-sided details)', 'chk'],
    ['random_crop', 'Random crop: slight crop jitter for variety', 'chk'],
    ['low_vram', 'Low graphics memory mode (recommended on 16 GB or less)', 'chk'],
  ];
  const maxRes = Array.isArray(plan.resolution) ? Math.max(...plan.resolution) : +plan.resolution;
  $('#trAdvBody').innerHTML = F.map(([k, l, kind, x]) => {
    if (kind === 'chk') return `<div class="span-all checkline"><label><input type="checkbox" data-o="${k}" data-kind="chk" ${plan[k] ? 'checked' : ''}> ${l}</label></div>`;
    if (kind === 'sel') return `<div><label>${l}</label><select class="input" data-o="${k}" data-kind="sel">${x.map(([v, t]) => opt(v, t)).join('')}</select></div>`;
    if (kind === 'res') return `<div class="span-all"><label>${l}</label><select class="w-select input" data-o="${k}" data-kind="res">
      ${opt(512, '512 px (fastest)')}${opt(768, '768 px (faster, less graphics memory)')}${opt(1024, '1024 px (recommended)')}${opt(1280, '1280 px (more graphics memory, slower)')}</select></div>`;
    return `<div><label>${l}</label><input class="input" data-o="${k}" data-kind="num" type="number" step="${x}" value="${plan[k]}"></div>`;
  }).join('');
  $$('#trAdvBody select[data-o]').forEach(el => { el.value = el.dataset.kind === 'res' ? String([512, 768, 1024, 1280].find(r => r >= maxRes) || 1024) : plan[el.dataset.o]; });
}
$('#trAdvBody').addEventListener('change', async () => { await saveMeta({ overrides: readOverrides() }); renderStep4(); });
function readOverrides() {
  const o = {};
  $$('#trAdvBody [data-o]').forEach(el => {
    const k = el.dataset.o, kind = el.dataset.kind;
    if (kind === 'chk') o[k] = el.checked;
    else if (kind === 'sel') o[k] = el.value;
    else if (kind === 'res') o[k] = [512, 768, 1024, 1280].filter(r => r <= +el.value);   // buckets up to the chosen size
    else if (el.value !== '') o[k] = +el.value;
  });
  return o;
}

// ==== Step 5
async function renderStep5() {
  let job = info.job && info.job.dataset === proj.name ? info.job : proj.job;
  const active = job && ['starting', 'running', 'stopping'].includes(job.status);
  if (proj.trainAgain && !active) job = null;   // "Train again": show the Start screen instead of the last run's results
  $('#trReady').hidden = !!job && job.status !== 'error';
  $('#trRun').hidden = !active;
  $('#trDone').hidden = !(job && !active && job.checkpoints?.length);
  if (!job || job.status === 'error') {
    const m = proj.meta;
    if (!plan) plan = await post('plan', { family: m.family, images: proj.images.length, strength: m.strength || 'balanced' });
    $('#trSummary').innerHTML = `<b>${esc(proj.name)}</b> · ${esc(FAM[m.family])}${m.family === 'sdxl' ? ' · ' + esc(m.model || '') : ''}<br>
      ${proj.images.length} images · ${proj.images.filter(i => hasCaption(i)).length} captioned · trigger <b>${esc(m.trigger)}</b> · ${esc((m.strength || 'balanced').replace('_', ' '))}` +
      (job?.status === 'error' ? `<div class="mt-2 pre-wrap err" data-asset="A031">Problem: the last attempt failed: ${esc(job.error || '')}</div>` : '');
  }
  if (active) { renderRun(job); startPolling(); }
  else if (job && job.checkpoints?.length) renderDone(job);
  renderRuns(job);
}
$('#trGo').onclick = async () => {
  const m = proj.meta;
  const btn = $('#trGo'); btn.disabled = true; setLabel(btn, 'Starting…');
  try {
    const job = await post('start', { dataset: proj.name, family: m.family, model: m.model, clip: m.clip, vae: m.vae,
      strength: m.strength || 'balanced', overrides: m.overrides || {}, name: proj.name });
    info.job = job; proj.job = job; proj.trainAgain = false;
    LS.set('comfyHoldsGpu', false);
    renderStep5(); refreshSide();
  } catch (e) { toastError("Training couldn't start", e, () => $('#trGo').click()); }
  finally { btn.disabled = false; setLabel(btn, 'Start training'); }
};
// New run on the same images: go to Settings first so the changes are made there, then Start.
$('#trAgain').onclick = () => { proj.trainAgain = true; goStep(4); };

// ---- Runs of this project: show an older run, free its comparison copies, or delete it
const fmtSize = b => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB';
const runDate = id => { const m = id.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/); return m ? `${m[3]}/${m[2]} ${m[4]}:${m[5]}` : id; };
let runsCache = [];
async function renderRuns(shownJob) {
  const box = $('#trRuns');
  if (!proj?.name) { box.innerHTML = ''; return; }
  try { runsCache = (await post('runs', { dataset: proj.name })).runs; } catch { return; }
  if (!runsCache.length) { box.innerHTML = ''; return; }
  const total = runsCache.reduce((t, r) => t + r.size + r.staged_size, 0);
  box.innerHTML = `<h4>Runs of this project <span class="fw-normal muted">· ${fmtSize(total)} on disk</span></h4>
    <table><thead><tr><th>Started</th><th>Status</th><th>Versions</th><th>Kept</th><th>Size</th><th></th></tr></thead><tbody>
    ${runsCache.map(r => {
      const active = ['starting', 'running', 'stopping'].includes(r.status);
      return `<tr class="${shownJob?.id === r.id ? 'shown' : ''}">
        <td>${runDate(r.id)}</td>
        <td>${esc(r.status)}${r.settings?.epochs ? ` · ${r.settings.epochs} passes` : r.settings?.steps ? ` · ${r.settings.steps} steps` : ''}</td>
        <td>${r.checkpoints?.length || 0}</td>
        <td>${r.kept ? esc(r.kept) : '<span class="muted">None</span>'}</td>
        <td>${fmtSize(r.size)}${r.staged_size ? ` <span class="muted">+ ${fmtSize(r.staged_size)} copies</span>` : ''}</td>
        <td class="act">
          ${active ? '<span class="muted">training…</span>' : `
          ${shownJob?.id === r.id || !r.checkpoints?.length ? '' : `<button class="btn tiny" data-run-show="${r.id}">Show</button>`}
          ${r.staged_size ? `<button class="btn tiny" data-run-unstage="${r.id}" title="Delete the comparison copies only (Render comparison recreates them)">Free copies</button>` : ''}
          <button class="btn tiny danger" data-run-del="${r.id}" data-asset="A018">Delete run</button>`}
        </td></tr>`;
    }).join('')}</tbody></table>
    <div class="small mt-2 muted">Deleting a run removes all its versions and logs. LoRAs you already <b>kept</b> stay in your loras folder.</div>`;
}
$('#trRuns').addEventListener('click', async e => {
  const show = e.target.closest('[data-run-show]'), un = e.target.closest('[data-run-unstage]'), del = e.target.closest('[data-run-del]');
  if (show) {
    proj.job = runsCache.find(r => r.id === show.dataset.runShow); proj.trainAgain = false;
    if (info.job?.dataset === proj.name) info.job = proj.job;
    $('#trCmpGrid').dataset.job = ''; renderStep5(); $('#trDone').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } else if (un) {
    const r = runsCache.find(x => x.id === un.dataset.runUnstage);
    let msg;
    try { const { freed } = await post('unstage', { id: r.id }); msg = `Freed ${fmtSize(freed)} of comparison copies.`; } catch (err) { return toastError("Couldn't free the copies", err); }
    await renderStep5(); $('#trCmpStatus').textContent = msg;
  } else if (del) {
    const r = runsCache.find(x => x.id === del.dataset.runDel);
    if (!await askConfirm(`This permanently deletes its ${r.checkpoints?.length || 0} versions, logs and comparison copies (${fmtSize(r.size + r.staged_size)}). You won't be able to compare or continue it.\n\n` +
        (r.kept ? `Your kept LoRA "${r.kept}" is not deleted.` : 'No version of this run was kept.'),
        { title: `Delete the run from ${runDate(r.id)}?`, ok: 'Delete run', danger: true })) return;
    del.disabled = true; del.textContent = 'Deleting…';
    try {
      const { freed } = await post('delete_run', { id: r.id });
      if (proj.job?.id === r.id) proj.job = runsCache.find(x => x.id !== r.id) || null;
      if (info.job?.id === r.id) info.job = proj.job;
      $('#trCmpGrid').dataset.job = '';
      await renderStep5(); refreshSide();
      const note = `Deleted the run from ${runDate(r.id)}. Freed ${fmtSize(freed)}.`;
      $('#trDone').hidden ? toast(note, { kind: 'ok' }) : ($('#trCmpStatus').textContent = note);   // no results screen left? say it in a toast
    } catch (err) { toastError("Couldn't delete the run", err); renderStep5(); }
  }
});
$('#trStop').onclick = async () => {
  if (!await askConfirm('Versions saved so far are kept and can still be compared.', { title: 'Stop training?', ok: 'Stop training', cancel: 'Keep training', danger: true })) return;
  try { await post('stop'); } catch (e) { toastError("Couldn't stop training", e, () => $('#trStop').click()); }
};

// The end of a long training run is the biggest moment in Lumi: mark it (once) wherever you are.
let lastJob = { id: null, status: null };
function trainingMoment(j) {
  const active = ['starting', 'running', 'stopping'].includes(j.status);
  const wasActive = lastJob.id === j.id && ['starting', 'running', 'stopping'].includes(lastJob.status);
  lastJob = { id: j.id, status: j.status };
  if (active) {
    const pct = Math.round(j.progress?.pct || 0);
    setTitleNote('train', j.status === 'stopping' ? `Stopping ${j.name}…` : `${pct}% · Training ${j.name}`);
    return;
  }
  setTitleNote('train', null);
  if (!wasActive) return;
  const n = j.checkpoints?.length || 0;
  const compare = { label: 'Compare them', fn: () => { showView('train'); openProject(j.dataset); } };
  if (j.status === 'done') {
    toast(`${j.name} finished training. ${n} version${n === 1 ? ' is' : 's are'} ready to compare.`, { kind: 'ok', action: compare, timeout: 20000 });
    setAwayNote('trainDone', 'Training done');
  } else if (j.status === 'stopped') {
    toast(n ? `Training stopped. The ${n} version${n === 1 ? '' : 's'} saved so far ${n === 1 ? 'is' : 'are'} ready to compare.` : 'Training stopped before any version was saved.',
      { action: n ? compare : null });
  } else if (j.status === 'error') {
    toast(`Training ${j.name} stopped with a problem. Open the project to read the trainer output.`,
      { kind: 'error', action: { label: 'Open project', fn: () => { showView('train'); openProject(j.dataset); } } });
    setAwayNote('trainDone', 'Training stopped');
  }
}

function startPolling() {
  clearInterval(poll);
  poll = setInterval(async () => {
    try { info = await api('/api/train/info'); } catch { return; }
    const j = info.job;
    if (!j) return;
    trainingMoment(j);
    if (proj && j.dataset === proj.name) {
      proj.job = j;
      if (step === 5) { if (['starting', 'running', 'stopping'].includes(j.status)) renderRun(j); else renderStep5(); }
    }
    if (!['starting', 'running', 'stopping'].includes(j.status)) { clearInterval(poll); poll = 0; refreshSide(); }
  }, 2000);
}

function renderRun(j) {
  const p = j.progress || {};
  $('#trReady').hidden = true; $('#trRun').hidden = false; $('#trDone').hidden = true;
  $('#trRunTitle').textContent = j.status === 'stopping' ? 'Stopping…' : `Training ${j.name}…`;
  $('#trBar').style.width = (p.pct || 0) + '%';
  $('#trPhase').textContent = (p.phase || (j.status === 'starting' ? 'Starting the trainer…' : 'Working…')) +
    (p.total ? ` · step ${p.step || 0} / ${p.total}` : '') + (p.epochs ? ` · pass ${Math.min((p.epoch || 0) + 1, p.epochs)}/${p.epochs}` : '') +
    (p.loss != null ? ` · loss ${p.loss.toFixed(4)}` : '');
  $('#trEta').textContent = p.eta != null ? `about ${fmtDur(p.eta)} left` : '';
  $('#trCkpts').textContent = j.checkpoints?.length ? `${j.checkpoints.length} version(s) saved so far` : '';
  $('#trLog').textContent = (j.tail || []).join('\n');
  // loss chart
  const pts = p.losses || [], svg = $('#trLoss');
  if (pts.length > 1) {
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs) || 1, y0 = Math.min(...ys), y1 = Math.max(...ys);
    // smooth: moving average so beginners see the trend, not the noise
    const sm = ys.map((_, i) => { const w = ys.slice(Math.max(0, i - 8), i + 1); return w.reduce((a, b) => a + b, 0) / w.length; });
    const P = (x, y) => `${(600 * (x - x0) / Math.max(1, x1 - x0)).toFixed(1)},${(112 - 104 * (y - y0) / Math.max(1e-9, y1 - y0)).toFixed(1)}`;
    svg.innerHTML = `<polyline fill="none" stroke="var(--c-line)" stroke-width="1" points="${pts.map((q, i) => P(xs[i], ys[i])).join(' ')}"/>
      <polyline fill="none" stroke="var(--c-you)" stroke-width="2" points="${pts.map((q, i) => P(xs[i], sm[i])).join(' ')}"/>
      <text x="6" y="14" fill="var(--c-text-muted)" font-size="12">loss (lower = learning; it's noisy, so look at the trend)</text>`;
  } else svg.innerHTML = '<text x="6" y="16" fill="var(--c-text-muted)" font-size="12">The loss chart appears once training steps start…</text>';
}

// ---- compare & keep
// Short random test prompts: [sentence words, tags]. Qwen gets a plain sentence, SDXL/Illustrious gets tags;
// the trigger word always comes first.
// Short random test prompts, as ready-made scenes so subject and place always fit together:
// [sentence words, tags]. Qwen gets the plain sentence, SDXL/Illustrious the tags; the trigger word comes first.
const RP = {
  // style LoRAs: a whole scene (any subject, so you can see the style carry over)
  scenes: [['a fox curled up in a snowy forest', 'fox, snow, forest'], ['a young woman reading in a cozy cafe', '1girl, reading, cafe, indoors'],
    ['an old man feeding pigeons in a park', 'old man, pigeons, park'], ['a sleepy cat on a sunny windowsill', 'cat, sleeping, windowsill, sunlight'],
    ['a knight resting by a campfire at night', 'knight, armor, campfire, night'], ['a small dragon perched on a castle tower', 'dragon, castle, tower'],
    ['a friendly robot watering flowers in a garden', 'robot, watering can, garden, flowers'], ['a steaming bowl of ramen on a wooden counter', 'ramen, food, wooden counter, steam'],
    ['a lighthouse on a cliff at sunset', 'lighthouse, cliff, sunset, ocean'], ['a boy flying a kite on a windy beach', '1boy, kite, beach, wind'],
    ['a bunny in a field of flowers', 'rabbit, flower field'], ['a vintage car on a rainy city street at night', 'car, vintage, city street, rain, night'],
    ['a girl with an umbrella under cherry blossoms', '1girl, umbrella, cherry blossoms'], ['a cottage by a quiet lake in autumn', 'cottage, lake, autumn leaves']],
  // character LoRAs: pose + place pairs that make sense together
  doing: [['standing in a sunny park', 'standing, park, sunlight'], ['sitting on a bench in a park', 'sitting, bench, park'],
    ['waving on a busy city street', 'waving, city street'], ['walking along the beach', 'walking, beach'],
    ['reading a book in a library', 'reading, book, library'], ['smiling in a cozy cafe', 'smiling, cafe, indoors'],
    ['looking back on a snowy street', 'looking back, snow, street'], ['holding a cup of tea in a bedroom', 'holding cup, tea, bedroom, indoors'],
    ['relaxing in a flower field', 'sitting, flower field'], ['standing on a rooftop at night', 'standing, rooftop, night, city lights']],
  objPlaces: [['on a wooden table', 'on table, wooden table'], ['on a shelf', 'shelf'], ['in the grass', 'grass'],
    ['on a windowsill', 'windowsill'], ['in the snow', 'snow'], ['on a picnic blanket', 'picnic blanket']],
  shots: [['full body', 'full body'], ['close-up', 'close-up'], ['upper body', 'upper body']],
};
const pick = a => a[Math.floor(Math.random() * a.length)];
function randomTestPrompt() {
  const m = proj.meta, qwen = m.family === 'qwen21', cls = (m.classword || '').trim();
  const art = w => /^(a|an|the)\s/i.test(w) ? w : (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + w;
  let s, t;
  if (m.kind === 'style') {
    [s, t] = pick(RP.scenes);
  } else if (m.kind === 'object') {
    const pl = pick(RP.objPlaces);
    s = `${art(cls || 'object')} ${pl[0]}`; t = `${cls || 'object'}, ${pl[1]}, no humans`;
  } else {
    const [dg, sh] = [pick(RP.doing), pick(RP.shots)];
    s = `${art(cls || 'person')} ${dg[0]}, ${sh[0]}`; t = `${cls ? cls + ', ' : ''}${dg[1]}, ${sh[1]}`;
  }
  return (m.trigger ? `${m.trigger}, ` : '') + (qwen ? s : t);
}
$('#trCmpRandom').onclick = () => {
  const box = $('#trCmpPrompt'), before = box.value;
  box.value = randomTestPrompt(); box.dataset.for = proj.name;
  // A prompt you wrote yourself isn't lost to a stray click: offer it back.
  if (before.trim() && before !== box.dataset.prevRand)
    toast('Wrote a new random prompt. Undo brings yours back.', { action: { label: 'Undo', fn: () => { box.value = before; box.dataset.prevRand = ''; } } });
  box.dataset.prevRand = box.value;
};

function renderDone(j) {
  $('#trReady').hidden = true; $('#trRun').hidden = true; $('#trDone').hidden = false;
  const m = proj.meta;
  if (!$('#trCmpPrompt').value || $('#trCmpPrompt').dataset.for !== proj.name) {
    $('#trCmpPrompt').value = $('#trCmpPrompt').dataset.prevRand = randomTestPrompt();
    $('#trCmpPrompt').dataset.for = proj.name;
  }
  const kept = j.kept ? `<div class="tr-plan tr-kept" role="status">Saved as <b>${esc(j.kept)}</b>. Use it from the <b>LoRAs</b> box on the Images tab (trigger: <b>${esc(m.trigger)}</b>).</div>` : '';
  $('#trCmpStatus').innerHTML = (j.status === 'stopped' ? 'Training was stopped early. You can still compare the saved versions. ' : '') + '';
  const gridKey = j.id + ':' + j.checkpoints.map(c => c.label).join(',');
  if ($('#trCmpGrid').dataset.job !== gridKey) {
    $('#trCmpGrid').dataset.job = gridKey;
    $('#trJudgeOut').hidden = true;
    $('#trCmpGrid').innerHTML = kept + j.checkpoints.map(c => cellHtml(c.label, null)).join('');
  }
  // Continue training: Qwen (ai-toolkit) resumes from its last saved version, SDXL (OneTrainer) from its backup
  const box = $('#trContinue'), sel = $('#trMoreSteps');
  box.hidden = !['aitoolkit', 'onetrainer'].includes(j.engine);
  $('#trContinueRow').hidden = !j.can_continue;
  $('#trContinueOld').hidden = !!j.can_continue;
  if (!box.hidden && j.engine === 'onetrainer' && j.can_continue) {
    const done = j.status === 'stopped' ? (j.progress?.epoch ?? j.settings?.epochs ?? 0) : (j.settings?.epochs || 0);
    const spe = Math.ceil((j.images || 20) / (j.settings?.batch_size || 2));   // steps per pass
    const def = Math.max(2, Math.min(5, Math.round(done / 3)));
    sel.setAttribute('aria-label', 'How many more passes to train');
    sel.innerHTML = [1, 2, 3, 4, 5, 6, 8, 10].map(n => `<option value="${n}" ${n === def ? 'selected' : ''}>+${n} pass${n > 1 ? 'es' : ''}</option>`).join('');
    const upd = () => {
      const n = +sel.value, steps = n * spe;
      $('#trContinueInfo').textContent = `${done + n} passes total (about ${steps} more steps) · about ${fmtDur(steps * 1.9 + 90)} to ${fmtDur(steps * 2.4 + 150)}`;
      if (j.continued?.length) $('#trContinueInfo').textContent += ` · continued ${j.continued.length}× already`;
    };
    sel.onchange = upd; upd();
  } else if (!box.hidden && j.can_continue) {
    sel.setAttribute('aria-label', 'How many more steps to train');
    const total = j.total || j.settings?.steps || 600;
    const opts = [100, 200, 300, 400, 600].filter(n => n <= Math.max(600, total));
    const def = Math.max(100, Math.round(total / 3 / 100) * 100);
    $('#trMoreSteps').innerHTML = opts.map(n => `<option value="${n}" ${n === def ? 'selected' : ''}>+${n} steps</option>`).join('');
    const upd = () => {
      const n = +$('#trMoreSteps').value;
      $('#trContinueInfo').textContent = `${total + n} steps total · about ${fmtDur(n * 2.2 + 180)} to ${fmtDur(n * 4 + 300)}`;
    };
    $('#trMoreSteps').onchange = upd; upd();
    if (j.continued?.length) $('#trContinueInfo').textContent += ` · continued ${j.continued.length}× already`;
  }
}
$('#trContinueBtn').onclick = async () => {
  const j = proj?.job; if (!j) return;
  const n = +$('#trMoreSteps').value, sd = j.engine === 'onetrainer';
  const what = sd ? `${n} more pass${n > 1 ? 'es' : ''}` : `${n} more steps`;
  if (!await askConfirm('Your existing versions are kept, so you can still compare and pick any of them.', { title: `Train ${what}?`, ok: 'Continue training' })) return;
  const btn = $('#trContinueBtn'); btn.disabled = true;
  try {
    const job = await post('continue', sd ? { id: j.id, epochs: n } : { id: j.id, steps: n });
    info.job = job; proj.job = job; proj.trainAgain = false;
    LS.set('comfyHoldsGpu', false);
    renderStep5(); refreshSide();
  } catch (e) { toastError("Training couldn't continue", e); }
  finally { btn.disabled = false; }
};
const cellHtml = (label, url, keep = true) => `<div class="cell" data-c="${esc(label)}">${url ? `<img src="${esc(url)}" alt="${esc(label)}" data-full="${esc(url)}">` : '<div class="ph">not rendered yet</div>'}
  <div class="cb"><b>${esc(label)}</b>${keep && label !== 'no LoRA' ? `<button class="btn tiny" data-keep="${esc(label)}">Keep this one</button>` : ''}</div></div>`;

let comparing = false;
$('#trCompare').onclick = async () => {
  // While rendering, the button stops: cancels the picture ComfyUI is painting and skips the rest.
  if (comparing) { if (!tooSoonToStop('compare')) { comparing = false; cancelImage(); } return; }
  const j = proj.job; if (!j) return;
  const m = proj.meta, btn = $('#trCompare'), label = btn.textContent;
  const status = $('#trCmpStatus');
  comparing = true; markStarted('compare'); setLabel(btn, 'Stop');
  let made = 0;
  try {
    status.textContent = 'Preparing versions for ComfyUI…';
    const staged = await post('stage', { id: j.id });
    proj.job = Object.assign(j, staged);
    const base = m.family === 'sdxl'
      ? { wf: BUILTIN, ckpt: m.model, steps: 28, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras', negative: 'lowres, bad anatomy, blurry, watermark, text' }
      : { wf: QWEN, unet: m.model || $('#qUnet').value, clip: m.clip || $('#qClip').value, vae: m.vae || $('#qVae').value, steps: 25, cfg: 1, sampler: 'euler', scheduler: 'simple', negative: '' };
    const prompt = $('#trCmpPrompt').value.trim(), strength = +$('#trCmpStrength').value, seed = +$('#trCmpSeed').value || 42;
    const grid = $('#trCmpGrid');
    grid.dataset.prompt = prompt;   // AI pick judges against the prompt these pictures were made with
    const versions = [{ label: 'no LoRA' }, ...staged.checkpoints];
    grid.innerHTML = versions.map(v => cellHtml(v.label, null)).join('');
    for (const k in judged) delete judged[k];   // old AI pick results belong to the old pictures
    $('#trJudgeOut').hidden = true;   // old AI verdict no longer matches the new images
    let i = 0;
    for (const v of versions) {
      if (!comparing) break;
      status.textContent = `Rendering ${++i}/${versions.length} (${v.label})…`;
      const cell = grid.querySelector(`[data-c="${CSS.escape(v.label)}"]`);
      cell.querySelector('.ph').innerHTML = '<div><span class="lamp working" aria-hidden="true"></span>Rendering…</div>';
      try {
        const res = await generateImages({ ...base, prompt, seed, width: 1024, height: 1024, batch: 1, mode: 'create', noSave: true, unload: true,
          loras: v.comfy ? [{ name: v.comfy, strength, trigger: m.trigger }] : [] }, t => { if (!comparing) { cancelImage(); return; }   // Stop pressed before ComfyUI had the picture
            status.textContent = `Rendering ${i}/${versions.length} (${v.label}): ${t}`; });
        cell.outerHTML = cellHtml(v.label, res.images[0].url); made++;
      } catch (e) {
        cell.querySelector('.ph').innerHTML = !comparing ? 'stopped' : `<span class="pad-s err">${esc(e.message)}</span>`;
      }
    }
    if (!comparing) {
      grid.querySelectorAll('.ph').forEach(ph => { if (!ph.querySelector('.err')) ph.textContent = 'stopped'; });
      status.textContent = `Stopped after ${made} of ${versions.length}. Fix the prompt and press Render comparison again.`;
    } else status.textContent = 'Done. Click an image to view it large, then keep your favourite.';
  } catch (e) { status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`; }
  finally { comparing = false; setLabel(btn, label); }
};
// ---- AI pick: the vision model scores every rendered version against the training look and the test prompt.
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    style: { type: 'integer', minimum: 1, maximum: 10 },
    prompt: { type: 'integer', minimum: 1, maximum: 10 },
    copying: { type: 'integer', minimum: 1, maximum: 10 },
    quality: { type: 'integer', minimum: 1, maximum: 10 },
    reason: { type: 'string' },
  },
  required: ['style', 'prompt', 'copying', 'quality', 'reason'],
};
async function urlToJpeg(url, maxSide = 768) {
  const img = new Image(); img.src = url; await img.decode();
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9).split(',')[1];
}
function judgeRefs() {   // starred references if set, otherwise the best-reviewed (or first) training images
  const have = new Set(proj.images.map(i => i.file));
  const stars = (proj.meta.refs || []).filter(f => have.has(f));
  if (stars.length) return stars.slice(0, 3);
  const rv = proj.meta.review || {};
  return [...proj.images].sort((a, b) => (rv[b.file]?.score || 0) - (rv[a.file]?.score || 0)).slice(0, 2).map(i => i.file);
}
const judgeScore = r => 0.45 * r.style + 0.3 * r.prompt + 0.25 * r.quality - Math.max(0, r.copying - 6) * 0.6;
let judging = false;
$('#trJudge').onclick = async () => {
  if (judging) { if (!tooSoonToStop('judge')) judging = false; return; }
  const cells = [...$$('#trCmpGrid .cell')].map(c => ({ el: c, label: c.dataset.c, url: c.querySelector('img')?.getAttribute('src') })).filter(c => c.url);
  if (cells.length < 2) return toast('Render the comparison first. The AI judges the rendered images.');
  const m = proj.meta, refs = judgeRefs();
  if (!refs.length) return toast('This project has no training images to compare against.', { kind: 'warn' });
  const focus = (m.focus || REVIEW_FOCUS[m.kind] || 'the overall look').trim();
  // The prompt the rendered pictures were made with, even if the box has been edited since.
  const testPrompt = $('#trCmpGrid').dataset.prompt || $('#trCmpPrompt').value.trim();
  const edited = testPrompt !== $('#trCmpPrompt').value.trim();
  const model = $('#rvModel').value || pickVisionModel(LS.get('capModel', ''));
  const sys = `You judge test images from different training versions of a LoRA (an add-on that teaches an image model a ${m.kind}${m.classword ? ': ' + m.classword : ''}).
The first ${refs.length} image(s) are REFERENCES from the training set and show the target look. What matters most: ${focus}.
The LAST image is a TEST render made with this prompt: "${testPrompt}"
Score the TEST image honestly on a 1-10 scale (use the whole scale, 5 = average):
- style: how strongly it shows the references' look, judged on what matters most.
- prompt: how well it shows what the prompt asks for (subject, scene, details). A LoRA that just reproduces its training images scores low here.
- copying: how much it copies a reference itself (same character, outfit, pose or composition) instead of following the prompt. 1 = not at all, 10 = near copy.
- quality: technical quality — anatomy, hands, artifacts, noise, broken or melted details.
- reason: one short sentence about the most important difference you see.
Reply with JSON only.`;
  judging = true; markStarted('judge'); setLabel($('#trJudge'), 'Stop');
  // Progress goes on the status line above the pictures and the verdict below them, so the pictures never move.
  const out = $('#trJudgeOut'), status = $('#trCmpStatus'); out.hidden = true; out.textContent = '';
  // Every card gets its note's room now; the notes then fill in place instead of growing the cards one by one.
  for (const c of cells) { c.el.querySelector('.ai')?.remove(); c.el.insertAdjacentHTML('beforeend', '<div class="ai wait">Waiting for the AI check</div>'); }
  const results = [];
  for (const k in judged) delete judged[k];
  try {
    status.textContent = 'Preparing reference images…';
    const refB64 = await Promise.all(refs.map(f => imageForModel(f, 768)));
    for (const [i, c] of cells.entries()) {
      if (!judging) break;
      c.el.classList.add('busy');
      status.textContent = `Judging ${i + 1} of ${cells.length} (${c.label})…${i === 0 ? ' The first one loads the model.' : ''}`;
      try {
        const raw = await ollamaOnce(model, [
          { role: 'system', content: sys },
          { role: 'user', content: `References first, test render last (${c.label}).`, images: [...refB64, await urlToJpeg(c.url)] },
        ], { temperature: 0.1, maxTokens: 220, format: JUDGE_SCHEMA });
        const r = JSON.parse(splitThink(raw).rest);
        const k = v => Math.max(1, Math.min(10, Math.round(+v || 5)));
        const res = { label: c.label, style: k(r.style), prompt: k(r.prompt), copying: k(r.copying), quality: k(r.quality), reason: String(r.reason || '').slice(0, 160) };
        res.score = judgeScore(res);
        results.push(res);
        c.el.querySelector('.ai')?.remove();
        judged[c.label] = res;
        c.el.insertAdjacentHTML('beforeend', `<div class="ai" data-note="${esc(judgeNote(res))}"><b>AI ${res.score.toFixed(1)}</b> · style ${res.style} · prompt ${res.prompt} · copying ${res.copying} · quality ${res.quality}<br><span class="ai-reason">${esc(res.reason)}</span></div>`);
      } catch (e) {
        if (NO_VISION.test(e.message)) throw new Error(e.message + '. Pick a model with vision (AI review model, Images step).');
        c.el.querySelector('.ai')?.remove();
        c.el.insertAdjacentHTML('beforeend', `<div class="ai err">couldn't judge: ${esc(e.message)}</div>`);
      } finally { c.el.classList.remove('busy'); }
    }
    // ---- pick: best score among LoRA versions; on a near-tie prefer the earlier (less overfit) version
    const base = results.find(r => r.label === 'no LoRA');
    const vers = results.filter(r => r.label !== 'no LoRA');
    if (!vers.length) { status.textContent = 'No version could be judged. Check that your vision model is running in Ollama, then try again.'; return; }
    // Among versions within 0.25 of the top score: the stronger style wins, then the less copying one,
    // then the earlier one (later versions overfit more).
    const top = Math.max(...vers.map(r => r.score));
    const best = vers.filter(r => r.score >= top - 0.25)
      .sort((a, b) => (b.style - a.style) || (a.copying - b.copying) || 0)[0];
    $$('#trCmpGrid .cell').forEach(c => c.classList.toggle('best', c.dataset.c === best.label));
    if (judged[best.label]) judged[best.label].best = true;
    const copyStart = vers.find(r => r.copying >= 7);
    const weak = base && best.style - base.style < 2;
    status.innerHTML = `AI pick: <b>${esc(best.label)}</b>. Why it won is under the pictures.`;
    out.innerHTML = `<b data-asset="A033">AI pick: ${esc(best.label)}</b>. Style ${best.style}/10, follows the prompt ${best.prompt}/10, copying ${best.copying}/10, quality ${best.quality}/10. ${esc(best.reason)}` +
      (base ? `<br>Without the LoRA the style scores ${base.style}/10${weak ? '. <span class="t-wait">The LoRA barely changes the look. Try a later version, a higher strength, or train stronger.</span>' : ''}.` : '') +
      (copyStart ? `<br><span class="t-wait">From ${esc(copyStart.label)} on, versions start copying your training images (copying ${copyStart.copying}/10).</span>` : '') +
      `<br><span class="small muted">Judged against ${refs.length} ${(proj.meta.refs || []).length ? 'starred reference' : 'training'} image${refs.length > 1 ? 's' : ''} on “${esc(focus)}”${edited ? `, using the prompt these pictures were rendered with (“${esc(testPrompt)}”), not the edited one in the box. Render again to test the new prompt` : ''}. This is the model's opinion, so look at the images before keeping one.</span>`;
  } catch (e) {
    status.innerHTML = `<span class="err" data-asset="A031">Problem: ${esc(e.message)}</span>`;
  } finally {
    judging = false; setLabel($('#trJudge'), 'Let AI pick');
    $$('#trCmpGrid .ai.wait').forEach(n => n.textContent = 'Not checked');   // stopped early or failed
    out.hidden = !out.textContent.trim();
  }
};

$('#trCmpGrid').addEventListener('click', async e => {
  const img = e.target.closest('img[data-full]'); if (img) { const c = img.closest('[data-c]').dataset.c; return openLightbox(img.dataset.full, c, undefined, judgePanel(c)); }
  const k = e.target.closest('[data-keep]'); if (!k) return;
  const name = await askText('Name your LoRA', proj.name, { ok: 'Keep this one',
    message: `Saved to your loras folder as a .safetensors file (version: ${k.dataset.keep}).`,
    validate: v => !/^[A-Za-z0-9_.-]{1,68}$/.test(v) ? 'Use only letters, numbers, dots, - and _ (no spaces).' : '' });
  if (!name) return;
  try {
    const entry = await post('keep', { id: proj.job.id, label: k.dataset.keep, name });
    studioLoras[entry.file] = entry;
    proj.job.kept = entry.file;
    $('#trCmpStatus').innerHTML = `<span class="t-done">Saved as <b>${esc(entry.file)}</b>. It's now in the LoRAs box on the Images tab. The trigger word <b>${esc(entry.trigger)}</b> is added to prompts automatically.</span>`;
    loadLoraList(); await refreshSide();
    toast(`${entry.file.replace(/\.safetensors$/, '')} is saved. It's in the LoRAs box on the Images tab.`, { kind: 'ok', timeout: 12000,
      action: { label: 'Use it now', fn: () => $('#trLoras').querySelector(`[data-l="${CSS.escape(entry.file)}"]`)?.click() } });
  } catch (err) { toastError("Couldn't save the LoRA", err); }
});

// ==== Init
document.querySelector('[data-view=train]').addEventListener('click', () => refreshSide());
// Background tabs slow timers down a lot, so catch up as soon as the tab is visible again.
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !proj || step !== 5) return;
  try { info = await api('/api/train/info'); } catch { return; }
  if (info.job?.dataset === proj.name) proj.job = info.job;
  renderStep5(); refreshSide();
});
refreshSide();
})();
