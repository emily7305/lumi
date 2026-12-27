/* Lumi, Roleplay tab: characters, roleplay chats and their memory.
   Uses helpers from app.js: $, $$, esc, uid, api, LS, settings, models, modelOption, niceModel, renderMarkdown, splitThink,
   estimateTokens, fmtK, toast, toastError, askConfirm, askText, showMessage, ollamaOnce, freeComfyForChat, generateImages,
   readImageForm, refFromAppImage, comfy, workflows, QWEN, BUILTIN, MODEL_TYPES, sdxlCkpt, loraBase, loraNote, openLightbox, announce, flash, svcNote, svcDown, svcState,
   watchUserScroll, closeSidePanels, closeMenus, STUDIO_TOKEN, phoneWidth.

   How a character is played:
   - The system message is built only from the character's own fields (a labelled character sheet), plus this chat's
     starting situation and memory. There is no shared behaviour prompt: one line names who is who, the rest is the
     user's words. A short reminder of the Writing settings goes with the newest message (writingReminder). Lumi's fields are fixed in code below; custom characters come from the wizard.
   - Memory never rewrites the story. Recent messages go to the model word for word (as many as fit); older ones stay
     in the chat and reach the model through pinned moments (always, word for word), memory notes (short facts kept
     per chat, chosen by relevance when they don't all fit) and the current scene. Notes are written in the background
     from the messages since the last update, a few at a time, and can be edited by hand. */
'use strict';
(() => {

// ==== Constants
const LUMI_ID = 'lumi';
// Lumi's bundled portrait, shown until a picture made or uploaded in the app is picked as her portrait
const LUMI_PORTRAIT = 'assets/lumi-portrait.webp', LUMI_SQUARE = 'assets/lumi-portrait-square.webp';
const post = (action, body = {}) => api('/api/rp/do', { json: { action, ...body } });
const imgUrl = (pid, file, w) => `/api/rp/img/${encodeURIComponent(pid)}/${encodeURIComponent(file)}?t=${encodeURIComponent(STUDIO_TOKEN)}${w ? '&w=' + w : ''}`;
const CHOICES = window.CHARACTER_CHOICES;   // the lists in the character form: character-choices.js
const KINDS = { relationship: 'Between you', plot: 'Ongoing story', character: 'About them', user: 'About you', world: 'Places and things' };
const MSG_PAGE = 150;            // messages rendered at once; "Show earlier messages" adds more
const AUTO_AFTER = 8;            // new messages before memory notes are updated in the background
const DEFAULT_NEG = 'blurry, low quality, watermark, text, deformed, extra fingers, bad anatomy';

// Lumi: permanent, fixed in code. Only her pictures are stored on disk (personas/lumi.json).
const LUMI = Object.freeze({
  id: LUMI_ID, kind: 'lumi',
  look: {
    name: 'Lumi',
    age: '18',
    gender: 'Female',
    hair: 'Soft pink with a lavender sheen, very long, past her waist, loose and wavy, with two small ribbons tied in at the sides',
    eyes: 'Violet, catching the light like lamp glass',
    outfit: 'A light pink dress with short puffed sleeves and a ribbon at the waist, and a small brass lantern she always carries',
    description: 'Slender and petite, a little short, light on her feet. Fair skin with a faint warm glow in the dark. A young woman with a gentle, delicate face and a shy smile. She moves quietly, like she is used to walking where no one else does. Her lantern never goes out, and its light warms when she is happy.',
  },
  who: {
    tagline: 'A girl with a lantern, waiting at the edge of the unknown.',
    traits: ['Mysterious', 'Gentle', 'Curious', 'Playful', 'Shy', 'Kind'],
    traitsOwn: 'Soft-spoken, a little teasing once she trusts someone',
    backstory: `Past the last road, past the places that have names, there is the Hush: a dim, endless twilight of still water, drifting lights and paths that rearrange themselves when no one is looking. People only find it by getting lost.

Lumi has lived there for as long as she can remember, which is not very long. She woke one night at the edge of the water with her lantern already lit and no memory of who she was before, only her name. Since then she has walked the paths, keeping the small lamps of the Hush burning so the lost can find their way.

{{user}} is the first person in a long time to reach her. She is not sure yet whether they wandered in by chance, or whether the Hush brought them to her on purpose.`,
    speech: 'Soft, warm and a little dreamy. Short sentences, gentle questions, and a quiet sense of humour. She often speaks in hints rather than straight answers when something touches on the Hush or her past. She calls {{user}} by name once she learns it. She never uses emoji.',
    motivations: 'Keeping the lights burning, and finding out who she was before she woke in the Hush. For now, helping {{user}} find their way through it, and maybe learning why they ended up here.',
    fears: 'The lantern going out. Being forgotten. Being left alone again. Her secret: the lantern holds the only memory she has of her old life, and she is afraid to look at it.',
    likes: 'Quiet conversation, warm drinks, stories about the world outside, small shiny things, being called by her name. Dislikes total darkness, loud noises and people who blow out lamps.',
    relationship: 'Strangers at first. {{user}} has stumbled into the Hush and Lumi is the first person they meet. She is curious about them, a little wary, and slowly warms up the longer they stay.',
    examples: `{{char}}: *The lantern swings into view first, then the girl holding it. She tilts her head, studying you.* Oh. You're real. People don't usually make it this far.
{{char}}: *She smiles, just a little.* Don't look so worried. The paths only move when you're not watching them. So keep watching, okay?
{{char}}: Where is this? *She glances at the drifting lights.* Somewhere between where you were and where you're going. I call it the Hush.`,
  },
  setup: {
    person: 'third', detail: 'rich', length: 'medium',
    styleNotes: 'Keep the Hush dim, quiet and strange: drifting lights, still water, soft sounds. Let mysteries unfold slowly instead of explaining them all at once.',
    scenario: '{{user}} has lost their way and wandered into the Hush, a twilight place past the edge of the known world. A small warm light is moving toward them through the dark.',
    greeting: `*The dark here is not quite dark. Lights drift low over still water, and the path behind you is already gone.*

*Then a warmer light, swaying closer. A girl steps out of the dim holding a small brass lantern, her long pink hair catching its glow. She stops a few steps away and looks at you with soft violet eyes.*

Oh. You found your way in. *A small, curious smile.* Most people never do.

I'm Lumi. Are you lost, or did you come here on purpose?`,
    tags: ['mystery', 'fantasy', 'slow burn'],
  },
});

// ==== State
const rp = {
  loaded: false,
  stored: new Map(),       // persona id -> stored record (custom characters; Lumi's pictures)
  headers: [],             // chat headers from the server, newest first
  chats: new Map(),        // chat id -> full chat (loaded on demand)
  view: LS.get('rpView', { mode: 'char', id: LUMI_ID }),
  shownLimit: MSG_PAGE,
};
let abort = null, streamingId = null;
let memJob = null;         // { chatId, ctrl } while memory notes are being written
let stick = true;
const saveTimers = new Map();

const persona = id => id === LUMI_ID ? { ...LUMI, images: rp.stored.get(LUMI_ID)?.images || [], portrait: rp.stored.get(LUMI_ID)?.portrait || null } : rp.stored.get(id) || null;
const personas = () => [persona(LUMI_ID), ...[...rp.stored.values()].filter(p => p.id !== LUMI_ID).sort((a, b) => (a.look?.name || '').localeCompare(b.look?.name || ''))];
const nameOf = p => p?.look?.name || 'Character';
const userName = () => youName() || 'User';       // what the model calls you
const youLabel = () => youName() || 'You';         // what the page calls you
/** One Hair field now; characters made before it have colour, length and style apart. */
const hairOf = L => (L.hair || '').trim() || [L.hairColor, L.hairLength, L.hairStyle].filter(x => x && x.trim()).join(', ');
const fillNames = (t, char, user = userName()) => String(t || '').replace(/\{\{\s*char\s*\}\}/gi, char).replace(/\{\{\s*user\s*\}\}/gi, user);
const curChat = () => rp.view.mode === 'chat' ? rp.chats.get(rp.view.id) : null;
const textOf = m => m.role === 'assistant' ? splitThink(m.content || '').rest : (m.content || '');
const sendable = m => (m.role === 'user' || m.role === 'assistant') && textOf(m).trim() && !m.streaming;
const words = s => new Set(String(s || '').toLowerCase().match(/[\p{L}\p{N}']{4,}/gu) || []);

// ==== Data
async function load() {
  const s = await api('/api/rp/state');
  rp.stored = new Map((s.personas || []).map(p => [p.id, p]));
  rp.headers = s.chats || [];
  rp.loaded = true;
}
async function getChat(id) {
  if (rp.chats.has(id)) return rp.chats.get(id);
  const c = await api('/api/rp/chat/' + encodeURIComponent(id));
  normalizeChat(c);
  rp.chats.set(id, c);
  return c;
}
function normalizeChat(c) {
  c.messages ||= [];   // the server leaves out pictures nobody is drawing any more
  c.memory ||= {};
  c.memory.notes ||= [];
  c.memory.scene ||= '';
  if (c.memory.auto == null) c.memory.auto = settings.rp.autoMemory;
  return c;
}
/** Save soon (debounced): every edit, pin, note and finished reply ends up here. */
const saving = new Map();   // chat id -> the save under way
function saveChat(c, now = false, again = false) {
  c.updated = Date.now();
  clearTimeout(saveTimers.get(c.id));
  const run = async () => {
    saveTimers.delete(c.id);
    const before = saving.get(c.id);
    let done; saving.set(c.id, new Promise(res => { done = res; }));
    await before;   // one save at a time, each from the version the last one gave
    try {
      const sent = JSON.stringify(c), r = await post('chat_save', { chat: again ? { ...c, again: true } : c });
      c.rev = r.rev;
      if (r.copied) {   // both devices wrote something different: this one goes on as its own chat
        const old = c.id, title = c.title;
        c.id = r.copied.id; c.title = r.copied.title;
        rp.chats.delete(old); rp.chats.set(c.id, c);
        if (rp.view.id === old) { rp.view.id = c.id; LS.set('rpView', rp.view); }
        if (streamingId === old) streamingId = c.id;
        toast(`“${title}” was also changed on another device. Yours is kept as “${c.title}”.`, { kind: 'warn' });
        rp.headers = (await api('/api/rp/state')).chats || rp.headers;
      } else if (r.merged && JSON.stringify(c) === sent) {
        takeOver(c, r.merged); normalizeChat(c);
        if (curChat() === c && streamingId !== c.id) { renderChat(); renderMem(); }
      }
      const i = rp.headers.findIndex(h => h.id === c.id);
      if (i >= 0) rp.headers.splice(i, 1);
      rp.headers.unshift(r.header);
      renderSide();
    } catch (e) { toastError("Couldn't save the roleplay chat. Lumi tries again with your next change", e); }
    finally { done(); }
  };
  if (now) return run();
  saveTimers.set(c.id, setTimeout(run, 600));
}
// Leaving the page: send pending saves without waiting (the token rides in the URL, which /api accepts).
window.addEventListener('pagehide', () => {
  for (const [id, t] of saveTimers) {
    clearTimeout(t);
    const c = rp.chats.get(id);
    if (c) navigator.sendBeacon(`/api/rp/do?t=${encodeURIComponent(STUDIO_TOKEN)}&p=${PAGE_ID}`, new Blob([JSON.stringify({ action: 'chat_save', chat: c })], { type: 'application/json' }));
  }
});
async function savePersona(p) {
  const saved = await post('persona_save', { persona: p });
  rp.stored.set(saved.id, saved);
  return saved;
}

// ==== What the model reads
/** The character sheet: the character's own fields with labels, nothing else. Empty fields are left out. */
/** The words for a slider's position (-2 to 2). The middle says nothing. */
const sliderWord = (key, v) => ({ '-2': 0, '-1': 1, 1: 2, 2: 3 })[+v || 0] === undefined ? '' : CHOICES.sliders[key][{ '-2': 0, '-1': 1, 1: 2, 2: 3 }[+v]];
function sheet(p, user = userName()) {
  const L = p.look || {}, W = p.who || {}, S = p.setup || {};
  const name = nameOf(p);
  const f = v => fillNames(String(v).trim(), name, user);
  const line = (label, v) => v && String(v).trim() ? `${label}: ${f(v)}` : '';
  const block = (title, lines) => { const b = lines.filter(Boolean); return b.length ? `## ${title}\n${b.join('\n')}` : ''; };
  const hair = hairOf(L);
  const manner = Object.keys(CHOICES.sliders).map(k => sliderWord(k, k.split('.').reduce((a, x) => a?.[x], p)));
  const traits = [...manner, ...(W.traits || []), W.traitsOwn].filter(x => x && String(x).trim()).join(', ');
  const writing = [
    S.person === 'first' ? 'Point of view: first person' : S.person === 'third' ? 'Point of view: third person' : '',
    S.detail ? `Description: ${{ light: 'light, mostly dialogue', balanced: 'balanced', rich: 'rich, with senses, setting and inner thoughts' }[S.detail]}` : '',
    S.length ? `Reply length: ${{ short: 'short, a few lines', medium: 'one or two paragraphs', long: 'several paragraphs' }[S.length]}` : '',
    S.styleNotes ? f(S.styleNotes) : '',
  ];
  return [
    `You are ${name}, in a roleplay with ${user}.`,
    W.tagline ? f(W.tagline) : '',
    block('Appearance', [line('Age', L.age), line('Gender', L.gender), line('Ancestry', L.ancestry), line('Body', L.body), line('Height', L.height),
      line('Hair', hair), line('Eyes', L.eyes), line('Skin', L.skin), line('Usual outfit', L.outfit), line('Distinctive features', L.marks), L.description ? f(L.description) : '']),
    block(`About ${name}`, [line('Occupation', W.occupation), line('Personality', traits), W.backstory?.trim() ? `Background:\n${f(W.backstory)}` : '']),
    block(`How ${name} talks`, [line('Style', (W.speechStyle || []).join(', ')), W.speech?.trim() ? f(W.speech) : '']),
    block('Inner life', [line('Wants', W.motivations), line('Goals', W.goals), line('Fears and secrets', W.fears), line('Secrets', W.secrets), line('Likes and dislikes', W.likes), line('Dislikes', W.dislikes)]),
    block('Boundaries', [line('Preferences', W.preferences), line('Soft limits', W.softLimits), line('Hard limits', W.hardLimits)]),
    block(`${name} and ${user}`, [W.relationship?.trim() ? f(W.relationship) : '']),
    block(`About ${user}`, [settings.you.about?.trim() ? f(settings.you.about) : '']),
    block('Example dialogue', [W.examples?.trim() ? f(W.examples) : '']),
    block('Writing', writing),
  ].filter(Boolean).join('\n\n');
}

/** The Writing settings again, beside the newest message. A model copies the replies it has just read, so without this
 *  short replies lead to shorter ones, and in the end to empty ones. It is only sent, never saved in the chat. */
function writingReminder(p) {
  const S = p.setup || {}, name = nameOf(p);
  const length = { short: 'a few lines', medium: 'one or two full paragraphs, even if earlier replies were shorter',
    long: 'several full paragraphs, even if earlier replies were shorter' }[S.length];
  const plain = /\b(no|not|without|never|avoid|don['’]t)\b[^.\n]{0,30}\b(italics?|asterisks?)\b/i.test(S.styleNotes || '');   // the character's own style notes ask for no italics
  return `[Writing reminder, not part of the story: write ${name}'s next reply${length ? ` in ${length}` : ''}`
    + `${{ first: ', in first person', third: ', in third person' }[S.person] || ''}.`
    + (plain ? '' : ' Put actions and descriptions in *italics* between asterisks, and spoken words outside them.')
    + ` Follow the Writing section. Keep the story's language, and don't mention this reminder.]`;
}

/** Everything sent before the next reply, sized to the context window. Cheap: no model call, nothing rewritten. */
function buildContext(c) {
  const p = persona(c.personaId) || persona(LUMI_ID);
  const name = nameOf(p), user = userName();
  const max = +settings.num_ctx || 32768;
  const ratio = c.ratio || 1;
  const est = s => Math.ceil(estimateTokens(s) * ratio) + 4;
  const reserve = Math.min(Math.floor(max / 3), (settings.rp.maxReply || 1024) + 256);
  const base = sheet(p, user) + (c.scenario?.trim() ? `\n\n## Scenario\n${fillNames(c.scenario.trim(), name, user)}` : '');
  const scene = c.memory.scene?.trim() ? `## Current scene\n${c.memory.scene.trim()}` : '';
  const msgs = c.messages.filter(sendable);
  const recent = msgs.slice(-6).map(textOf).join('\n');

  // memory notes: all of them when they fit the memory share, otherwise the most relevant ones
  const memBudget = Math.floor(max * (settings.rp.memPct || 20) / 100) - est(scene);
  const notes = c.memory.notes.filter(n => n.text?.trim());
  const noteLine = n => `- (${KINDS[n.kind] || 'Note'}) ${n.text.trim()}`;
  let chosen = notes;
  if (notes.reduce((t, n) => t + est(noteLine(n)), 0) > memBudget) {
    const rw = words(recent);
    const score = (n, i) => (n.keep ? 1000 : 0) + [...words(n.text)].filter(w => rw.has(w)).length * 3
      + (n.kind === 'relationship' || n.kind === 'plot' ? 2 : 0) + i / notes.length;
    const ranked = notes.map((n, i) => [n, score(n, i)]).sort((a, b) => b[1] - a[1]);
    let used = 0; chosen = [];
    for (const [n] of ranked) { const t = est(noteLine(n)); if (used + t > memBudget) continue; used += t; chosen.push(n); }
    chosen.sort((a, b) => notes.indexOf(a) - notes.indexOf(b));   // keep story order
  }
  const notesBlock = chosen.length ? `## Remembered from earlier in this story\n${chosen.map(noteLine).join('\n')}` : '';

  // recent messages word for word, newest first until the window is full; pinned ones that fall out go into the system part
  const speaker = m => m.role === 'user' ? user : name;
  const reminder = writingReminder(p);
  let avail = max - reserve - est(base) - est(scene) - est(notesBlock) - est(reminder);
  let start = msgs.length, used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const t = est(textOf(msgs[i]));
    if (used + t > avail && i < msgs.length - 1) break;   // the newest message always goes
    used += t; start = i;
  }
  const pinLine = m => `${speaker(m)}: ${textOf(m).trim()}`;
  let pinnedOut = msgs.slice(0, start).filter(m => m.pinned);
  let pinCost = pinnedOut.reduce((t, m) => t + est(pinLine(m)), 0);
  while (pinCost + used > avail && start < msgs.length - 1) {   // make room for pinned moments by dropping the oldest recent ones
    const m = msgs[start];
    used -= est(textOf(m)); start++;
    if (m.pinned) { pinnedOut.push(m); pinCost += est(pinLine(m)); }
  }
  const pinBlock = pinnedOut.length ? `## Pinned moments (word for word)\n${pinnedOut.map(pinLine).join('\n\n')}` : '';
  const system = [base, scene, notesBlock, pinBlock].filter(Boolean).join('\n\n');
  const window = msgs.slice(start);
  const out = [{ role: 'system', content: system }, ...window.map(m => ({ role: m.role, content: textOf(m) }))];
  // An empty Send ends on the character's own message, which a model takes as finished. So it gets a turn to answer.
  if (out.at(-1).role === 'user') out.at(-1).content += '\n\n' + reminder;
  else out.push({ role: 'user', content: `[Go on with the story.]\n\n${reminder}` });
  const rawEst = out.reduce((t, m) => t + estimateTokens(m.content) + 4, 0);
  return {
    messages: out, base, rawEst, firstId: window[0]?.id, total: msgs.length, inWindow: window.length,
    notesUsed: chosen.length, notesTotal: notes.length, pinnedOut: pinnedOut.length,
    tokens: { sheet: est(base), memory: est(scene) + est(notesBlock) + pinCost, recent: used, reserve, max },
  };
}

// ==== Side list
function thumbHtml(p, size = 256) {
  if (p?.portrait) return `<img src="${imgUrl(p.id, p.portrait, size)}" alt="" loading="lazy" decoding="async">`;
  if (p?.id === LUMI_ID) return `<img src="${LUMI_SQUARE}" alt="" decoding="async">`;
  return '';
}
const fmtWhen = ts => {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
};
function renderSide() {
  const cur = rp.view;
  $('#rpChars').innerHTML = personas().map(p => {
    const on = (cur.mode === 'char' || cur.mode === 'edit') && cur.id === p.id;
    return `<button type="button" role="listitem" class="rp-char${on ? ' active' : ''}" data-char="${esc(p.id)}"${on ? ' aria-current="true"' : ''}>
      <span class="rp-thumb${p.portrait || p.id === LUMI_ID ? '' : ' no-pic'}">${thumbHtml(p)}</span>
      <span class="n">${esc(nameOf(p))}<small>${esc(fillNames(p.who?.tagline || '', nameOf(p)))}</small></span></button>`;
  }).join('');
  const q = $('#rpSearch').value.trim().toLowerCase();
  const list = rp.headers.filter(h => persona(h.personaId) && (!q || `${h.title} ${nameOf(persona(h.personaId))} ${h.last}`.toLowerCase().includes(q)));
  $('#rpChatList').innerHTML = list.map(h => {
    const on = cur.mode === 'chat' && cur.id === h.id;
    return `<div class="conv rp-row${on ? ' active' : ''}" data-chat="${esc(h.id)}" tabindex="0" role="button" aria-label="${esc(h.title)}, with ${esc(nameOf(persona(h.personaId)))}"${on ? ' aria-current="true"' : ''}>
      <span class="t">${h.id === streamingId ? '<span class="live-dot" title="Replying"></span>' : ''}${esc(h.title)}<small>${esc(nameOf(persona(h.personaId)))} · ${esc(fmtWhen(h.updated))}</small></span>
      <button class="x" title="Rename chat" aria-label="Rename chat ${esc(h.title)}" data-ren="${esc(h.id)}" data-asset="A017">Rename</button>
      <button class="x" title="Delete chat" aria-label="Delete chat ${esc(h.title)}" data-del="${esc(h.id)}" data-asset="A018">Delete</button></div>`;
  }).join('') || `<div class="muted small mt-1">${q ? 'No roleplay chat matches that.' : 'No roleplay chats yet.'}</div>`;
}
$('#rpChars').addEventListener('click', e => {
  const b = e.target.closest('[data-char]'); if (!b) return;
  closeSidePanels(); openChar(b.dataset.char);
});
$('#rpSearch').addEventListener('input', renderSide);
$('#rpChatList').addEventListener('click', e => {
  const ren = e.target.closest('[data-ren]'), del = e.target.closest('[data-del]');
  if (ren) { e.stopPropagation(); renameChat(ren.dataset.ren); return; }
  if (del) { e.stopPropagation(); deleteChat(del.dataset.del); return; }
  const row = e.target.closest('[data-chat]');
  if (row) { closeSidePanels(); openChat(row.dataset.chat); }
});
$('#rpChatList').addEventListener('dblclick', e => { const row = e.target.closest('[data-chat]'); if (row) renameChat(row.dataset.chat); });

// ==== View switching
function setMode(mode, id) {
  if (!$('#rpScenePanel').hidden && (mode !== rp.view?.mode || id !== rp.view?.id)) closeScene();   // the scene panel belongs to one chat
  if (mode !== rp.view?.mode || id !== rp.view?.id) closeBgPanel();
  rp.view = { mode, id }; LS.set('rpView', rp.view);
  $('#rpMain').dataset.mode = mode;
  $('#rpCharPage').hidden = mode !== 'char';
  $('#rpChatView').hidden = mode !== 'chat';
  $('#rpWizard').hidden = mode !== 'edit';
  $('#rpLayout').classList.toggle('has-chat', mode === 'chat');
  if (mode !== 'char') $('#rpCharPage').innerHTML = '';   // one pictures panel at a time (its fields have ids)
  if (mode !== 'edit') $('#rpWizPics').innerHTML = '';
  if (mode !== 'chat') setMem(false, false);
  renderSide();
}
async function openChar(id) {
  if (!persona(id)) id = LUMI_ID;
  if (!(await leaveWizard())) return;
  setMode('char', id);
  renderCharPage();
  $('#rpMain').scrollTop = 0;
}
async function openChat(id) {
  if (!(await leaveWizard())) return;
  let c;
  try { c = await getChat(id); } catch (e) { toastError("Couldn't open the roleplay chat", e); rp.headers = rp.headers.filter(h => h.id !== id); renderSide(); return openChar(LUMI_ID); }
  if (!persona(c.personaId)) { toast('The character of this chat was deleted.', { kind: 'warn' }); return openChar(LUMI_ID); }
  rp.shownLimit = MSG_PAGE;
  setMode('chat', id);
  if (LS.get('rpMemOpen', false) && wideMem.matches) setMem(true, false);
  fillModel(c);
  renderChat(true);
  renderMem();
  if (!phoneWidth.matches) $('#rpPrompt').focus();
}
window.rpOnShow = async () => {
  if (!rp.loaded) {
    try { await load(); }
    catch (e) { toastError("Couldn't load your characters", e, () => window.rpOnShow()); return; }
    const v = rp.view;
    if (v.mode === 'chat' && rp.headers.some(h => h.id === v.id)) return openChat(v.id);
    if (v.mode === 'edit') return openChar(v.id && persona(v.id) ? v.id : LUMI_ID);
    return openChar(persona(v.id) ? v.id : LUMI_ID);
  }
  if (rp.view.mode === 'chat') { autosizeRp(); if (!phoneWidth.matches) $('#rpPrompt').focus(); }
};

// ==== Character page
function renderCharPage() {
  const p = persona(rp.view.id); if (!p) return;
  const name = nameOf(p), isLumi = p.id === LUMI_ID;
  const chats = rp.headers.filter(h => h.personaId === p.id);
  const tags = (p.setup?.tags || []).join(' · ');
  $('#rpCharPage').innerHTML = `
    <div class="side-bar"><button class="btn ghost side-toggle" type="button" aria-controls="rpSide" aria-expanded="false" title="Show your characters and roleplay chats">Characters</button></div>
    <div class="rp-hero">
      <div class="rp-portrait${p.portrait || isLumi ? '' : ' no-pic'}">${p.portrait ? `<img src="${imgUrl(p.id, p.portrait, 512)}" data-full="${imgUrl(p.id, p.portrait)}" alt="Portrait of ${esc(name)}">`
        : isLumi ? `<img src="${LUMI_PORTRAIT}" data-full="${LUMI_PORTRAIT}" alt="Portrait of Lumi">` : `<span class="muted small">No portrait yet</span>`}</div>
      <div class="rp-hero-text">
        <h2>${esc(name)}</h2>
        ${p.who?.tagline ? `<p class="rp-tagline">${esc(fillNames(p.who.tagline, name))}</p>` : ''}
        ${tags ? `<p class="muted small">${esc(tags)}</p>` : ''}
        <div class="row gap rp-hero-acts">
          <button type="button" class="btn primary" data-cp="new">Start a new chat</button>
          ${isLumi ? '' : `<button type="button" class="btn" data-cp="edit" data-asset="A017">Edit character</button>
          <div class="menu-wrap"><button type="button" class="btn ghost menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="More character actions" title="More" data-asset="A014">More</button>
            <div class="menu" role="menu" hidden><button role="menuitem" data-cp="dup">Make a copy</button><hr><button role="menuitem" class="danger" data-cp="del" data-asset="A018">Delete character…</button></div></div>`}
        </div>
        ${isLumi ? '<p class="muted small rp-note">Lumi is part of the app, so her look and personality are fixed. Every chat with her keeps its own memory.</p>' : ''}
      </div>
    </div>
    <section class="rp-sec" aria-labelledby="rpChatsH">
      <h3 id="rpChatsH">Chats with ${esc(name)}</h3>
      ${chats.length ? `<div class="rp-chatcards">${chats.map(h => `<button type="button" class="rp-chatcard" data-open="${esc(h.id)}">
          <span class="rp-cc-top"><b>${esc(h.title)}</b><small>${esc(fmtWhen(h.updated))} · ${h.count} message${h.count === 1 ? '' : 's'}</small></span>
          <span class="rp-cc-last">${esc(h.last || '')}</span></button>`).join('')}</div>`
        : `<p class="muted">No chats yet.</p>`}
    </section>
    <section class="rp-sec" aria-labelledby="rpPicsH"><h3 id="rpPicsH">Pictures <span class="muted small">${p.images?.length || 0}</span></h3><div id="rpPagePics"></div></section>`;
  renderPics($('#rpPagePics'), p);
  const tg = $('#rpCharPage .side-toggle');
  tg.addEventListener('click', () => setSidePanel(tg, tg.getAttribute('aria-expanded') !== 'true'));
}
$('#rpCharPage').addEventListener('click', async e => {
  const img = e.target.closest('img[data-full]');
  if (img && img.closest('.rp-portrait')) return openLightbox(img.dataset.full, '');
  const open = e.target.closest('[data-open]'); if (open) return openChat(open.dataset.open);
  const b = e.target.closest('[data-cp]'); if (!b) return;
  const p = persona(rp.view.id);
  if (b.dataset.cp === 'new') startChat(p.id);
  else if (b.dataset.cp === 'edit') openWizard(p);
  else if (b.dataset.cp === 'dup') {
    const copy = structuredClone(p);
    Object.assign(copy, { id: uid(), images: [], portrait: null, created: Date.now() });
    copy.look.name = `${nameOf(p)} (copy)`.slice(0, 60);
    try { const s = await savePersona(copy); renderSide(); openWizard(s); toast('Copied the character without its pictures.'); }
    catch (err) { toastError("Couldn't copy the character", err); }
  } else if (b.dataset.cp === 'del') {
    const n = rp.headers.filter(h => h.personaId === p.id).length;
    if (!await askConfirm(`${nameOf(p)}, ${n ? `${n} chat${n > 1 ? 's' : ''} with this character` : 'with no chats'}, and ${p.images?.length || 0} picture${p.images?.length === 1 ? '' : 's'} will be moved to Lumi's roleplay trash folder (data\\roleplay\\trash). They no longer show in Lumi.`,
      { title: `Delete ${nameOf(p)}?`, ok: 'Delete character', danger: true })) return;
    try {
      await post('persona_delete', { id: p.id });
      rp.stored.delete(p.id);
      rp.headers = rp.headers.filter(h => h.personaId !== p.id);
      for (const [id, c] of rp.chats) if (c.personaId === p.id) rp.chats.delete(id);
      openChar(LUMI_ID);
      toast(`Deleted ${nameOf(p)}.`);
    } catch (err) { toastError("Couldn't delete the character", err); }
  }
});
// The character page renders its own "Characters" button; it opens the same drawer as the chat's.
function setSidePanel(btn, open) {
  const narrow = matchMedia('(max-width: 860px)').matches;
  open = open && narrow;
  $('#rpLayout').classList.toggle('side-open', open);
  $$('[aria-controls="rpSide"]').forEach(b => b.setAttribute('aria-expanded', String(open)));
  if (open) $('#rpSide').querySelector('button, input')?.focus({ preventScroll: true });
}
document.addEventListener('pointerdown', e => {
  if (!$('#rpLayout').classList.contains('side-open') || e.target.closest('#rpSide, [aria-controls="rpSide"], .dlg-back, .menu')) return;
  setSidePanel(null, false);
});

// ==== Chats
async function startChat(pid) {
  const p = persona(pid); if (!p) return;
  if (!youName()) {
    const n = await askText('Your name', '', { ok: 'Save', label: 'Your name in stories',
      message: 'Characters use this name for you. You can change it in Settings, under You.',
      validate: v => v.length > 40 ? 'Keep it under 40 characters.' : '' });
    if (n) { settings.you.name = n; LS.set('settings', settings); if (typeof fillSettingsForm === 'function') fillSettingsForm(); }
  }
  const name = nameOf(p), d = new Date();
  const c = normalizeChat({
    id: uid(), personaId: p.id, created: Date.now(), updated: Date.now(), rev: 0,
    title: `${name} · ${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}`,
    model: LS.get('rpModel', '') || $('#chatModel').value,
    scenario: p.setup?.scenario || '',
    messages: p.setup?.greeting?.trim() ? [{ id: uid(), role: 'assistant', content: fillNames(p.setup.greeting.trim(), name), ts: Date.now(), greeting: true }] : [],
    memory: { scene: '', notes: [], upTo: null, auto: settings.rp.autoMemory },
  });
  rp.chats.set(c.id, c);
  rp.headers.unshift({ id: c.id, personaId: c.personaId, title: c.title, updated: c.updated, count: c.messages.length, last: c.messages[0]?.content || '' });
  await saveChat(c, true);
  openChat(c.id);
}
async function renameChat(id) {
  const c = await getChat(id).catch(() => null); if (!c) return;
  const t = await askText('Rename chat', c.title, { ok: 'Rename', validate: v => v.length > 80 ? 'Keep it under 80 characters.' : '' });
  if (!t) return;
  c.title = t; saveChat(c, true);
}
async function deleteChat(id) {
  if (id === streamingId) return toast('This chat is still replying. Stop it first, then delete it.', { kind: 'warn' });
  const c = await getChat(id).catch(() => null); if (!c) return;
  try { await post('chat_delete', { id }); } catch (e) { return toastError("Couldn't delete the chat", e); }
  rp.chats.delete(id); rp.headers = rp.headers.filter(h => h.id !== id);
  if (rp.view.mode === 'chat' && rp.view.id === id) openChar(c.personaId);
  else { renderSide(); if (rp.view.mode === 'char') renderCharPage(); }
  toast(`Deleted "${c.title}".`, { action: { label: 'Undo', fn: async () => {
    rp.chats.set(c.id, c); await saveChat(c, true);
    if (rp.view.mode === 'char') renderCharPage();
  } } });
}
$('#rpWho').onclick = () => curChat() && openChar(curChat().personaId);
$('#rpScene').onclick = () => { const c = curChat(); if (!c) return; $('#rpScenePanel').hidden ? openScene(c) : closeScene(); };
$('#rpBg').onclick = () => openBgPanel();
$('#rpRename').onclick = () => curChat() && renameChat(curChat().id);
$('#rpDelChat').onclick = () => curChat() && deleteChat(curChat().id);
$('#rpExport').onclick = () => {
  const c = curChat(); if (!c) return;
  const name = nameOf(persona(c.personaId));
  const md = `# ${c.title}\n\n` + (c.scenario ? `*${fillNames(c.scenario, name)}*\n\n---\n\n` : '') +
    c.messages.filter(m => sendable(m) || (m.role === 'picture' && m.files?.length)).map(m => m.role === 'picture' ? `*[Picture: ${m.prompt}]*` : `**${m.role === 'user' ? userName() : name}:**\n\n${textOf(m)}`).join('\n\n---\n\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
  a.download = c.title.replace(/[^\w\- ]+/g, '').trim().slice(0, 60) + '.md';
  a.click();
};
$('#rpPeek').onclick = () => {
  const c = curChat(); if (!c) return;
  const ctx = buildContext(c);
  // the character sheet stays private (it is set in the character's fields): the view shows where it goes, not what it says
  const shown = ctx.messages.map(m => m.role === 'system' ? { ...m, content: m.content.replace(ctx.base, "(The character sheet isn't shown here.)") } : m);
  showMessage('', { title: 'What the model reads next', ok: 'Close',
    html: `<p class="muted small">The character sheet (not shown), the scene and memory, then the last ${ctx.inWindow} of ${ctx.total} messages word for word. About ${fmtK(Math.round(ctx.rawEst * (c.ratio || 1)))} tokens.</p>
      <pre class="rp-peek">${esc(shown.map(m => `[${m.role === 'system' ? 'system' : m.role === 'user' ? userName() : nameOf(persona(c.personaId))}]\n${m.content}`).join('\n\n'))}</pre>` });
};

// ---- the chat view
const msgsEl = $('#rpMessages');
watchUserScroll(msgsEl, v => { stick = v; });
function fillModel(c) {
  const sel = $('#rpModel');
  sel.innerHTML = models.map(modelOption).join('') || '<option value="">(no chat models: is Ollama running?)</option>';
  const want = c?.model || LS.get('rpModel', '') || $('#chatModel').value;
  if (models.includes(want)) sel.value = want;
  else if (models.includes($('#chatModel').value)) sel.value = $('#chatModel').value;
}
window.rpModelsChanged = () => fillModel(curChat());
window.rpSettingsChanged = () => { if (curChat()) renderChat(); };   // your name or picture changed in Settings
$('#rpModel').onchange = () => { LS.set('rpModel', $('#rpModel').value); const c = curChat(); if (c) { c.model = $('#rpModel').value; saveChat(c); } };
window.rpOffline = () => {
  svcNote($('#rpOffline'), 'ollama');
  $('#rpSend').disabled = svcDown('ollama');
  if ($('#rpPicOffline')) updatePicOffline();
};

function avatarHtml(p) {
  if (p?.portrait) return `<span class="avatar rp-av"><img src="${imgUrl(p.id, p.portrait, 256)}" alt=""></span>`;
  if (p?.id === LUMI_ID) return `<span class="avatar rp-av"><img src="${LUMI_SQUARE}" alt=""></span>`;
  return '<span class="avatar rp-av no-pic" aria-hidden="true"></span>';
}
function renderChat(toBottom = false) {
  const c = curChat(); if (!c) return;
  const p = persona(c.personaId), name = nameOf(p);
  $('#rpWho').innerHTML = `<span class="rp-thumb small${p.portrait || p.id === LUMI_ID ? '' : ' no-pic'}">${thumbHtml(p)}</span><span>${esc(name)}</span>`;
  applyChatBg();
  const ctx = buildContext(c);
  const all = c.messages;
  const from = Math.max(0, all.length - rp.shownLimit);
  let html = from > 0 ? `<button type="button" class="btn tiny ghost rp-earlier" data-earlier>Show earlier messages (${from})</button>` : '';
  if (!all.length) html += `<div class="empty"><h2><span class="lamp done" aria-hidden="true"></span>${esc(name)} is ready.</h2><div>${p.setup?.greeting ? '' : `${esc(name)} has no greeting, so you start: say hello or set the scene.`}</div></div>`;
  all.slice(from).forEach((m, k) => {
    const i = from + k;
    if (m.id === ctx.firstId && ctx.inWindow < ctx.total) html += `<div class="rp-window" role="note">Messages above are kept here but no longer sent word for word. The model knows them through the memory notes${ctx.pinnedOut ? ' and pinned moments' : ''}.</div>`;
    html += msgHtml(c, m, i, name, p);
  });
  msgsEl.innerHTML = html;
  updateMeter(c, ctx);
  if (toBottom || stick) msgsEl.scrollTop = msgsEl.scrollHeight;
}
function msgHtml(c, m, i, name, p) {
  if (m.role === 'picture') return picMsgHtml(c, m, i, p);
  const isLast = i === c.messages.findLastIndex(x => x.role !== 'picture');
  const lastAssistant = m.role === 'assistant' && isLast;
  let acts = `<button data-ma="copy">Copy</button><button data-ma="edit" data-asset="A017">Edit</button>
    <button data-ma="pin" data-asset="A052" aria-pressed="${!!m.pinned}">${m.pinned ? 'Unpin' : 'Pin'}</button>`;
  if (lastAssistant) acts += `<button data-ma="regen" data-asset="A020" title="Write this reply again (the current one is kept as a version)">Regenerate</button>`;
  if (m.role === 'user' && isLast) acts += `<button data-ma="reply" data-asset="A022">Get a reply</button>`;
  acts += `<button data-ma="del" data-asset="A018">Delete</button>`;
  const alts = m.alts?.length > 1 ? `<span class="rp-alts"><button data-ma="prev" data-asset="A015" aria-label="Previous version"${m.alt ? '' : ' disabled'}></button><span>${(m.alt || 0) + 1} / ${m.alts.length}</span><button data-ma="next" data-asset="A015" aria-label="Next version"${m.alt >= m.alts.length - 1 ? ' disabled' : ''}></button></span>` : '';
  const who = m.role === 'user' ? esc(youLabel()) : esc(name);
  const pin = m.pinned ? '<span class="rp-pinned" data-asset="A052">Pinned</span>' : '';
  return `<div class="msg ${m.role === 'user' ? 'user' : 'assistant'}${m.pinned ? ' pinned' : ''}" data-mid="${esc(m.id)}" data-idx="${i}">
    ${m.role === 'user' ? youAvatarHtml(' rp-av') : avatarHtml(p)}
    <div class="body"><div class="who">${who}${pin}${alts}<span class="actions">${acts}</span></div>
    <div class="content">${contentHtml(m, !!m.streaming)}</div><div class="meta">${esc(m.stats || '')}</div></div></div>`;
}
// ---- Story text layout. Models often write *actions* and "speech" in one run-on paragraph, which makes it hard
// to tell narration from what a character says. Each *action* that stands between sentences gets its own line,
// and a line that is all action is drawn as narration. Emphasis inside a sentence or inside quotes ("I *really*
// mean it") stays where it is. Also reads _action_ the same as *action*, and *actions* that run over two lines.
function rpLayout(src) {
  src = String(src || '')
    .replace(/(^|[^*\w])\*([^*]+?)\*(?!\*)/g, (m, pre, body) => body.includes('\n') && !/\n\s*\n|```/.test(body)
      ? pre + body.split('\n').map(l => l.trim() ? `*${l.trim()}*` : l).join('\n') : m)
    .replace(/(^|[\s"“(])_([^_\n]+?)_(?=$|[\s.,!?;:"”)])/gm, '$1*$2*');
  let fence = false;
  return src.split('\n').map(line => {
    if (/^\s*```/.test(line)) { fence = !fence; return line; }
    if (fence || /^\s*([-*+]\s|\d+[.)]\s|#|>|\|)/.test(line)) return line;
    const cuts = [];
    for (const m of line.matchAll(/(?<![*\w])\*([^*\n]+)\*(?!\*)/g)) {
      const before = line.slice(0, m.index), after = line.slice(m.index + m[0].length).trimStart();
      const straight = (before.match(/"/g) || []).length, curly = (before.match(/“/g) || []).length - (before.match(/”/g) || []).length;
      if (straight % 2 || curly > 0) continue;                                   // inside a quote: emphasis, not an action
      const b = before.trimEnd();
      if (b && !/[.!?…"”)\]—–:-]$/.test(b)) continue;                            // mid-sentence: emphasis
      if (after && !/^["“*(\[—–-]/.test(after) && !/^\p{Lu}/u.test(after)) continue;
      cuts.push(m.index, m.index + m[0].length);
    }
    if (!cuts.length) return line;
    const parts = [];
    [0, ...cuts, line.length].reduce((a, b) => { const s = line.slice(a, b).trim(); if (s) parts.push(s); return b; });
    return parts.length > 1 ? '\n' + parts.join('\n\n') : line;
  }).join('\n');
}
function contentHtml(m, streaming = false) {
  const t = textOf(m);
  if (streaming && !t) return `<span class="muted">${esc(m.waitHint || 'Writing…')}</span>`;
  let h = renderMarkdown(rpLayout(t))
    .replace(/<p>((?:<em>(?:(?!<\/?em>|<\/p>)[\s\S])*<\/em>(?:<br>)?)+)<\/p>/g, '<p class="rp-narr">$1</p>');   // a paragraph that is all action
  if (m.error) h += `<p class="err" data-asset="A031">Problem: ${esc(m.error)}</p><p class="muted small">Press Regenerate to try again.</p>`;
  return h;
}
function updateMeter(c, ctx = buildContext(c)) {
  const max = ctx.tokens.max;
  const exact = c.ctx && c.ctx.at === c.messages.length;
  const n = exact ? c.ctx.tokens : Math.round(ctx.rawEst * (c.ratio || 1));
  $('#rpCtxText').textContent = `${exact ? '' : '~'}${fmtK(n)} / ${fmtK(max)} · ${ctx.inWindow} of ${ctx.total} messages`;
  const fill = $('#rpCtxFill');
  fill.style.width = Math.min(100, n / max * 100) + '%';
  $('#rpCtx').title = `What the model reads before the next reply: the character sheet (~${fmtK(ctx.tokens.sheet)}), memory (~${fmtK(ctx.tokens.memory)}) and the last ${ctx.inWindow} messages (~${fmtK(ctx.tokens.recent)}), with ~${fmtK(ctx.tokens.reserve)} kept free for the reply.\nNothing is summarized away: older messages stay in the chat, and their key facts live in the memory notes.`;
}
msgsEl.addEventListener('click', e => {
  if (e.target.closest('[data-earlier]')) { const h = msgsEl.scrollHeight; rp.shownLimit += MSG_PAGE; renderChat(); msgsEl.scrollTop = msgsEl.scrollHeight - h; return; }
  const cp = e.target.closest('.copy-code');
  if (cp) { navigator.clipboard.writeText(cp.closest('.codeblock').querySelector('code').innerText); flash(cp, 'Copied'); return; }
  const pimg = e.target.closest('.rp-msg-pics img');
  if (pimg) { const list = $$('img', pimg.parentElement).map(x => ({ src: x.dataset.full, info: x.alt })); return openLightbox(pimg.dataset.full, pimg.alt, { list, index: list.findIndex(x => x.src === pimg.dataset.full) }); }
  const b = e.target.closest('[data-ma]'); if (!b) return;
  const c = curChat(); const row = b.closest('[data-mid]');
  const i = c.messages.findIndex(m => m.id === row.dataset.mid), m = c.messages[i];
  if (!m) return;
  const a = b.dataset.ma;
  if (a === 'copy') { navigator.clipboard.writeText(textOf(m)); flash(b, 'Copied'); }
  else if (a === 'pin') { m.pinned = !m.pinned; saveChat(c); renderChat(); renderMem(); announce(m.pinned ? 'Pinned' : 'Unpinned'); }
  else if (a === 'edit') editMsg(c, m, row);
  else if (a === 'del') {
    if (abort && i === c.messages.length - 1) return;
    c.messages.splice(i, 1); delete c.ctx; saveChat(c); renderChat(); renderMem();
    toast(m.role === 'picture' ? `Removed it from the chat. The picture is still with ${nameOf(persona(c.personaId))}'s pictures.` : 'Deleted the message.', { action: { label: 'Undo', fn: () => { if (!c.messages.includes(m)) { c.messages.splice(Math.min(i, c.messages.length), 0, m); saveChat(c); if (curChat() === c) { renderChat(); renderMem(); } } } } });
  } else if (a === 'stoppic') cancelImage();
  else if (a === 'bg') { const p = persona(c.personaId), f = (m.files || []).find(x => (p.images || []).some(im => im.file === x)); if (f) setChatBg(p, chatBgOf(p) === f ? '' : f); }
  else if (a === 'again') { if (picBusy) toast('Wait for the picture that is drawing now.'); else openScene(c, { prompt: m.prompt, shape: m.shape, count: m.count }); }
  else if (a === 'regen' && !abort) runReply(c, { regen: true });
  else if (a === 'reply' && !abort) runReply(c);
  else if (a === 'prev' || a === 'next') {
    m.alt = Math.max(0, Math.min(m.alts.length - 1, (m.alt || 0) + (a === 'next' ? 1 : -1)));
    m.content = m.alts[m.alt]; delete c.ctx; saveChat(c); renderChat();
  }
});
function editMsg(c, m, row) {
  const box = row.querySelector('.content');
  box.innerHTML = `<textarea class="input rp-edit" rows="4" aria-label="Edit the message"></textarea>
    <div class="row gap mt-1"><button type="button" class="btn tiny primary" data-ed="save">Save</button><button type="button" class="btn tiny ghost" data-ed="cancel">Cancel</button></div>`;
  const ta = box.querySelector('textarea');
  ta.value = textOf(m);
  ta.style.height = Math.min(480, ta.scrollHeight + 4) + 'px';
  ta.focus();
  const done = save => {
    if (save && ta.value.trim()) {
      m.content = ta.value.trim();
      if (m.alts) m.alts[m.alt || 0] = m.content;
      delete m.error; delete c.ctx; saveChat(c);
    }
    renderChat(); renderMem();
  };
  box.querySelector('[data-ed="save"]').onclick = () => done(true);
  box.querySelector('[data-ed="cancel"]').onclick = () => done(false);
  ta.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(true); }
  });
}

// ---- composer
const promptEl = $('#rpPrompt');
function autosizeRp() { promptEl.style.height = 'auto'; if (promptEl.scrollHeight) promptEl.style.height = Math.min(promptEl.scrollHeight + 2, 240) + 'px'; }   // + the border
promptEl.addEventListener('input', autosizeRp);
promptEl.addEventListener('keydown', e => { if (enterSends(e)) { e.preventDefault(); send(); } });
$('#rpSend').onclick = send;
$('#rpStop').onclick = () => {
  if (abort) return abort.abort();
  const m = curChat()?.messages.at(-1);   // a reply this page only follows
  if (m?.streaming) stopReply(m.id);
};
async function send() {
  const c = curChat(); if (!c) return;
  if (abort) { flashPlaceholder(streamingId === c.id ? 'Still writing. Wait for it, or press Stop.' : 'Another roleplay chat is still replying.'); return; }
  const text = promptEl.value.trim();
  if (c.messages.at(-1)?.streaming) { toast('This chat is getting a reply on another device. Your message is still in the box.', { kind: 'warn' }); return; }
  if (!$('#rpModel').value) return toastError(null, 'No chat model is available yet, so your message is still in the box. Is Ollama running? Start it, then send again.');
  if (sceneDraw) { toast('Replies wait until the picture is done. Your message is still in the box.'); return; }
  if (!text) {   // an empty Send lets the character go on
    if (c.messages.length) runReply(c);
    return;
  }
  c.messages.push({ id: uid(), role: 'user', content: text, ts: Date.now() });
  promptEl.value = ''; autosizeRp();
  stick = true;
  renderChat(true);
  runReply(c);
}
function flashPlaceholder(t) { const ph = promptEl.placeholder; promptEl.placeholder = t; setTimeout(() => { promptEl.placeholder = ph; }, 3500); }

// ---- one streamed reply
async function runReply(c, { regen = false } = {}) {
  if (c.messages.at(-1)?.streaming) return toast('This chat is getting a reply on another device. Wait for it first.');
  const model = $('#rpModel').value;
  if (!model) return;
  if (sceneDraw) { toast('Replies wait until the picture is done.'); return; }
  memJob?.ctrl.abort();   // the reply comes first; notes are written again afterwards
  abort = new AbortController(); streamingId = c.id;
  $('#rpSend').hidden = true; $('#rpStop').hidden = false;
  let msg;
  if (regen) {
    msg = c.messages.findLast(x => x.role !== 'picture');
    msg.alts ||= [msg.content];
    msg.alts.push(''); msg.alt = msg.alts.length - 1;
    msg.content = ''; delete msg.error; delete msg.stats;
  } else {
    msg = { id: uid(), role: 'assistant', content: '', ts: Date.now() };
    c.messages.push(msg);
  }
  msg.streaming = true; msg.model = model;
  const ctx = buildContext(c);   // built without the empty reply (sendable skips it)
  renderChat(true); renderSide();
  const node = () => curChat() === c ? msgsEl.querySelector(`[data-mid="${CSS.escape(msg.id)}"]`) : null;
  let pending = false, finished = false;
  const paint = () => {
    if (pending) return; pending = true;
    requestAnimationFrame(() => {
      pending = false; if (finished) return;
      const n = node(); if (!n) return;
      const box = n.querySelector('.content');
      box.innerHTML = contentHtml(msg, true); box.classList.add('cursor');
      if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
    });
  };
  announce(`${nameOf(persona(c.personaId))} is replying`);
  const body = { model, messages: ctx.messages, stream: true, think: false, keep_alive: settings.keep_alive || '10m',
    // the penalty keeps the same phrases from coming back in every reply; Ollama alone looks back only 64 tokens
    options: { temperature: +settings.rp.temperature, repeat_penalty: 1.1, repeat_last_n: 2048, num_ctx: +settings.num_ctx || 32768, ...(settings.rp.maxReply > 0 ? { num_predict: +settings.rp.maxReply } : {}) } };
  let asked = false, complete = false;
  const finish = j => {
    const tps = j.eval_count > 1 && j.eval_duration ? (j.eval_count / (j.eval_duration / 1e9)).toFixed(1) : null;
    msg.stats = j.lumi_blocked ? 'Held by a content check' : [`${j.eval_count || 0} tokens`, tps && `${tps} tok/s`].filter(Boolean).join(' · ');
    if (j.prompt_eval_count && ctx.rawEst) c.ratio = Math.min(2.5, Math.max(0.5, j.prompt_eval_count / ctx.rawEst));
    c.ctx = { tokens: (j.prompt_eval_count || 0) + (j.eval_count || 0), at: c.messages.length };
    if (j.done_reason === 'length') msg.stats += ' · stopped at the longest-reply limit';
  };
  try {
    await freeComfyForChat();
    try {
      const ps = await api('/ollama/api/ps');
      msg.waitHint = (ps.models || []).some(x => x.name === model || x.model === model) ? 'Writing…' : 'Loading the model. The first reply takes longer…';
    } catch { msg.waitHint = 'Writing…'; }
    paint();
    await saveChat(c, true, regen);   // the server must have this chat before it can finish the reply in it
    const call = () => fetch('/ollama/api/chat', { method: 'POST', headers: replyHeaders({ id: msg.id, kind: 'rp', chat: c.id, title: c.title, view: 'roleplay' }), body: JSON.stringify(body), signal: abort.signal });
    asked = true;
    for (let tries = 1; ; tries++) {
      let r = await call();
      if (!r.ok) {
        let err = errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`;
        if (/think/i.test(err)) { delete body.think; r = await call(); err = r.ok ? null : errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`; }
        if (err) throw new Error(err);
      }
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '';
      while (true) {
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
          if (j.lumi_replace != null) msg.content = j.lumi_replace;   // held by a content check
          if (j.done) {
            finish(j); complete = true;
          }
          paint();
        }
      }
      if (!complete) throw new TypeError('The connection closed before the reply was done.');
      if (textOf(msg).trim() || tries === 3) break;
      msg.content = ''; delete msg.stats; complete = false;   // the model ended without writing anything: ask again
      await saveChat(c, true, true);   // the server filed the empty reply as finished, so tell it another is coming
      if (abort.signal.aborted) throw new DOMException('stopped', 'AbortError');
    }
  } catch (e) {
    try {
      if (e.name === 'AbortError') throw e;
      const late = asked && e instanceof TypeError ? await pickUpReply(msg.id, abort.signal, r => { msg.content = r.content; paint(); }) : null;
      if (!late) throw e;
      if (late.state === 'error') throw new Error(late.error);
      if (late.state === 'done') finish(late.end); else msg.stats = 'stopped';
    } catch (e2) {
      if (e2.name === 'AbortError') { msg.stats = 'stopped'; stopReply(msg.id); }
      else msg.error = e2.message;
    }
  } finally {
    if (!msg.error && msg.stats !== 'stopped' && !textOf(msg).trim()) { msg.error = 'The model sent an empty reply.'; delete msg.stats; }
    finished = true; abort = null; streamingId = null;
    delete msg.streaming; delete msg.waitHint;
    msg.content = msg.content.replace(/^\s+/, '');
    if (msg.alts) msg.alts[msg.alt] = msg.content;
    if (!msg.content && !msg.error && msg.stats === 'stopped') {   // stopped before a word: drop the empty reply
      if (msg.alts) { msg.alts.pop(); msg.alt = msg.alts.length - 1; msg.content = msg.alts[msg.alt]; if (msg.alts.length < 2) delete msg.alts; delete msg.stats; }
      else c.messages.splice(c.messages.indexOf(msg), 1);
    }
    $('#rpSend').hidden = false; $('#rpStop').hidden = true;
    announce(msg.error ? 'The reply failed' : 'Reply finished');
    saveChat(c);
    if (curChat() === c) { renderChat(); renderMem(); if (!phoneWidth.matches) promptEl.focus(); }
    renderSide();
    if (!msg.error && c.memory.auto) setTimeout(() => maybeRemember(c), 1500);
  }
}

// ==== Memory notes
function pendingFrom(c) {
  if (!c.memory.upTo) return 0;
  const i = c.messages.findIndex(m => m.id === c.memory.upTo);
  return i >= 0 ? i + 1 : Math.min(c.memory.upToN || 0, c.messages.length);   // the marked message was deleted: use the count
}
function pendingMsgs(c) { return c.messages.slice(pendingFrom(c)).filter(sendable); }
function maybeRemember(c) {
  if (sceneDraw) return;
  if (abort || memJob || !c.memory.auto) return;
  const pend = pendingMsgs(c);
  if (!pend.length) return;
  const ctx = buildContext(c);
  const dropping = ctx.firstId && pend.length && c.messages.indexOf(pend[0]) < c.messages.findIndex(m => m.id === ctx.firstId);
  if (pend.length >= AUTO_AFTER || dropping) remember(c);
}
const NOTE_SCHEMA = { type: 'object', required: ['add', 'update', 'scene'], properties: {
  add: { type: 'array', items: { type: 'object', required: ['kind', 'text'], properties: { kind: { type: 'string', enum: Object.keys(KINDS) }, text: { type: 'string' } } } },
  update: { type: 'array', items: { type: 'object', required: ['id', 'text'], properties: { id: { type: 'string' }, text: { type: 'string' } } } },
  scene: { type: 'string' } } };
/** Write memory notes from the messages since the last update (at most ~12k characters per run; the rest follows). */
async function remember(c, { manual = false } = {}) {
  if (memJob) return;
  const model = c.model || $('#rpModel').value;
  if (!model) { if (manual) toastError(null, 'No chat model is available to write the notes. Is Ollama running?'); return; }
  const from = pendingFrom(c);
  const slice = [];
  let chars = 0;
  for (const m of c.messages.slice(from)) {
    if (m.streaming) break;
    if (!sendable(m)) { slice.push(m); continue; }
    if (chars > 12000 && slice.length) break;
    chars += textOf(m).length; slice.push(m);
  }
  if (!slice.some(sendable)) { if (manual) toast('The notes are up to date.'); return; }
  const p = persona(c.personaId), name = nameOf(p), user = userName();
  const ctrl = new AbortController();
  memJob = { chatId: c.id, ctrl };
  renderMem();
  try {
    const existing = c.memory.notes.map(n => `[${n.id}] (${n.kind}) ${n.text}`).join('\n') || '(none yet)';
    const story = slice.filter(sendable).map(m => `${m.role === 'user' ? user : name}: ${textOf(m)}`).join('\n\n');
    const out = await ollamaOnce(model, [
      { role: 'system', content: `You keep the memory notes of an ongoing roleplay story between ${name} and ${user}. Read the new part of the story and answer in JSON.
- add: facts from the new part that will matter later: what was learned about ${name} or ${user}, how their relationship changed, promises, plans, open questions and unresolved plot threads, important places, objects and other people. One short, specific sentence each, with names. Kinds: relationship (between ${name} and ${user}), plot (events and open threads), character (about ${name}), user (about ${user}), world (places, objects, other people). Skip small talk and anything the existing notes already say.
- update: existing notes that the new part changed or proved wrong, with their id and the corrected sentence.
- scene: two or three sentences on where the story stands at the end of the new part: place, time, who is present, what is happening and how ${name} feels.
Use only what the story says; don't guess anyone's gender or pronouns when the story doesn't state them. Write in the story's language.` },
      { role: 'user', content: `EXISTING NOTES:\n${existing}\n\nCURRENT SCENE:\n${c.memory.scene || '(not set)'}\n\nNEW PART OF THE STORY:\n\n${story}` },
    ], { temperature: 0.2, maxTokens: 1200, format: NOTE_SCHEMA, signal: ctrl.signal });
    let j;
    try { j = JSON.parse(splitThink(out).rest); } catch { throw new Error('The model wrote notes Lumi could not read. Try again, or choose another model.'); }
    const norm = s => String(s || '').toLowerCase().replace(/\W+/g, ' ').trim();
    const have = new Set(c.memory.notes.map(n => norm(n.text)));
    let added = 0, changed = 0;
    for (const u of j.update || []) {
      const n = c.memory.notes.find(x => x.id === u.id);
      if (n && u.text?.trim() && !n.byYou && norm(u.text) !== norm(n.text)) { n.text = u.text.trim(); n.updated = Date.now(); changed++; }
    }
    for (const a of j.add || []) {
      const t = a.text?.trim(); if (!t || have.has(norm(t))) continue;
      have.add(norm(t));
      c.memory.notes.push({ id: 'n' + uid(), kind: KINDS[a.kind] ? a.kind : 'plot', text: t, created: Date.now(), from: slice.at(-1).id });
      added++;
    }
    if (j.scene?.trim() && !c.memory.sceneByYou) c.memory.scene = j.scene.trim();
    c.memory.upTo = slice.at(-1).id; c.memory.upToN = c.messages.indexOf(slice.at(-1)) + 1;
    c.memory.updated = Date.now();
    saveChat(c);
    if (manual || added || changed) announce(`Memory: ${added} new note${added === 1 ? '' : 's'}${changed ? `, ${changed} updated` : ''}`);
    memJob = null;
    if (pendingMsgs(c).length >= AUTO_AFTER) setTimeout(() => maybeRemember(c), 800);   // more to catch up on
  } catch (e) {
    if (e.name !== 'AbortError' && manual) toastError("Couldn't update the memory notes", e, () => remember(c, { manual: true }));
    else if (e.name !== 'AbortError') console.warn('memory notes failed', e);
  } finally {
    if (memJob?.ctrl === ctrl) memJob = null;
    if (curChat() === c) { renderMem(); updateMeter(c); }
  }
}

// ---- the memory panel
const wideMem = matchMedia('(min-width: 1500px)');
function setMem(open, remember = true) {
  $('#rpLayout').classList.toggle('mem-open', open);
  $('#rpMemToggle').setAttribute('aria-expanded', String(open));
  if (remember) LS.set('rpMemOpen', open);
  if (open) renderMem();
}
$('#rpMemToggle').onclick = () => setMem(!$('#rpLayout').classList.contains('mem-open'));
$('#rpMemClose').onclick = () => { setMem(false); $('#rpMemToggle').focus(); };
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !$('#rpLayout').classList.contains('mem-open') || wideMem.matches || document.querySelector('.dlg-back, .menu:not([hidden])')) return;
  if (!$('#view-roleplay').classList.contains('active')) return;
  e.preventDefault(); e.stopPropagation(); setMem(false); $('#rpMemToggle').focus();
}, true);
function renderMem() {
  const c = curChat(), body = $('#rpMemBody');
  if (!c || !$('#rpLayout').classList.contains('mem-open')) return;
  const p = persona(c.personaId), name = nameOf(p);
  const pend = pendingMsgs(c).length, busy = memJob?.chatId === c.id;
  const ctx = buildContext(c);
  const pins = c.messages.filter(m => m.pinned);
  const groups = Object.keys(KINDS).map(k => [k, c.memory.notes.filter(n => n.kind === k)]).filter(([, l]) => l.length);
  const kindSel = n => `<select class="input small" data-nk="${esc(n.id)}" aria-label="Kind of note">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}"${k === n.kind ? ' selected' : ''}>${v}</option>`).join('')}</select>`;
  const focusId = document.activeElement?.closest?.('#rpMemBody') ? document.activeElement.id : '';
  body.innerHTML = `
    <section class="rp-mem-sec">
      <p class="rp-mem-status" role="status"><span class="lamp ${busy ? 'working ai' : pend ? '' : 'done'}" aria-hidden="true"></span>${busy ? 'Writing memory notes…' : pend ? `${pend} message${pend === 1 ? '' : 's'} not in the notes yet` : 'The notes are up to date'}</p>
      <div class="row gap"><button type="button" class="btn tiny" id="rpRemember" data-asset="A033"${busy || !pend ? ' disabled' : ''}>Update notes now</button></div>
      <label class="checkline"><input type="checkbox" id="rpAuto"${c.memory.auto ? ' checked' : ''}> Keep notes automatically</label>
      <p class="field-hint flush">The model reads ${ctx.inWindow} of ${ctx.total} messages word for word, ${ctx.notesUsed} of ${ctx.notesTotal} notes and ${pins.length} pinned moment${pins.length === 1 ? '' : 's'}.</p>
      <div class="phone-only"><button type="button" class="btn tiny" id="rpPeek2">Show what the model reads</button></div>
    </section>
    <section class="rp-mem-sec">
      <h3>Now</h3>
      <label for="rpScene">Current scene</label>
      <textarea id="rpScene" class="input" rows="4" placeholder="Where you are, who is there, what is happening. Lumi fills this in as the story moves.">${esc(c.memory.scene)}</textarea>
      <label for="rpScen">Starting situation</label>
      <textarea id="rpScen" class="input" rows="3" placeholder="The scene this chat began in">${esc(c.scenario || '')}</textarea>
    </section>
    <section class="rp-mem-sec">
      <h3>Pinned moments <span class="muted small">${pins.length}</span></h3>
      ${pins.length ? pins.map(m => `<div class="rp-pin"><button type="button" class="rp-pin-text" data-jump="${esc(m.id)}" title="Show it in the chat"><b>${esc(m.role === 'user' ? youLabel() : name)}:</b> ${esc(textOf(m).slice(0, 160))}${textOf(m).length > 160 ? '…' : ''}</button>
        <button type="button" class="x" data-unpin="${esc(m.id)}" aria-label="Unpin" title="Unpin" data-asset="A052">Unpin</button></div>`).join('')
        : '<p class="muted small">Pin a message (Pin, under it) and the model sees it word for word in every reply, regardless of the story\u2019s length.</p>'}
    </section>
    <section class="rp-mem-sec">
      <div class="rp-mem-h"><h3>Notes <span class="muted small">${c.memory.notes.length}</span></h3><button type="button" class="btn tiny" id="rpNoteAdd" data-asset="A011">Add a note</button></div>
      ${groups.length ? groups.map(([k, list]) => `<h4>${KINDS[k]}</h4>${list.map(n => `<div class="rp-noterow" data-note="${esc(n.id)}">
          <textarea class="input small" id="rpn-${esc(n.id)}" rows="2" aria-label="Note" data-nt="${esc(n.id)}">${esc(n.text)}</textarea>
          <div class="rp-note-acts">${kindSel(n)}<label class="checkline" title="Send this note with every reply, even when it doesn't seem related"><input type="checkbox" data-nkeep="${esc(n.id)}"${n.keep ? ' checked' : ''}> Always</label>
          <button type="button" class="x" data-ndel="${esc(n.id)}" aria-label="Delete note" title="Delete note" data-asset="A018">Delete</button></div></div>`).join('')}`).join('')
        : `<p class="muted small">No notes yet. Facts to remember are added here as the story continues. You can also add your own.</p>`}
    </section>`;
  if (focusId) document.getElementById(focusId)?.focus();
}
$('#rpMemBody').addEventListener('click', e => {
  const c = curChat(); if (!c) return;
  if (e.target.closest('#rpRemember')) return remember(c, { manual: true });
  if (e.target.closest('#rpPeek2')) return $('#rpPeek').click();
  if (e.target.closest('#rpNoteAdd')) {
    const n = { id: 'n' + uid(), kind: 'plot', text: '', created: Date.now(), byYou: true };
    c.memory.notes.push(n); renderMem();
    document.getElementById('rpn-' + n.id)?.focus();
    return;
  }
  const jump = e.target.closest('[data-jump]');
  if (jump) {
    const i = c.messages.findIndex(m => m.id === jump.dataset.jump);
    if (i < c.messages.length - rp.shownLimit) { rp.shownLimit = c.messages.length - i + 10; renderChat(); }
    const el = msgsEl.querySelector(`[data-mid="${CSS.escape(jump.dataset.jump)}"]`);
    if (el) { stick = false; el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); }
    if (!wideMem.matches) setMem(false);
    return;
  }
  const un = e.target.closest('[data-unpin]');
  if (un) { const m = c.messages.find(x => x.id === un.dataset.unpin); if (m) { m.pinned = false; saveChat(c); renderChat(); renderMem(); } return; }
  const del = e.target.closest('[data-ndel]');
  if (del) {
    const i = c.memory.notes.findIndex(n => n.id === del.dataset.ndel), n = c.memory.notes[i];
    c.memory.notes.splice(i, 1); saveChat(c); renderMem(); updateMeter(c);
    if (n.text) toast('Deleted the note.', { action: { label: 'Undo', fn: () => { c.memory.notes.splice(i, 0, n); saveChat(c); renderMem(); } } });
  }
});
$('#rpMemBody').addEventListener('change', e => {
  const c = curChat(); if (!c) return;
  const t = e.target;
  if (t.id === 'rpAuto') { c.memory.auto = t.checked; saveChat(c); if (t.checked) maybeRemember(c); return; }
  if (t.id === 'rpScene') { c.memory.scene = t.value.trim(); c.memory.sceneByYou = !!c.memory.scene; }
  else if (t.id === 'rpScen') c.scenario = t.value.trim();
  else if (t.dataset.nt) {
    const n = c.memory.notes.find(x => x.id === t.dataset.nt);
    if (n) { n.text = t.value.trim(); n.byYou = true; n.updated = Date.now(); if (!n.text) c.memory.notes = c.memory.notes.filter(x => x !== n); }
  } else if (t.dataset.nk) { const n = c.memory.notes.find(x => x.id === t.dataset.nk); if (n) n.kind = t.value; }
  else if (t.dataset.nkeep) { const n = c.memory.notes.find(x => x.id === t.dataset.nkeep); if (n) n.keep = t.checked; }
  else return;
  delete c.ctx; saveChat(c); updateMeter(c);
  if (t.dataset.nk || (t.dataset.nt && !t.value.trim())) renderMem();
});

// ==== Pictures (ComfyUI)
function picModels() {
  const out = [];
  if ([...$('#qUnet').options].some(o => o.value)) out.push([QWEN, 'Qwen Image 2.1']);
  if (sdxlCkpt()) out.push([BUILTIN, `Checkpoint: ${sdxlCkpt().replace(/\.(safetensors|ckpt)$/i, '')}`]);
  for (const w of workflows) out.push([w.id, `Custom: ${w.name}`]);
  return out;
}
const animeCkpt = () => /illustrious|pony|anime|noob|wai/i.test(sdxlCkpt());
function defaultPicModel(p) {
  const list = picModels().map(x => x[0]);
  if (p.look?.style === 'anime' && list.includes(BUILTIN) && animeCkpt()) return BUILTIN;
  return list.includes(QWEN) ? QWEN : list[0] || QWEN;
}
/** A picture prompt written from the Look fields (tags for anime checkpoints, sentences for everything else). */
function portraitPrompt(p, wf, frame = 'portrait') {
  const L = p.look || {};
  const v = k => (L[k] || '').trim();
  const details = v('description').replace(/\s*\n+\s*/g, ' ').replace(/[.;,\s]+$/, '');   // the Other details box
  if (wf === BUILTIN && animeCkpt()) {
    const g = /\b(woman|girl|female|feminine|lady)\b/i.test(v('gender')) ? '1girl' : /\b(man|boy|male|masculine|guy)\b/i.test(v('gender')) ? '1boy' : /\b(non-?binary|androgynous)\b/i.test(v('gender')) ? '1other, androgynous' : '';
    const hairTags = hairOf(L).split(/\s*,\s*/).filter(Boolean).map(x => /\b(hair|ponytail|twintails|braids?|bun|bald)\b/i.test(x) ? x : `${x} hair`);
    return ['masterpiece', 'best quality', g, 'solo', ...hairTags,
      v('eyes') && `${v('eyes')} eyes`, v('outfit'), details.replace(/\s*[.;]\s+/g, ', '),
      { portrait: 'portrait, upper body', half: 'cowboy shot', full: 'full body, standing' }[frame], 'looking at viewer', 'simple background'].filter(Boolean).join(', ');
  }
  // short on purpose: who, hair, eyes and outfit. Pose, place and mood are yours to add.
  const numAge = /^\d+$/.test(v('age'));
  const sex = v('gender'), noun = /^(female|male|non-?binary|androgynous)$/i.test(sex) ? `${sex} person` : sex || 'person';
  const who = `${numAge ? `${v('age')}-year-old ` : ''}${noun}`;
  const shot = { portrait: 'a head-and-shoulders portrait', half: 'a half-body portrait', full: 'a full-body picture' }[frame];
  const lead = L.style === 'anime' ? `An anime illustration, ${shot}` : L.style === 'other' && v('styleOther') ? `${v('styleOther')}, ${shot}` : shot.replace(/^./, ch => ch.toUpperCase());
  const s = [`${lead} of ${/^[aeiou]/i.test(who) ? 'an' : 'a'} ${who}.`];
  if (hairOf(L)) s.push(`Hair: ${hairOf(L)}.`);
  if (v('eyes')) s.push(`Eyes: ${v('eyes')}.`);
  if (v('outfit')) s.push(`Wearing ${v('outfit')}.`);
  if (details) s.push(`${details}.`);
  s.push('Soft light, simple background.');
  return s.join(' ').replace(/\.\./g, '.');
}
// The portrait, sent quietly with every created picture: a picture chosen in the app, or Lumi's bundled one.
const refUrl = p => p.portrait ? imgUrl(p.id, p.portrait) : p.id === LUMI_ID ? LUMI_PORTRAIT : '';

// ---- portrait maker: a portrait written from the Look fields, any picture model
function picState(p) {
  const key = p.id === LUMI_ID ? LS.get('rpLumiPic', {}) : p.image || {};
  const wf = picModels().some(x => x[0] === key.model) ? key.model : defaultPicModel(p);
  const frame = key.frame || 'portrait';
  const loras = (key.loras || []).map(l => ({ name: l.name, strength: +l.strength }));
  return { wf, frame, loras, prompt: key.prompt || portraitPrompt(p, wf, frame) };
}
function readPicForm(p) {
  const s = picState(p);
  s.wf = $('#rpPicModel').value || s.wf; s.frame = $('#rpPicFrame').value;
  s.loras = loraSets.portrait.map(l => ({ ...l }));
  s.prompt = $('#rpPicPrompt').value;
  return s;
}
async function storePicState(p, s) {
  const rec = { model: s.wf, frame: s.frame, prompt: s.prompt, loras: s.loras || [] };
  if (p.id === LUMI_ID) { LS.set('rpLumiPic', rec); return; }
  const stored = rp.stored.get(p.id); if (!stored) return;
  stored.image = rec;
  if (wiz?.persona?.id === p.id) wiz.persona.image = rec;
  try { await savePersona(stored); } catch { /* kept in the page; saved with the next change */ }
}

// ---- Create a picture: Qwen Image 2.1, always guided by the portrait (never shown); shared by the character page and the chat
const SHAPES = { tall: [832, 1216], square: [1024, 1024], wide: [1216, 832] };
const SHAPE_NAMES = { tall: 'Tall', square: 'Square', wide: 'Wide' };
// put in front of your words, so the model keeps the person from the portrait
const LIKENESS = 'The same person as in image 1, with the same face, hair, eye colour and build.';
// ---- Picture model: any model ComfyUI has can be picked, but only Qwen Image 2.1 can read the portrait as a
// reference (Lumi's recipe uses its own nodes). The others are listed apart, and picking one says so and stops Make.
const CAN_REF = /qwen[\s_-]*image[\s_-]*2[._]?1/i;
const fileName = f => String(f).split(/[\\/]/).pop().replace(/\.(safetensors|gguf|ckpt|pt|pth|bin)$/i, '');
function createModels() {   // [{ v, label, ok }]: '' = the Images tab's Qwen image model
  const cur = $('#qUnet').value;
  const out = [{ v: '', label: `Images tab setting${cur ? ` (${fileName(cur)})` : ''}`, ok: CAN_REF.test(cur || '') }];
  for (const f of [...$('#qUnet').options].map(o => o.value).filter(Boolean)) out.push({ v: 'unet:' + f, label: fileName(f), ok: CAN_REF.test(f) });
  for (const c of comfy.ckpts || []) out.push({ v: 'ckpt:' + c, label: `Checkpoint: ${fileName(c)}`, ok: false });
  for (const w of workflows) out.push({ v: 'wf:' + w.id, label: `Custom: ${w.name}`, ok: false });
  return out;
}
const createModel = v => { const all = createModels(); return all.find(m => m.v === v) || all[0]; };
function modelOptionsHtml(v) {
  const all = createModels(), cur = createModel(v).v;
  const opt = m => `<option value="${esc(m.v)}"${m.v === cur ? ' selected' : ''}>${esc(m.label)}</option>`;
  const ok = all.filter(m => m.ok), no = all.filter(m => !m.ok);
  return (ok.length ? `<optgroup label="Can use the portrait">${ok.map(opt).join('')}</optgroup>` : '') +
    (no.length ? `<optgroup label="Can't use the portrait">${no.map(opt).join('')}</optgroup>` : '');
}
function createState(p) {
  const k = (p.id === LUMI_ID ? LS.get('rpLumiCreate', {}) : p.create) || {};
  return { prompt: k.prompt || '', shape: SHAPES[k.shape] ? k.shape : 'tall', count: Math.min(4, Math.max(1, +k.count || 1)),
    steps: Math.min(60, Math.max(8, +k.steps || 25)), seed: -1, model: k.model || '', loras: (k.loras || []).map(l => ({ name: l.name, strength: +l.strength })) };
}
function readCreate(box, p) {
  const s = createState(p), q = sel => box.querySelector(sel);
  s.prompt = q('[data-cf="prompt"]').value;
  s.shape = q('[data-cf="shape"]:checked')?.value || s.shape;
  s.count = Math.min(4, Math.max(1, +q('[data-cf="count"]').value || 1));
  s.model = q('[data-cf="model"]')?.value ?? s.model;
  s.steps = Math.min(60, Math.max(8, +q('[data-cf="steps"]').value || 25));
  const seed = q('[data-cf="seed"]').value.trim();
  s.seed = seed === '' || isNaN(+seed) ? -1 : Math.max(0, Math.floor(+seed));
  s.loras = loraSets.create.map(l => ({ ...l }));
  return s;
}
async function storeCreate(p, s, where) {
  // the chat's prompt is about one moment: only the character page keeps its prompt
  const rec = { prompt: where === 'page' ? s.prompt : createState(p).prompt, shape: s.shape, count: s.count, steps: s.steps, model: s.model, loras: s.loras };
  if (p.id === LUMI_ID) { LS.set('rpLumiCreate', rec); return; }
  const stored = rp.stored.get(p.id); if (!stored) return;
  stored.create = rec;
  try { await savePersona(stored); } catch { /* kept in the page; saved with the next change */ }
}
function createPanelHtml(p, where, draft = null) {
  const s = createState(p), name = nameOf(p);
  if (draft) Object.assign(s, draft);
  loraSets.create = s.loras;
  const id = k => `rpc-${where}-${k}`;
  const prompt = where === 'page' ? s.prompt : draft?.prompt || '';
  return `<div class="rp-create" data-where="${where}" data-pid="${esc(p.id)}">
    ${where === 'page' ? '<h4 class="rp-sub">Create a picture</h4>'
      : `<div class="rp-create-head"><h3>Picture of this scene</h3><button type="button" class="btn ghost tiny" data-cr="close" data-asset="A013">Close</button></div>`}
    <div class="svc-note" data-cr-note role="status" hidden></div>
    <div class="rp-label-row"><label for="${id('prompt')}">What happens in the picture</label>
      <button type="button" class="btn tiny" data-cr="write" data-asset="A033" title="${where === 'chat' ? 'Your roleplay model writes the prompt again from the latest messages' : 'Your chat model turns a short idea into a full picture prompt'}">${where === 'chat' ? 'Rewrite from the scene' : 'Write with AI'}</button></div>
    <textarea id="${id('prompt')}" class="input" rows="3" data-cf="prompt" placeholder="e.g. reading by a fire, wrapped in a blanket, late at night">${esc(prompt)}</textarea>
    <p class="field-hint flush">${esc(name)}'s face and look stay the same, so describe the moment: pose, place, clothes, light and mood. For a chat background, choose Wide.</p>
    <div class="grid2">
      <fieldset class="rp-choice"><legend>Shape</legend><div class="rp-opts">${Object.keys(SHAPES).map(k => `<label><input type="radio" name="${id('shape')}" data-cf="shape" value="${k}"${k === s.shape ? ' checked' : ''}> ${SHAPE_NAMES[k]}</label>`).join('')}</div></fieldset>
      <div><label for="${id('count')}">How many</label><select id="${id('count')}" class="input" data-cf="count">${[1, 2, 3, 4].map(n => `<option${n === s.count ? ' selected' : ''}>${n}</option>`).join('')}</select></div>
    </div>
    <label for="${id('model')}">Picture model</label>
    <select id="${id('model')}" class="input" data-cf="model" title="Only Qwen Image 2.1 models can use the portrait, which keeps the face the same">${modelOptionsHtml(s.model)}</select>
    ${lorasHtml('create', `${id('lora')}`)}
    <details class="rp-fold rp-form-fold"><summary>Advanced <span class="muted">(optional)</span></summary>
      <div class="grid2">
        <div><label for="${id('seed')}">Seed</label><input id="${id('seed')}" class="input" type="number" min="0" step="1" data-cf="seed" placeholder="Random"></div>
        <div><label for="${id('steps')}">Steps</label><input id="${id('steps')}" class="input" type="number" min="8" max="60" step="1" data-cf="steps" value="${s.steps}"></div>
      </div>
      <p class="field-hint flush">The same seed and prompt make the same picture again. More steps take longer and add a little detail.</p>
    </details>
    <div class="rp-pic-acts">
      <button type="button" class="btn" data-cr="make" data-asset="A007">${where === 'chat' ? 'Make the picture' : 'Make pictures'}</button>
      <span class="muted small" data-cr-status role="status"></span>
    </div>
  </div>`;
}
/** Why the Make button can't run, as a sentence, or '' when it can. */
function createBlock(p, where, model = '') {
  if (svcState.comfy !== 'online') return '';   // the service note above says it
  if (!refUrl(p)) return where === 'chat' ? `${nameOf(p)} needs a portrait first. Open ${nameOf(p)}'s page to make or upload one, or press "Use as portrait" on a picture.`
    : 'Choose a portrait first: make one under New portrait, upload one, or press "Use as portrait" on a picture above.';
  if (!createModels().some(m => m.ok)) return picModels().length ? 'Pictures like this need Qwen Image 2.1 in ComfyUI. Install it, then try again.' : '';
  const m = createModel(model);
  if (!m.ok) return `${m.label} can't use ${nameOf(p)}'s portrait as a reference, so its pictures wouldn't look like ${nameOf(p)}. Choose a model under "Can use the portrait".`;
  return '';
}
function updateCreate(box) {
  const p = persona(box.dataset.pid); if (!p) return;
  const note = box.querySelector('[data-cr-note]');
  svcNote(note, 'comfy');
  const why = createBlock(p, box.dataset.where, box.querySelector('[data-cf="model"]')?.value);
  if (why && note.hidden) { note.hidden = false; note.textContent = why; }
  const make = box.querySelector('[data-cr="make"]');
  const stop = pageDraw && box.dataset.where === 'page';   // the page's own pictures are drawing: the button stops them
  setLabel(make, stop ? 'Stop' : box.dataset.where === 'chat' ? 'Make the picture' : 'Make pictures');
  make.dataset.asset = stop ? 'A013' : 'A007';
  make.disabled = !stop && (svcState.comfy !== 'online' || picBusy || !!why);
}
/** Draws the pictures with the portrait as a hidden reference and keeps them with the character. Returns the new file names. */
async function createPictures(p, s, onStatus, chatId, messageId) {
  onStatus('Preparing…');
  const ref = await refFromAppImage(refUrl(p));
  const [width, height] = SHAPES[s.shape];
  const said = s.prompt.trim().replace(/[.\s]*$/, '.');
  const m = createModel(s.model);
  if (!m.ok) throw new Error(`${m.label} can't use the portrait as a reference. Choose a model under "Can use the portrait".`);
  const req = { ...readImageForm(), ...(m.v.startsWith('unet:') ? { unet: m.v.slice(5) } : {}), mode: 'create', wf: QWEN, refs: [ref], width, height, batch: s.count, loras: s.loras, seed: s.seed, noSave: true,
    overrideSize: true, steps: s.steps, cfg: 1, sampler: 'euler', scheduler: 'simple', negative: '', prompt: `${LIKENESS} ${said}` };
  const meta = seed => ({ prompt: said, seed, model: 'Qwen Image 2.1', kind: 'picture', chat: chatId || undefined,
    loras: s.loras.map(l => `${l.name.split(/[\\/]/).pop()} ${l.strength}`).join(', ') || undefined });
  req.watch = { view: 'roleplay', label: `${nameOf(p)}: ${said.slice(0, 60)}`, persona: { id: p.id, meta: meta(), chat: chatId, message: messageId } };
  const res = await generateImages(req, onStatus);
  onStatus('Saving to the character…');
  const files = [];
  let r;
  for (const im of res.images) {
    const q = new URLSearchParams(im.url.split('?')[1]);
    r = await apiPatient('/api/rp/do', { json: { action: 'image_from_comfy', prompt_id: res.promptId, persona: p.id, filename: q.get('filename'), subfolder: q.get('subfolder') || '',
      type: q.get('type') || 'temp', meta: meta(res.seed) } });
    files.push(r.image.file);
  }
  if (r) applyImages(p, r);
  return { files, secs: res.secs };
}
let pageDraw = false;   // pictures from the character page are drawing
async function makeOnPage(box, p) {
  if (pageDraw) { cancelImage(); return; }
  if (picBusy) return;
  const s = readCreate(box, p);
  if (!s.prompt.trim()) { toast('Describe what happens in the picture first, e.g. "reading by a fire, late at night".'); box.querySelector('[data-cf="prompt"]').focus(); return; }
  await storeCreate(p, s, 'page');
  picBusy = pageDraw = true; updatePicOffline();
  const status = () => $('.rp-create[data-where="page"] [data-cr-status]');
  try {
    const r = await createPictures(p, s, t => { const st = status(); if (st) st.textContent = t; });
    const st = status(); if (st) st.textContent = `Made ${r.files.length} picture${r.files.length > 1 ? 's' : ''} in ${r.secs}s`;
  } catch (err) {
    const st = status(); if (st) st.textContent = '';
    if (err.message !== 'Cancelled') toastError("Couldn't make the pictures", /under Model/.test(err.message) ? new Error(err.message + ' (on the Images tab)') : err);
  } finally { picBusy = pageDraw = false; updatePicOffline(); }
}
async function writeIdea(box, p, btn) {
  const ta = box.querySelector('[data-cf="prompt"]');
  if (!ta.value.trim()) { toast('Write a short idea first, e.g. "at the beach at sunset".'); ta.focus(); return; }
  const model = settings.enhanceModel || $('#chatModel').value;
  if (!model) return toastError(null, 'No chat model is available to write the prompt. Is Ollama running?');
  btn.disabled = true; const label = btn.textContent; setLabel(btn, 'Writing…');
  try {
    let out = await ollamaOnce(model, [
      { role: 'system', content: `You write prompts for a picture model that already knows exactly what the person looks like (face, hair, eyes, build), so never describe those. Turn the idea into ONE short English paragraph (25 to 70 words) describing what a camera sees: pose, expression, clothes, place, light, time of day, mood and framing (close-up, half body, full body or wide shot). Refer to the person as "she", "he" or "they" to match their gender (${(p.look?.gender || 'not given').slice(0, 60)}), never by name. No text or captions in the picture. Output only the paragraph.` },
      { role: 'user', content: ta.value.trim() },
    ], { maxTokens: 300, temperature: 0.7 });
    out = splitThink(out).rest.replace(/^["'`]+|["'`]+$/g, '').replace(/^(prompt|here.*?):\s*/i, '').trim();
    if (out) { const old = ta.value; ta.value = out; storeCreate(p, readCreate(box, p), box.dataset.where); toast('Prompt expanded.', { action: { label: 'Undo', fn: () => { ta.value = old; } } }); }
  } catch (err) { toastError("Couldn't write the prompt", err); }
  finally { btn.disabled = false; setLabel(btn, label); }
}

// ---- LoRA rows, one list per panel kind ("portrait" maker, "create" panel)
const loraSets = { portrait: [], create: [] };
const loraFamily = set => set === 'create' ? 'qwen21' : $('#rpPicModel')?.value === QWEN ? 'qwen21' : $('#rpPicModel')?.value === BUILTIN ? 'sdxl' : null;
function lorasHtml(set, addId, hint = '(optional; a character LoRA keeps the face steady)') {
  return `<div class="rp-loras" data-set="${set}">
      <label for="${addId}">LoRAs <span class="muted">${hint}</span></label>
      <div class="rp-lora-rows">${loraRowsHtml(set)}</div>
      <select id="${addId}" class="input mt-2 rp-lora-add">${loraAddHtml(set)}</select>
    </div>`;
}
function loraRowsHtml(set) {
  const fam = loraFamily(set);
  return loraSets[set].map((l, i) => {
    const m = loraMeta(l.name), short = esc(l.name.split(/[\\/]/).pop().replace(/\.safetensors$/, ''));
    const note = loraNote(loraBase(l.name), fam);
    const gone = allLoras.length && !allLoras.includes(l.name);
    const warn = gone ? '<small data-asset="A031">Problem: ComfyUI no longer has this LoRA. Remove it, or put the file back.</small>'
      : note ? `<small data-asset="A031">${esc(note)}</small>` : '';
    return `<div class="lora-row" title="${esc(l.name)}${m?.trigger ? ' · trigger: ' + esc(m.trigger) : ''}">
      <span class="ellipsis text-2">${short}${m?.trigger ? ` <span class="muted">(${esc(m.trigger)})</span>` : ''}</span>
      <input type="range" min="0" max="1.5" step="0.05" value="${Math.min(1.5, Math.max(0, l.strength))}" data-rlr="${i}" aria-label="Strength of ${short}">
      <input type="number" class="input lora-num" min="-2" max="3" step="0.05" value="${l.strength}" data-rln="${i}" aria-label="Strength of ${short}, typed">
      <button type="button" class="x" data-rlx="${i}" title="Remove" aria-label="Remove ${short}" data-asset="A013">Remove</button>${warn}</div>`;
  }).join('');
}
function loraAddHtml(set) {
  if (!allLoras.length) return `<option value="">${svcState.comfy === 'online' ? 'No LoRAs yet: make one in the LoRA tab' : 'LoRAs show up once ComfyUI is running'}</option>`;
  return '<option value="">Add a LoRA…</option>' + allLoras.filter(n => !loraSets[set].some(l => l.name === n))
    .map(n => { const m = loraMeta(n); return `<option value="${esc(n)}">${esc(n.replace(/\.safetensors$/, ''))}${m ? ` · ${MODEL_TYPES[m.family]?.short || 'SDXL'}` : ''}</option>`; }).join('');
}
function refreshLoras(box) {
  for (const b of box ? [box] : $$('.rp-loras')) {
    b.querySelector('.rp-lora-rows').innerHTML = loraRowsHtml(b.dataset.set);
    b.querySelector('.rp-lora-add').innerHTML = loraAddHtml(b.dataset.set);
  }
}
/** Saves the panel a LoRA box belongs to. */
function storeLoraOwner(box) {
  const panel = box.closest('.rp-create');
  if (panel) { const p = persona(panel.dataset.pid); if (p) storeCreate(p, readCreate(panel, p), panel.dataset.where); return; }
  const p = picHostPersona(box); if (p) storePicState(p, readPicForm(p));
}
document.addEventListener('change', e => {
  const t = e.target, box = t.closest?.('.rp-loras'); if (!box) return;
  const list = loraSets[box.dataset.set];
  if (t.matches('.rp-lora-add')) { if (!t.value) return; list.push({ name: t.value, strength: 0.8 }); refreshLoras(box); }
  else if (t.dataset.rln != null) t.value = list[+t.dataset.rln]?.strength ?? t.value;
  else if (t.dataset.rlr == null) return;
  storeLoraOwner(box);
});
document.addEventListener('input', e => {
  const t = e.target, box = t.closest?.('.rp-loras'); if (!box) return;
  const list = loraSets[box.dataset.set];
  if (t.dataset.rlr != null) {
    const i = +t.dataset.rlr, v = Math.round(+t.value * 100) / 100;
    list[i].strength = v;
    const n = box.querySelector(`[data-rln="${i}"]`); if (n) n.value = v;
  } else if (t.dataset.rln != null) {
    if (t.value === '' || isNaN(+t.value)) return;   // mid-typing
    const i = +t.dataset.rln, v = Math.max(-2, Math.min(3, +t.value));
    list[i].strength = v;
    const sl = box.querySelector(`[data-rlr="${i}"]`); if (sl) sl.value = Math.min(1.5, Math.max(0, v));
  }
});
document.addEventListener('click', e => {
  const x = e.target.closest?.('[data-rlx]'), box = x?.closest('.rp-loras'); if (!box) return;
  loraSets[box.dataset.set].splice(+x.dataset.rlx, 1); refreshLoras(box); storeLoraOwner(box);
});

// ---- the Create panel's own controls (page and chat)
document.addEventListener('change', e => {
  const t = e.target, box = t.closest?.('.rp-create'); if (!box || t.closest('.rp-loras')) return;
  const p = persona(box.dataset.pid); if (!p) return;
  if (t.matches('[data-cf="shape"], [data-cf="count"], [data-cf="steps"], [data-cf="prompt"], [data-cf="model"]')) storeCreate(p, readCreate(box, p), box.dataset.where);
  if (t.matches('[data-cf="model"]')) updateCreate(box);
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-cr]'), box = b?.closest('.rp-create'); if (!box) return;
  const p = persona(box.dataset.pid); if (!p) return;
  if (b.dataset.cr === 'make') box.dataset.where === 'chat' ? makeInChat(box, p) : makeOnPage(box, p);
  else if (b.dataset.cr === 'write') box.dataset.where === 'chat' ? draftScene(curChat(), box) : writeIdea(box, p, b);
  else if (b.dataset.cr === 'close') closeScene();
});

// ---- the Pictures section: grid, Create a picture (character page only) and the portrait maker
let picBusy = false;
function renderPics(host, p) {
  if (!host) return;
  const s = picState(p), list = picModels(), name = nameOf(p);
  const page = host.id === 'rpPagePics';
  loraSets.portrait = s.loras;
  const imgs = p.images || [];
  host.dataset.pid = p.id;
  const maker = `<div class="rp-label-row"><label for="rpPicPrompt">Portrait prompt</label>
      <span class="row gap"><button type="button" class="btn tiny" data-pic="rebuild" title="Write the prompt again from the Appearance fields">Rebuild from appearance</button>
      <button type="button" class="btn tiny" data-pic="enhance" data-asset="A033" title="Your chat model turns the appearance into a short picture prompt">Write with AI</button></span></div>
    <textarea id="rpPicPrompt" class="input" rows="4">${esc(s.prompt)}</textarea>
    <div class="grid2">
      <div><label for="rpPicModel">Picture model</label><select id="rpPicModel" class="input">${list.length ? list.map(([v, t]) => `<option value="${esc(v)}"${v === s.wf ? ' selected' : ''}>${esc(t)}</option>`).join('') : `<option value="">${svcState.comfy === 'online' ? '(loading the models from ComfyUI…)' : '(start ComfyUI to see these)'}</option>`}</select></div>
      <div><label for="rpPicFrame">Framing</label><select id="rpPicFrame" class="input">
        <option value="portrait"${s.frame === 'portrait' ? ' selected' : ''}>Head and shoulders</option><option value="half"${s.frame === 'half' ? ' selected' : ''}>Half body</option><option value="full"${s.frame === 'full' ? ' selected' : ''}>Full body</option></select></div>
    </div>
    ${lorasHtml('portrait', 'rpLoraAdd')}
    <div class="rp-pic-acts">
      <button type="button" class="btn" data-pic="make" data-asset="A007">Make a portrait</button>
      <label class="btn ghost" data-asset="A016">Upload a picture<input type="file" accept="image/png,image/jpeg,image/webp" hidden data-pic="upload" aria-label="Upload a picture of ${esc(name)}"></label>
      <span class="muted small" id="rpPicStatus" role="status"></span>
    </div>`;
  host.innerHTML = `<div class="rp-pics">
    ${imgs.length ? `<div class="rp-pic-grid">${imgs.slice().reverse().map(im => `<div class="rp-pic${im.file === p.portrait ? ' on' : ''}">
        <img src="${imgUrl(p.id, im.file, 384)}" data-full="${imgUrl(p.id, im.file)}" data-info="${esc(im.kind === 'picture' ? im.prompt || '' : '')}" alt="${esc(im.kind === 'picture' ? `Picture of ${name}` : im.kind === 'reference' ? `Reference picture of ${name}` : `Portrait of ${name}`)}" loading="lazy">
        ${im.file === p.portrait ? '<span class="tag">Portrait</span>' : `<button type="button" class="rp-use" data-use="${esc(im.file)}" data-asset="A030">Use as portrait</button>`}
        ${chatBgOf(p) === im.file ? `<button type="button" class="rp-bgset on" data-bg="" aria-pressed="true" title="Stop showing this picture behind ${esc(name)}'s chats">Background</button>`
          : `<button type="button" class="rp-bgset" data-bg="${esc(im.file)}" aria-pressed="false" data-asset="A007" aria-label="Use as chat background" title="Show this picture behind ${esc(name)}'s chats (Wide pictures only)">Use as chat background</button>`}
        <button type="button" class="rp-pic-del" data-pdel="${esc(im.file)}" aria-label="Delete this picture" title="Delete this picture" data-asset="A018">Delete</button></div>`).join('')}</div>`
      : `<div class="rp-pic-none"><p>No pictures of ${esc(name)} yet.</p></div>`}
    <div id="rpPicOffline" class="svc-note" role="status" hidden></div>
    <p id="rpPicNoComfy" class="muted small" hidden>Pictures are drawn by ComfyUI on this PC. Without it, you can upload a picture now or add one later.</p>
    ${page ? createPanelHtml(p, 'page') + `<details class="rp-fold rp-form-fold rp-newportrait"${refUrl(p) ? '' : ' open'}><summary>New portrait <span class="muted">(from the appearance, with any picture model)</span></summary>${maker}</details>` : maker}
  </div>`;
  updatePicOffline();
}
function updatePicOffline() {
  const note = $('#rpPicOffline');
  if (note) {
    svcNote(note, 'comfy');
    const down = svcState.comfy !== 'online', wf = $('#rpPicModel')?.value;
    $('#rpPicNoComfy').hidden = !down;
    $$('[data-pic="make"]').forEach(b => { b.disabled = down || picBusy || !wf; });
  }
  $$('.rp-create').forEach(updateCreate);
}
// ComfyUI reports its models a moment after the page loads (and again when it comes back): redraw open panels
window.rpComfyChanged = () => {
  for (const host of $$('[data-pid]')) if (host.querySelector(':scope > .rp-pics')) { const p = picHostPersona(host); if (p) renderPics(host, p); }
  const sc = $('#rpScenePanel .rp-create');
  if (sc) { const ms = sc.querySelector('[data-cf="model"]'); if (ms) ms.innerHTML = modelOptionsHtml(ms.value); refreshLoras(sc.querySelector('.rp-loras')); updateCreate(sc); }
};
function picHostPersona(el) { const host = el.closest('[data-pid]'); return host ? persona(host.dataset.pid) || (wiz?.persona?.id === host.dataset.pid ? wiz.persona : null) : null; }
function rerenderPics(p) {
  const fresh = persona(p.id) || p;
  for (const host of $$(`#rpPagePics[data-pid="${CSS.escape(p.id)}"], #rpWizPics[data-pid="${CSS.escape(p.id)}"]`)) renderPics(host, fresh);
  renderSide();
  if (rp.view.mode === 'chat') renderChat();
  const head = $('#rpPicsH .muted'); if (head) head.textContent = fresh.images?.length || 0;
}
function applyImages(p, r) {
  const rec = p.id === LUMI_ID ? (rp.stored.get(LUMI_ID) || { id: LUMI_ID, kind: 'lumi' }) : rp.stored.get(p.id);
  if (rec) { rec.images = r.images; rec.portrait = r.portrait; rp.stored.set(p.id, rec); }
  if (wiz?.persona?.id === p.id) { wiz.persona.images = r.images; wiz.persona.portrait = r.portrait; }
  rerenderPics(p);
  if (rp.view.mode === 'char' && rp.view.id === p.id) {   // the big portrait at the top
    const fold = $('.rp-newportrait')?.open, y = $('#rpCharPage').scrollTop; renderCharPage();
    if (fold != null && $('.rp-newportrait')) $('.rp-newportrait').open = fold;
    $('#rpCharPage').scrollTop = y;
  }
}
document.addEventListener('change', async e => {
  const t = e.target;
  if (!t.closest?.('.rp-pics') || t.closest('.rp-create, .rp-loras')) return;
  const p = picHostPersona(t); if (!p) return;
  if (t.id === 'rpPicModel' || t.id === 'rpPicFrame') {
    const before = picState(p), st = readPicForm(p);
    if (st.prompt.trim() === portraitPrompt(p, before.wf, before.frame).trim()) { st.prompt = portraitPrompt(p, st.wf, st.frame); $('#rpPicPrompt').value = st.prompt; }   // untouched prompt follows the choice
    storePicState(p, st); updatePicOffline(); refreshLoras($('.rp-loras[data-set="portrait"]'));
  } else if (t.id === 'rpPicPrompt') storePicState(p, readPicForm(p));
  else if (t.dataset.pic === 'upload') {
    const f = t.files[0]; t.value = ''; if (!f) return;
    const data = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(f); });
    try { applyImages(p, await post('image_upload', { persona: p.id, data, meta: { source: 'upload', kind: p.portrait ? 'reference' : 'portrait' } })); toast('Added the picture.', { kind: 'ok' }); }
    catch (err) { toastError("Couldn't add the picture", err); }
  }
});
document.addEventListener('click', async e => {
  const t = e.target;
  if (!t.closest?.('.rp-pics') || t.closest('.rp-create, .rp-loras')) return;
  const img = t.closest('img[data-full]');
  if (img) { const list = $$('.rp-pic img', img.closest('.rp-pics')).map(x => ({ src: x.dataset.full, info: x.dataset.info || x.alt })); return openLightbox(img.dataset.full, img.dataset.info || img.alt, { list, index: list.findIndex(x => x.src === img.dataset.full) }); }
  const p = picHostPersona(t); if (!p) return;
  const use = t.closest('[data-use]'), del = t.closest('[data-pdel]'), b = t.closest('button[data-pic]');
  if (use) { try { applyImages(p, await post('image_portrait', { persona: p.id, file: use.dataset.use })); } catch (err) { toastError("Couldn't change the portrait", err); } return; }
  const bg = t.closest('[data-bg]'); if (bg) return setChatBg(p, bg.dataset.bg);
  if (del) {
    if (!await askConfirm(`The picture moves to Lumi's roleplay trash folder and no longer shows with ${nameOf(p)}.`, { title: 'Delete this picture?', ok: 'Delete', danger: true })) return;
    try { applyImages(p, await post('image_delete', { persona: p.id, file: del.dataset.pdel })); } catch (err) { toastError("Couldn't delete the picture", err); }
    return;
  }
  if (!b) return;
  if (b.dataset.pic === 'rebuild') {
    $('#rpPicPrompt').value = portraitPrompt(p, $('#rpPicModel').value, $('#rpPicFrame').value);
    storePicState(p, readPicForm(p));
  } else if (b.dataset.pic === 'enhance') enhancePicPrompt(p, b);
  else if (b.dataset.pic === 'make') makePicture(p);
});
async function enhancePicPrompt(p, btn) {
  const model = settings.enhanceModel || $('#chatModel').value;
  if (!model) return toastError(null, 'No chat model is available to write the prompt. Is Ollama running?');
  const wf = $('#rpPicModel').value, frame = $('#rpPicFrame').value;
  const tags = wf === BUILTIN && animeCkpt();
  btn.disabled = true; const label = btn.textContent; setLabel(btn, 'Writing…');
  try {
    let out = await ollamaOnce(model, [
      { role: 'system', content: tags
        ? 'You write prompts for an anime-style SDXL (Illustrious/Danbooru-tag) image model. Turn the character description into one prompt of comma-separated Danbooru-style tags starting with "masterpiece, best quality". Describe only what is visible: body, face, hair, eyes, clothing, pose, framing, background. Output only the prompt.'
        : 'You write prompts for a text-to-image model that understands long natural language. Turn the character description into ONE short English paragraph (30 to 60 words) describing a portrait of this character: style, framing, hair, eyes, clothing, expression and background. Describe only what is visible; never write the character\'s name. Output only the paragraph.' },
      { role: 'user', content: `Framing: ${{ portrait: 'head and shoulders', half: 'half body', full: 'full body' }[frame]}${p.look?.style ? `\nStyle: ${p.look.style}` : ''}\n\n${sheet({ look: p.look, who: { tagline: p.who?.tagline } }, 'the viewer').split('\n').slice(1).join('\n')}` },
    ], { maxTokens: 400, temperature: 0.7 });
    out = splitThink(out).rest.replace(/^["'`]+|["'`]+$/g, '').replace(/^(prompt|here.*?):\s*/i, '').trim();
    if (out) { $('#rpPicPrompt').value = out; storePicState(p, readPicForm(p)); }
  } catch (err) { toastError("Couldn't write the prompt", err); }
  finally { btn.disabled = false; setLabel(btn, label); }
}
async function makePicture(p) {
  if (picBusy) return;
  const status = $('#rpPicStatus');
  const st0 = readPicForm(p);
  const prompt = $('#rpPicPrompt').value.trim();
  if (!prompt) { toast('Write a portrait prompt first, or press Rebuild from appearance.'); return; }
  picBusy = true; updatePicOffline();
  const base = readImageForm();
  const [w, h] = st0.frame === 'full' ? [768, 1344] : [832, 1216];
  try {
    const req = { ...base, mode: 'create', wf: st0.wf || QWEN, prompt, negative: base.negative || DEFAULT_NEG, width: w, height: h,
      batch: 1, loras: st0.loras, seed: -1, noSave: true, overrideSize: true };
    if (req.wf === QWEN || req.wf === BUILTIN) { const d = { [QWEN]: [25, 1, 'euler', 'simple'], [BUILTIN]: [30, 6, 'dpmpp_2m', 'karras'] }[req.wf]; [req.steps, req.cfg, req.sampler, req.scheduler] = d; }
    if (req.wf === BUILTIN) req.ckpt = sdxlCkpt();
    const res = await generateImages(req, t => { status.textContent = t; });
    status.textContent = 'Saving to the character…';
    const q = new URLSearchParams(res.images[0].url.split('?')[1]);
    const r = await post('image_from_comfy', { persona: p.id, filename: q.get('filename'), subfolder: q.get('subfolder') || '', type: q.get('type') || 'temp',
      meta: { prompt: req.prompt, seed: res.seed, loras: st0.loras.map(l => `${l.name.split(/[\\/]/).pop()} ${l.strength}`).join(', ') || undefined, model: $('#rpPicModel').selectedOptions[0]?.textContent, kind: p.portrait ? 'reference' : 'portrait' } });
    applyImages(p, r);
    const st = $('#rpPicStatus'); if (st) st.textContent = `Done in ${res.secs}s`;
  } catch (err) {
    const st = $('#rpPicStatus'); if (st) st.textContent = '';
    if (err.message !== 'Cancelled') toastError("Couldn't make the portrait", /under Model/.test(err.message) ? new Error(err.message + ' (on the Images tab)') : err);
  } finally { picBusy = false; updatePicOffline(); }
}

// ---- Picture of this scene (roleplay chat)
let sceneDraw = null;   // { chatId, msgId } while a scene picture is drawing; replies wait for it
const SCENE_SCHEMA = { type: 'object', properties: { prompt: { type: 'string' }, shape: { type: 'string', enum: ['tall', 'square', 'wide'] } }, required: ['prompt', 'shape'] };
function openScene(c, again = null) {
  const host = $('#rpScenePanel'), p = persona(c.personaId); if (!p) return;
  closeBgPanel();
  host.innerHTML = createPanelHtml(p, 'chat', again);
  host.hidden = false;
  $('#rpScene').setAttribute('aria-expanded', 'true');
  const box = host.querySelector('.rp-create');
  updateCreate(box);
  if (!again) draftScene(c, box);
  else box.querySelector('[data-cf="prompt"]').focus();
}
function closeScene() {
  const host = $('#rpScenePanel');
  host.hidden = true; host.innerHTML = '';
  $('#rpScene').setAttribute('aria-expanded', 'false');
}
/** Your roleplay model writes the moment as a picture prompt and picks a shape. */
async function draftScene(c, box) {
  if (!c) return;
  const p = persona(c.personaId), name = nameOf(p), user = userName();
  const ta = box.querySelector('[data-cf="prompt"]'), btn = box.querySelector('[data-cr="write"]'), status = box.querySelector('[data-cr-status]');
  const model = $('#rpModel').value || c.model || settings.enhanceModel;
  if (!model) { status.textContent = ''; return toastError(null, 'No chat model is available to write the prompt. Is Ollama running? You can also write it yourself.'); }
  const msgs = c.messages.filter(sendable);
  if (!msgs.length && !c.scenario) { ta.focus(); status.textContent = 'The story hasn\'t started. Describe the picture yourself.'; return; }
  const L = p.look || {};
  const looks = [L.gender && `Gender: ${L.gender}`, L.age && `Age: ${L.age}`, L.outfit && `Usual outfit: ${L.outfit}`].filter(Boolean).join('\n') || '(not given)';
  const recent = msgs.slice(-6).map(m => `${m.role === 'user' ? user : name}: ${textOf(m).slice(-900)}`).join('\n\n');
  const scene = c.memory.scene?.trim() || (c.scenario ? fillNames(c.scenario, name, user) : '');
  ta.disabled = btn.disabled = true; const ph = ta.placeholder; ta.placeholder = 'Writing a prompt from the scene…'; ta.value = '';
  status.textContent = 'Writing a prompt from the scene…';
  try {
    const out = await ollamaOnce(model, [
      { role: 'system', content: `You turn the latest moment of a roleplay story into a prompt for a picture model. The picture model already knows exactly what ${name} looks like (face, hair, eyes, build), so never describe those. Refer to ${name} as "she", "he" or "they" to match their gender, never by name. Describe what a camera would see right now: pose, expression, clothes (only if the story changed them from the usual outfit), the place, light, time of day, mood and framing (close-up, half body, full body or wide shot). ${user} is the other person in the story. You don't know what ${user} looks like, so leave them out, or show only a hand, a shoulder or their back when the moment needs them. No names, no dialogue, no story summary, no text or captions in the picture. 25 to 70 words of plain English. Also pick the shape: "tall" for one person, "wide" for a place or two people, "square" otherwise.` },
      { role: 'user', content: `CHARACTER\n${looks}\n\nSCENE NOW\n${scene || '(not noted)'}\n\nLATEST MESSAGES\n${recent || '(none yet)'}` },
    ], { format: SCENE_SCHEMA, maxTokens: 400, temperature: 0.6 });
    let j = {}; try { j = JSON.parse(splitThink(out).rest); } catch { j = { prompt: splitThink(out).rest }; }
    if (!box.isConnected) return;
    ta.value = String(j.prompt || '').replace(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), 'the person').trim();
    const r = box.querySelector(`[data-cf="shape"][value="${SHAPES[j.shape] ? j.shape : 'tall'}"]`); if (r) r.checked = true;
    status.textContent = ta.value ? 'Edit the prompt if needed, then press Make the picture.' : '';
  } catch (err) { if (box.isConnected) status.textContent = ''; toastError("Couldn't write the prompt. You can write it yourself", err); }
  finally { if (box.isConnected) { ta.disabled = btn.disabled = false; ta.placeholder = ph; ta.focus(); } }
}
async function makeInChat(box, p) {
  const c = curChat(); if (!c || picBusy) return;
  if (abort) { toast('Wait for the reply to finish, then make the picture.'); return; }
  const s = readCreate(box, p);
  if (!s.prompt.trim()) { toast('Describe what happens in the picture first.'); box.querySelector('[data-cf="prompt"]').focus(); return; }
  storeCreate(p, s, 'chat');
  const m = { id: uid(), role: 'picture', ts: Date.now(), prompt: s.prompt.trim(), shape: s.shape, count: s.count, files: [], drawing: true, status: 'Preparing…' };
  c.messages.push(m);
  closeScene();
  sceneDraw = { chatId: c.id, msgId: m.id };
  picBusy = true; updatePicOffline();
  stick = true; renderChat(true);
  await saveChat(c, true);
  const paint = () => { const n = curChat() === c && msgsEl.querySelector(`[data-mid="${CSS.escape(m.id)}"] .rp-pic-status`); if (n) n.textContent = m.status; };
  try {
    const r = await createPictures(p, s, t => { m.status = t; paint(); }, c.id, m.id);
    m.files = r.files;
  } catch (err) {
    if (err.message === 'Cancelled') c.messages.splice(c.messages.indexOf(m), 1);
    else m.error = err.message;
  } finally {
    delete m.drawing; delete m.status;
    sceneDraw = null; picBusy = false; updatePicOffline();
    saveChat(c);
    if (curChat() === c) renderChat();
    renderSide();
  }
}
// ---- Chat background: one of the character's own pictures behind its chats (Lumi's choice stays in this browser,
// because the server keeps only her pictures). Only Wide pictures: 1216 × 832 is close to the shape of the chat
// area on a computer, so it is cut very little; Square and Tall would lose most of the picture.
const BG_MIN_RATIO = 1.3;
const chatBgOf = p => {
  const f = p ? (p.id === LUMI_ID ? LS.get('rpLumiBg', '') : p.chatBg) : '';
  return f && (p.images || []).some(i => i.file === f) ? f : '';   // a deleted picture is no background
};
function applyChatBg() {
  const view = $('#rpChatView'), c = curChat(), p = c && persona(c.personaId), f = chatBgOf(p);
  view.classList.toggle('has-bg', !!f);
  if (f) view.style.setProperty('--rp-bg', `url("${imgUrl(p.id, f)}")`); else view.style.removeProperty('--rp-bg');
  showBgLook(f ? bgLookOf(p) : BG_LOOK);
}
// Two settings kept per character, both in percent: how clearly the picture shows through the page colour, and how
// solid the backing of each message is.
const BG_LOOK = { show: 12, bubble: 100 };
let bgDrag = null;   // the sliders' positions while one is being moved, before they are saved
function bgLookOf(p) {
  const saved = bgDrag || (p.id === LUMI_ID ? LS.get('rpLumiBgLook', null) : p.chatBgLook) || {};
  const pct = k => Number.isFinite(saved[k]) ? Math.min(100, Math.max(0, saved[k])) : BG_LOOK[k];
  return { show: pct('show'), bubble: pct('bubble') };
}
function showBgLook({ show, bubble }) {
  const view = $('#rpChatView');
  view.style.setProperty('--rp-sheet', `${100 - show}%`);
  view.style.setProperty('--rp-bubble', `${bubble}%`);
  view.classList.toggle('bg-clear', show * (100 - bubble) > 3000);   // more than 30% of the picture comes through behind the words
}
async function saveBgLook(p, look) {
  bgDrag = null;
  if (p.id === LUMI_ID) LS.set('rpLumiBgLook', look);
  else {
    const rec = rp.stored.get(p.id); if (!rec) return;
    rec.chatBgLook = look;
    try { await savePersona(rec); } catch (e) { return toastError("Couldn't save the background settings", e); }
  }
  applyChatBg();
}
function openBgPanel() {
  const c = curChat(), p = c && persona(c.personaId), host = $('#rpBgPanel'); if (!p) return;
  closeScene();
  const name = esc(nameOf(p)), has = !!chatBgOf(p), look = bgLookOf(p);
  const slider = (key, label) => `<div class="rp-slider">
      <div class="rp-slider-top"><label for="rpBg-${key}">${label}</label><span class="muted" aria-hidden="true"></span></div>
      <input type="range" id="rpBg-${key}" data-bgk="${key}" min="0" max="100" step="1" value="${look[key]}" aria-describedby="rpBgNote"></div>`;
  host.innerHTML = `<div class="rp-bgset-panel">
    <div class="rp-create-head"><h3>Chat background</h3><button type="button" class="btn ghost tiny" data-bgp="close" data-asset="A013">Close</button></div>
    ${has ? `${slider('show', 'Picture visibility')}${slider('bubble', 'Bubble opacity')}
    <p class="field-hint flush" id="rpBgNote">Used in every chat with ${name}. If the words get hard to read, raise the bubble opacity.</p>
    <div class="rp-pic-acts"><button type="button" class="btn" data-bgp="default">Use the defaults</button><button type="button" class="btn ghost" data-bgp="remove">Remove background</button></div>`
    : `<p class="field-hint flush">Chats with ${name} have no background. Open ${name}'s page, find a Wide picture under Pictures and choose "Use as chat background".</p>
    <div class="rp-pic-acts"><button type="button" class="btn" data-bgp="page">Open ${name}'s page</button></div>`}
  </div>`;
  host.hidden = false;
  if (has) bgPanelSays();
  host.querySelector('input, [data-bgp="page"]').focus();
}
function closeBgPanel() { const host = $('#rpBgPanel'); host.hidden = true; host.innerHTML = ''; bgDrag = null; }
const bgPanelLook = () => Object.fromEntries($$('#rpBgPanel [data-bgk]').map(el => [el.dataset.bgk, +el.value]));
function bgPanelSays() {
  for (const el of $$('#rpBgPanel [data-bgk]')) { el.setAttribute('aria-valuetext', `${el.value}%`); el.closest('.rp-slider').querySelector('.muted').textContent = `${el.value}%`; }
}
$('#rpBgPanel').addEventListener('input', () => { bgDrag = bgPanelLook(); bgPanelSays(); showBgLook(bgDrag); });
$('#rpBgPanel').addEventListener('change', () => { const c = curChat(); if (c) saveBgLook(persona(c.personaId), bgPanelLook()); });
$('#rpBgPanel').addEventListener('click', e => {
  const act = e.target.closest('[data-bgp]')?.dataset.bgp, c = curChat(), p = c && persona(c.personaId); if (!act || !p) return;
  if (act === 'page') return openChar(p.id);
  if (act === 'default') {
    for (const el of $$('#rpBgPanel [data-bgk]')) el.value = BG_LOOK[el.dataset.bgk];
    bgPanelSays(); return saveBgLook(p, { ...BG_LOOK });
  }
  closeBgPanel(); $('#rpChatView .menu-btn').focus();
  if (act === 'remove') setChatBg(p, '');
});
async function setChatBg(p, file) {
  if (file) {
    let ratio = 0;
    try { const im = new Image(); im.src = imgUrl(p.id, file, 384); await im.decode(); ratio = im.naturalWidth / im.naturalHeight; } catch {}
    if (ratio && ratio < BG_MIN_RATIO) return toast(`This picture is ${ratio > 0.9 ? 'square' : 'tall'}, so a chat background would cut most of it away. Use a Wide picture: in Create a picture, choose Shape: Wide.`, { kind: 'warn' });
  }
  if (p.id === LUMI_ID) LS.set('rpLumiBg', file || '');
  else {
    const rec = rp.stored.get(p.id); if (!rec) return;
    if (file) rec.chatBg = file; else delete rec.chatBg;
    try { await savePersona(rec); } catch (e) { return toastError("Couldn't save the chat background", e); }
  }
  applyChatBg(); rerenderPics(persona(p.id) || p);
  toast(file ? `Chats with ${nameOf(p)} now show this picture behind them.` : `Chats with ${nameOf(p)} have no background now.`, { kind: 'ok' });
}
function picMsgHtml(c, m, i, p) {
  const name = nameOf(p), have = new Set((p.images || []).map(x => x.file));
  const files = (m.files || []).filter(f => have.has(f));
  let body;
  if (m.drawing) body = `<p class="rp-pic-wait"><span class="lamp working ai" aria-hidden="true"></span><span class="rp-pic-status">${esc(m.status || 'Drawing…')}</span></p>`;
  else if (m.error) body = `<p class="err" data-asset="A031">Problem: ${esc(m.error)}</p><p class="muted small">Press Make again to try once more.</p>`;
  else if (!files.length) body = `<p class="muted">This picture was deleted from ${esc(name)}'s pictures.</p>`;
  else body = `<div class="rp-msg-pics">${files.map(f => `<img src="${imgUrl(p.id, f, 512)}" data-full="${imgUrl(p.id, f)}" alt="${esc(m.prompt)}" loading="lazy">`).join('')}</div>`;
  const acts = m.drawing ? '<button data-ma="stoppic" data-asset="A013">Stop</button>'
    : '<button data-ma="again" data-asset="A020" title="Open the prompt again to change it or draw it once more">Make again</button>' +
      (files.length === 1 ? `<button data-ma="bg" data-asset="A007" title="Show this picture behind every chat with ${esc(name)} (Wide pictures only)">${chatBgOf(p) === files[0] ? 'Remove background' : 'Use as background'}</button>` : '') +
      '<button data-ma="del" data-asset="A018">Delete</button>';
  return `<div class="msg assistant rp-picmsg" data-mid="${esc(m.id)}" data-idx="${i}">
    <span class="rp-av-gap" aria-hidden="true"></span>
    <div class="body"><div class="who">Picture<span class="actions">${acts}</span></div>
    <div class="content">${body}</div></div></div>`;
}

// ==== Character wizard
let wiz = null;   // { persona, isNew, step, snap }
const getPath = (o, path) => path.split('.').reduce((a, k) => a?.[k], o);
const setPath = (o, path, v) => { const ks = path.split('.'); let a = o; for (const k of ks.slice(0, -1)) a = a[k] ??= {}; a[ks.at(-1)] = v; };
// ---- choices: lists, buttons and sliders, drawn from character-choices.js. A list saves plain text, like a box you type in.
const OWN = '__own';
const words2 = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
for (const box of $$('#rpForm [data-pick]')) {
  const groups = Object.entries(CHOICES.lists[box.dataset.pick]), id = 'pk' + box.dataset.pick.replace('.', '-');
  const lists = groups.map(([label, list], i) => `<label for="${id}${i}">${esc(label)}</label><select id="${id}${i}" class="input"><option value="">Not set</option>${
    list.map(o => `<option value="${esc(o)}">${esc(o[0].toUpperCase() + o.slice(1))}</option>`).join('')}<option value="${OWN}">Your own words…</option></select>`);
  const own = groups.map(([label]) => `<div class="rp-own" hidden><textarea class="input one-line" rows="1" maxlength="160" aria-label="${esc(label)}, in your own words" placeholder="In your own words"></textarea></div>`);
  box.innerHTML = groups.length > 1 ? lists.map((x, i) => `<div>${x}${own[i]}</div>`).join('') : lists[0] + own[0];
}
// Every list has its own box, which shows while "Your own words" is chosen in that list.
const pickParts = box => { const texts = $$('.rp-own textarea', box); return $$('select', box).map((sel, i) => ({ sel, text: texts[i], own: texts[i].parentElement })); };
const pickValues = box => pickParts(box).map(({ sel, text }) => sel.value === OWN ? text.value.trim() : sel.value);
const joinPicks = values => values.filter(Boolean).join(', ');
/** Whether a saved word is this choice, also under an older name (sameAs in character-choices.js). */
const isWord = (x, choice) => { const a = x.toLowerCase(), b = choice.toLowerCase(); return a === b || CHOICES.sameAs?.[a] === b; };
/** Which part of a saved text belongs to which list. Used for text saved before each list had its own box. */
function splitPick(sels, value) {
  const whole = String(value || '').trim(), out = sels.map(() => '');
  const choice = (s, x) => [...s.options].find(o => o.value && o.value !== OWN && isWord(x, o.value))?.value || '';
  if (sels.length === 1) return [choice(sels[0], whole) || whole];
  const words = words2(whole), at = words.map(x => {
    const i = sels.findIndex((s, k) => !out[k] && choice(s, x));
    if (i >= 0) out[i] = choice(sels[i], x);
    return i;
  });
  if (at.every(i => i < 0)) { out[0] = whole; return out; }
  let last = -1;   // other words go to the next list that is still empty, in the order they were written
  words.forEach((x, k) => {
    if (at[k] >= 0) { last = at[k]; return; }
    let i = out.findIndex((v, n) => n > last && !v);
    if (i < 0) i = out.findIndex(v => !v);
    if (i < 0) i = last < 0 ? 0 : last;
    out[i] = out[i] ? `${out[i]}, ${x}` : x; last = i;
  });
  return out;
}
function setPick(box, value, saved) {
  const parts = pickParts(box);
  const values = saved?.length === parts.length && joinPicks(saved) === value ? saved : splitPick(parts.map(x => x.sel), value);
  parts.forEach(({ sel, text, own }, i) => {
    const v = values[i], known = [...sel.options].some(o => o.value === v && v !== OWN);
    sel.value = known ? v : OWN; text.value = known ? '' : v; own.hidden = known;
  });
  box.dataset.was = value || ''; delete box.dataset.changed;
}
function readPick(box) {
  return box.dataset.changed ? joinPicks(pickValues(box)) : box.dataset.was || '';   // not touched: exactly the text it had
}
$('#rpForm').addEventListener('change', e => {
  const box = e.target.matches('select') && e.target.closest('[data-pick]'); if (!box) return;
  const { sel, text, own } = pickParts(box).find(x => x.sel === e.target);
  box.dataset.changed = 1;
  own.hidden = sel.value !== OWN;   // the words stay in the box, in case the list is set back
  if (!own.hidden) text.focus();
});
$('#rpForm').addEventListener('input', e => { const box = e.target.closest('.rp-own')?.closest('[data-pick]'); if (box) box.dataset.changed = 1; });
// Boxes for one line of text wrap when it is long, but take no line breaks of their own.
$('#rpForm').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && e.target.matches('.one-line')) e.preventDefault(); });
$('#rpForm').addEventListener('input', e => {
  const el = e.target; if (!el.matches('.one-line') || !/[\r\n]/.test(el.value)) return;
  const at = el.selectionStart; el.value = el.value.replace(/\r?\n/g, ' '); el.setSelectionRange(at, at);
}, true);

/** The buttons of one group. Words that are no longer in the list stay as buttons for a character who has them. */
function setChips(box, on = []) {
  const list = CHOICES.buttons[box.dataset.chips];
  box.innerHTML = [...list, ...on.filter(t => !list.includes(t))].map(t =>
    `<button type="button" class="rp-chip" data-t="${esc(t)}" aria-pressed="${on.includes(t)}">${esc(t)}</button>`).join('');
}
$('#rpForm').addEventListener('click', e => {
  const b = e.target.closest('[data-chips] .rp-chip'); if (!b) return;
  const on = b.getAttribute('aria-pressed') !== 'true';
  b.setAttribute('aria-pressed', String(on));
  if (on) for (const pair of CHOICES.opposites) if (pair.includes(b.dataset.t))
    for (const x of $$('.rp-chip', b.parentElement)) if (x !== b && pair.includes(x.dataset.t)) x.setAttribute('aria-pressed', 'false');
  formChanged();
});

const cap = s => s[0].toUpperCase() + s.slice(1);
$('#rpSliders').innerHTML = Object.entries(CHOICES.sliders).map(([key, w], i) => `<div class="rp-slider">
  <div class="rp-slider-top"><label for="rpSl${i}">${esc(cap(w[1]))} to ${esc(w[2])}</label><span class="muted" aria-hidden="true"></span></div>
  <input type="range" id="rpSl${i}" data-slider="${esc(key)}" min="-2" max="2" step="1" value="0"></div>`).join('');
function sliderSays(el) {
  const say = cap(sliderWord(el.dataset.slider, el.value) || 'no preference');
  $('.muted', el.parentElement).textContent = say; el.setAttribute('aria-valuetext', say);
}
$('#rpSliders').addEventListener('input', e => sliderSays(e.target));
/** Characters made before the shorter form keep their old fields until edited: fold them into the merged ones, so nothing is lost or said twice. */
function upgradeFields(p) {
  const L = p.look ||= {}, W = p.who ||= {};
  const t = v => String(v ?? '').trim();
  const lab = (k, v) => t(v) ? `${k}: ${t(v).replace(/[.\s]+$/, '')}.` : '';
  const join = (gap, ...xs) => xs.filter(Boolean).join(gap);
  if (!t(L.hair)) L.hair = hairOf(L);
  L.description = join('\n', join(' ', lab('Ancestry', L.ancestry), lab('Build', L.body), lab('Height', L.height), lab('Skin', L.skin), lab('Distinctive features', L.marks)), t(L.description));
  W.backstory = join('\n\n', lab('Occupation', W.occupation), t(W.backstory));
  W.motivations = join('\n', t(W.motivations), lab('Goals', W.goals));
  W.fears = join('\n', t(W.fears), lab('Secrets', W.secrets));
  W.likes = join('\n', t(W.likes), lab('Dislikes', W.dislikes), lab('In a story', W.preferences));
  for (const k of ['hairColor', 'hairLength', 'hairStyle', 'ancestry', 'body', 'height', 'skin', 'marks']) delete L[k];
  for (const k of ['occupation', 'goals', 'secrets', 'dislikes', 'preferences']) delete W[k];
  return p;
}
function blankPersona() {
  return { id: uid(), kind: 'custom', look: {}, who: { traits: [] }, setup: { person: 'first', detail: 'balanced', length: 'medium', tags: [] }, images: [], portrait: null };
}
function formToPersona(p) {
  for (const el of $$('#rpForm [data-f]')) {
    const f = el.dataset.f;
    if (el.matches('fieldset')) { const r = el.querySelector('input:checked'); setPath(p, f, r ? r.value : ''); }
    else setPath(p, f, el.value.trim());
  }
  for (const el of $$('#rpForm [data-pick]')) {
    setPath(p, el.dataset.pick, readPick(el));
    if (el.dataset.changed && $$('select', el).length > 1) (p.picks ||= {})[el.dataset.pick] = pickValues(el);   // which list each part came from
  }
  for (const el of $$('#rpForm [data-chips]')) setPath(p, el.dataset.chips, $$('.rp-chip[aria-pressed="true"]', el).map(b => b.dataset.t));
  for (const el of $$('#rpForm [data-slider]')) setPath(p, el.dataset.slider, +el.value);
  return p;
}
function personaToForm(p) {
  for (const el of $$('#rpForm [data-f]')) {
    const f = el.dataset.f, v = getPath(p, f);
    if (el.matches('fieldset')) $$('input', el).forEach(r => { r.checked = r.value === (v ?? ''); });
    else el.value = v || '';
  }
  for (const el of $$('#rpForm [data-pick]')) setPick(el, getPath(p, el.dataset.pick), p.picks?.[el.dataset.pick]);
  for (const el of $$('#rpForm [data-chips]')) setChips(el, getPath(p, el.dataset.chips) || []);
  for (const el of $$('#rpForm [data-slider]')) { el.value = getPath(p, el.dataset.slider) || 0; sliderSays(el); }
  $$('#rpForm .field-err').forEach(x => x.remove());
  $$('#rpForm [aria-invalid]').forEach(x => x.removeAttribute('aria-invalid'));
  // an optional fold starts open when something is already written in it, so nothing filled in is hidden
  $$('#rpForm .rp-form-fold').forEach(d => { d.open = $$('input[data-f], textarea[data-f]', d).some(el => el.value.trim()); });
}
const snapOf = () => JSON.stringify(formToPersona(structuredClone(wiz.persona)));
function formChanged() {
  if (!wiz) return;
  if (wiz.isNew) { clearTimeout(formChanged.t); formChanged.t = setTimeout(() => wiz && LS.set('rpDraft', formToPersona(structuredClone(wiz.persona))), 500); }
}
$('#rpForm').addEventListener('input', formChanged);
$('#rpForm').addEventListener('change', formChanged);
$('#rpForm').addEventListener('submit', e => e.preventDefault());
$('#rpNewChar').onclick = () => { closeSidePanels(); openWizard(null); };

async function openWizard(p) {
  if (!(await leaveWizard())) return;
  const isNew = !p;
  let draft = isNew ? LS.get('rpDraft', null) : null;
  if (draft && !(draft.look?.name || draft.who?.backstory)) draft = null;
  if (draft && !await askConfirm('You have an unfinished character.', { title: 'Continue your draft?', ok: 'Continue', cancel: 'Start over' })) { draft = null; LS.set('rpDraft', null); }
  const base = isNew ? Object.assign(blankPersona(), draft || {}, draft ? { id: draft.id || uid(), images: [], portrait: null } : {}) : structuredClone(p);
  upgradeFields(base);
  wiz = { persona: base, isNew, step: 1 };
  personaToForm(base);
  wiz.snap = snapOf();
  setMode('edit', isNew ? '' : base.id);
  $('#rpCancel').textContent = isNew ? 'Cancel' : 'Close';
  goStep(1);
}
const STEP_NEXT = { 1: 'Next: personality', 2: 'Next: story setup' };
function goStep(n) {
  wiz.step = n;
  $$('#rpForm .rp-step').forEach(s => { s.hidden = +s.dataset.step !== n; });
  $$('#rpSteps button').forEach(b => {
    const s = +b.dataset.s, locked = s === 4 && wiz.isNew;
    b.classList.toggle('active', s === n);
    b.setAttribute('aria-current', s === n ? 'step' : 'false');
    b.setAttribute('aria-disabled', locked ? 'true' : 'false');
    b.title = locked ? 'Save the character first (step 3)' : '';
  });
  $('#rpBack').hidden = n === 1;
  $('#rpFill').hidden = n === 1 || n === 4;
  $('#rpNext').textContent = n === 4 ? 'Done' : n === 3 ? (wiz.isNew ? 'Save and add a portrait' : 'Save and go to the portrait') : STEP_NEXT[n];
  if (n === 4) renderPics($('#rpWizPics'), wiz.persona);
  $('#rpWizard').scrollIntoView?.({ block: 'start' });
  $('#rpMain').scrollTop = 0;
}
function fieldError(el, msg) {
  el.setAttribute('aria-invalid', 'true');
  const holder = el.closest('div') || el.parentElement;
  let box = holder.querySelector(':scope > .field-err');
  if (!box) { box = document.createElement('div'); box.className = 'field-err'; box.id = 'fe' + uid(); box.setAttribute('role', 'alert'); holder.appendChild(box); }
  box.textContent = msg; el.setAttribute('aria-describedby', box.id); el.focus();
}
function clearErr(el) { el.removeAttribute('aria-invalid'); el.closest('div')?.querySelector(':scope > .field-err')?.remove(); }
$('#rpName').addEventListener('input', e => clearErr(e.target));
$('#rpAge').addEventListener('input', e => clearErr(e.target));
function validStep1() {
  const name = $('#rpName').value.trim();
  if (!name) { if (wiz.step !== 1) goStep(1); fieldError($('#rpName'), 'Enter a name for your character. The other fields are optional.'); return false; }
  return true;
}
async function saveWizard() {
  formToPersona(wiz.persona);
  const saved = await savePersona(wiz.persona);
  wiz.persona = structuredClone(saved);
  if (wiz.isNew) { wiz.isNew = false; LS.set('rpDraft', null); rp.view.id = saved.id; LS.set('rpView', rp.view); }
  wiz.snap = snapOf();
  renderSide();
  return saved;
}
$('#rpNext').onclick = async () => {
  if (!validStep1()) return;
  const n = wiz.step;
  if (n < 3) { if (!wiz.isNew) { try { await saveWizard(); } catch (e) { return toastError("Couldn't save the character", e); } } goStep(n + 1); return; }
  try { await saveWizard(); } catch (e) { return toastError("Couldn't save the character", e); }
  if (n === 3) { goStep(4); toast(`Saved ${nameOf(wiz.persona)}.`, { kind: 'ok' }); return; }
  const id = wiz.persona.id; wiz = null; openChar(id);
};
$('#rpBack').onclick = () => goStep(Math.max(1, wiz.step - 1));
$('#rpSteps').onclick = e => {
  const b = e.target.closest('button[data-s]'); if (!b || b.getAttribute('aria-disabled') === 'true') return;
  const s = +b.dataset.s;
  if (s > 1 && !validStep1()) return;
  goStep(s);
};
$('#rpCancel').onclick = async () => {
  const id = wiz?.persona?.id, isNew = wiz?.isNew;
  if (!(await leaveWizard())) return;
  openChar(!isNew && persona(id) ? id : LUMI_ID);
};
/** Leaving the wizard with unsaved changes asks first. Resolves true when it is fine to go. */
async function leaveWizard() {
  if (!wiz || rp.view.mode !== 'edit') { wiz = null; return true; }
  const dirty = snapOf() !== wiz.snap;
  if (dirty && !wiz.isNew && !await askConfirm('Your latest changes to this character are not saved yet.', { title: 'Leave without saving?', ok: 'Leave', cancel: 'Keep editing' })) return false;
  filling?.abort();
  if (wiz.isNew && dirty) toast('Your new character is kept as a draft. Press New to continue it.');
  wiz = null;
  return true;
}
// Draft a field with the chat model, from everything filled in so far.
const DRAFT_NAME = { 'who.backstory': 'backstory', 'who.speech': 'speaking style', 'who.examples': 'example dialogue', 'setup.scenario': 'starting situation', 'setup.greeting': 'greeting' };
const DRAFT_ASK = {
  'who.backstory': 'Write a background and backstory for this character in 3 to 4 paragraphs of plain prose, consistent with every detail given. Write it in the third person, about the character by name; the point of view in the sheet is for their replies, not for this. No headings, no lists.',
  'who.speech': 'Describe in 2 to 4 sentences how this character talks: formality, vocabulary, slang, rhythm, catchphrases and verbal tics. Write a description, not dialogue.',
  'who.examples': 'Write 3 short example exchanges between {{user}} and {{char}} that show this character\'s voice. Every line starts with "{{user}}:" or "{{char}}:" (write these placeholders literally). Put actions in *asterisks*. Output only the lines.',
  'setup.scenario': 'Write a starting situation for a roleplay with this character in 2 or 3 sentences: place, time and what is happening as {{user}} arrives. Write {{user}} literally for the user. Output only the situation.',
  'setup.greeting': 'Write the first message this character sends to open a roleplay, in their own voice: 1 to 3 short paragraphs, actions in *asterisks*, following the starting situation if there is one. Write {{user}} literally for the user. Output only the message.',
};
/** Writes one part from everything filled in so far, and returns the text. */
async function draftOf(field, model, signal) {
  const p = formToPersona(structuredClone(wiz.persona));
  setPath(p, field, '');
  let out = await ollamaOnce(model, [
    { role: 'system', content: 'You help a person write a character for their own roleplay stories. ' + DRAFT_ASK[field] },
    { role: 'user', content: `CHARACTER SO FAR:\n\n${sheet(p, '{{user}}').replace(/^You are .*\n*/, '')}${p.setup?.scenario ? `\n\nStarting situation: ${p.setup.scenario}` : ''}` },
  ], { maxTokens: 1200, temperature: 0.85, signal, heldOk: false });
  out = splitThink(out).rest.trim().replace(/^["']|["']$/g, '');
  if (!out) throw new Error('The model wrote nothing. Try again.');
  return out.replace(new RegExp(`\\b${nameOf(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'g'), '{{char}}:');
}
function draftModel() {
  const model = settings.enhanceModel || $('#chatModel').value;
  if (!model) { toastError(null, 'No chat model is available to write a draft. Is Ollama running?'); return ''; }
  if (!$('#rpName').value.trim()) { goStep(1); fieldError($('#rpName'), 'Name your character first, so the draft knows who it is about.'); return ''; }
  return model;
}
const draftBox = field => $(`#rpForm [data-f="${field}"]`);
$('#rpForm').addEventListener('click', async e => {
  const b = e.target.closest('[data-draft]'); if (!b) return;
  const field = b.dataset.draft, el = draftBox(field), model = draftModel(); if (!model) return;
  const old = el.value, at = wiz;
  b.disabled = true; const label = b.textContent; setLabel(b, 'Writing…');
  try {
    const out = await draftOf(field, model);
    if (wiz !== at) return;   // the form was closed, or shows someone else now
    el.value = out; formChanged();
    if (old.trim()) toast('Replaced the text with a new draft.', { action: { label: 'Undo', fn: () => { el.value = old; formChanged(); } } });
  } catch (err) { toastError("Couldn't write the draft", err); }
  finally { b.disabled = false; setLabel(b, label); }
});
// Fill in the rest: every long part that is still empty, one after the other, so each one can build on the last.
let filling = null;   // AbortController while it writes
$('#rpFillBtn').onclick = async () => {
  if (filling) return filling.abort();
  const model = draftModel(); if (!model) return;
  const todo = Object.keys(DRAFT_ASK).filter(f => !draftBox(f).value.trim()), note = $('#rpFillNote'), rest = note.dataset.rest ||= note.textContent;
  if (!todo.length) return toast('Every long part already has text. Clear one to have it written again.');
  const at = wiz, stop = filling = new AbortController(), wrote = [];
  $$('#rpForm [data-draft]').forEach(b => { b.disabled = true; });
  setLabel($('#rpFillBtn'), 'Stop writing');
  try {
    for (const [i, field] of todo.entries()) {
      note.textContent = `Writing the ${DRAFT_NAME[field]} (${i + 1} of ${todo.length})…`;
      const out = await draftOf(field, model, stop.signal);
      if (wiz !== at || stop.signal.aborted) break;
      const el = draftBox(field);
      if (el.value.trim()) continue;   // you wrote it yourself in the meantime
      el.value = out; wrote.push([el, out]); formChanged();
      const fold = el.closest('details'); if (fold) fold.open = true;
    }
  } catch (err) { if (wiz === at && !stop.signal.aborted) toastError("Couldn't write the rest", err); }
  finally {
    filling = null; note.textContent = rest; setLabel($('#rpFillBtn'), 'Fill in the rest with AI');
    $$('#rpForm [data-draft]').forEach(b => { b.disabled = false; });
  }
  if (wrote.length && wiz === at) toast(`Wrote ${wrote.length} part${wrote.length === 1 ? '' : 's'}. Check them before you save.`, { kind: 'ok',
    action: { label: 'Undo', fn: () => { if (wiz !== at) return; for (const [el, out] of wrote) if (el.value === out) el.value = ''; formChanged(); } } });
};

// ==== Changes from another device (live.js asks the server)
window.rpRemote = async (chats, people) => {
  if (!rp.loaded) return;   // everything is read when the tab opens
  let s; try { s = await api('/api/rp/state'); } catch { return; }
  rp.headers = s.chats || [];
  if (people.length && rp.view.mode !== 'edit') rp.stored = new Map((s.personas || []).map(p => [p.id, p]));
  for (const id of chats) {
    const c = rp.chats.get(id);
    if (!c || saveTimers.has(id) || streamingId === id || sceneDraw?.chatId === id) continue;   // being changed here: saving puts both together
    if (!rp.headers.some(h => h.id === id)) { rp.chats.delete(id); continue; }
    try {
      const fresh = await api('/api/rp/chat/' + encodeURIComponent(id));
      if (saveTimers.has(id) || streamingId === id) continue;
      takeOver(c, fresh); normalizeChat(c);
    } catch { rp.chats.delete(id); }
  }
  renderSide();
  if (rp.view.mode === 'chat' && !rp.headers.some(h => h.id === rp.view.id)) { openChar(LUMI_ID); return; }
  if (rp.view.mode === 'chat' && (chats.includes(rp.view.id) || people.length) && curChat() && streamingId !== rp.view.id) { renderChat(); renderMem(); }
  else if (rp.view.mode === 'char' && people.includes(rp.view.id) && !picBusy && !$('#rpCharPage').contains(document.activeElement)) renderCharPage();
};
setInterval(async () => {   // a reply another device asked for, or one that was running when this page was reloaded
  const c = curChat(), m = c?.messages.at(-1);
  if (!abort) { $('#rpSend').hidden = !!m?.streaming; $('#rpStop').hidden = !m?.streaming; }
  if (!m?.streaming || streamingId === c.id || document.hidden) return;
  let r; try { r = await api('/api/reply/' + m.id); } catch { return; }
  const box = msgsEl.querySelector(`[data-mid="${CSS.escape(m.id)}"] .content`);
  if (!m.streaming) return;
  m.content = r.content;   // so a redraw in between shows it too
  if (box) box.innerHTML = contentHtml(m, true);
  if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
}, 1000);

// ==== Init
renderSide();
if (LS.get('view', 'chat') === 'roleplay') window.rpOnShow();
})();
