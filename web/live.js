/* Two devices at once: brings in what the other one saved, and shows a reply another device is getting.
   Everything here asks the server (GET /api/changes, GET /api/reply/<id>); saving is in app.js, under "Persistent storage".
   Uses from app.js: LISTS, known, knownSettings, putItem, SYNC, REMOTE, api, convs, settings and the render functions.
   rp.js and code.js offer rpRemote and codeRemote for their own tabs. */
'use strict';
if (SYNC) (() => {
  let seq = SYNC.seq, busy = false, others = false;   // others: something came from another page, so look more often
  const changedHere = (k, x) => JSON.stringify(x) !== known[k].get(x.id)?.json;

  /** Redraws what shows a list. ids: the items that changed. */
  window.listChanged = (k, ids) => {
    if (k === 'convs') {
      if (currentId && !currentConv()) { currentId = null; shownConvId = undefined; openConv(); return; }
      renderConvList();
      if (ids.includes(currentId) && streamingConvId !== currentId) {
        const y = messagesEl.scrollTop, atEnd = messagesEl.scrollHeight - y - messagesEl.clientHeight < 60;
        renderMessages();
        if (!atEnd) messagesEl.scrollTop = y;
      }
    } else if (k === 'gallery') renderGallery();
    else if (k === 'workflows') renderWfSelect();
    else renderPresets();
  };

  function takeList(k, { put, del }, all) {
    const list = LISTS[k](), touched = [];
    for (const { item, rev, at } of put) {
      const mine = list.find(x => x.id === item.id);
      // Changed here too and not saved yet: leave it. Saving it puts both versions together on the server.
      if (mine && (changedHere(k, mine) || (k === 'convs' && streamingConvId === mine.id))) continue;
      putItem(k, item, rev, at); touched.push(item.id);
    }
    const gone = all ? list.filter(x => known[k].has(x.id) && !put.some(p => p.item.id === x.id)).map(x => x.id) : del;
    for (const id of gone) {
      const i = list.findIndex(x => x.id === id);
      if (i < 0) { known[k].delete(id); continue; }
      if (changedHere(k, list[i]) || (k === 'convs' && streamingConvId === id)) continue;
      list.splice(i, 1); known[k].delete(id); touched.push(id);
    }
    if (touched.length) window.listChanged(k, touched);
  }
  window.takeSettings = saved => {
    const formDirty = settingsDirty();
    let any = false;
    for (const [f, v] of Object.entries(saved || {})) {
      const json = JSON.stringify(v), was = knownSettings[f];
      if (was?.stored === json) continue;
      if (was && JSON.stringify(settings[f]) !== was.local) continue;   // changed here and not saved yet
      settings[f] = ['prompts', 'rp', 'you'].includes(f) ? Object.assign({}, DEFAULT_SETTINGS[f], v) : v;
      knownSettings[f] = { stored: json, local: JSON.stringify(settings[f]) }; any = true;
    }
    if (!any) return;
    if (!formDirty) fillSettingsForm();
    updateCtxMeter(); renderMessages(); window.rpSettingsChanged?.();
  };

  async function pull() {
    if (busy) return;
    busy = true;
    try {
      const c = await api('/api/changes?since=' + seq);
      seq = c.seq;
      for (const [k, v] of Object.entries(c.lists)) takeList(k, v, c.all);
      for (const [k, v] of Object.entries(c.keys)) {
        if (k === 'settings') takeSettings(v);
        else if (!DEVICE_KEYS.has(k)) STORE[k] = v;
      }
      if (c.ids.rp || c.ids.persona) window.rpRemote?.(c.ids.rp || [], c.ids.persona || []);
      if (c.ids.code) window.codeRemote?.(c.ids.code);
      window.codeApprovals?.(c.approvals || []);
      others = Object.keys(c.lists).length > 0 || Object.keys(c.ids).length > 0 || (c.approvals || []).length > 0;
      if (others) lastOther = Date.now();
    } catch { /* offline: remote.js says so on a phone, and the next try catches up */ }
    finally { busy = false; }
  }
  // Every 4 seconds on a phone or while another device is active, else as rarely as the service check.
  let lastOther = 0, tick = 0;
  setInterval(() => {
    tick++;
    if (document.hidden) return;
    if (REMOTE || Date.now() - lastOther < 120000 || window.phoneAccessOn || tick % 4 === 0) pull();
  }, 4000);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushSync(); else pull(); });
  addEventListener('online', pull);

  // ---- a reply this page isn't writing itself: after a reload, or asked for on another device
  let following = '';
  async function follow() {
    const c = currentConv(), m = c?.messages.at(-1);
    if (document.hidden || following || !m?.live || !m.rid || streamingConvId === c.id) return;
    following = m.rid;
    const buttons = on => { if (chatAbort) return; $('#sendBtn').hidden = on; $('#stopBtn').hidden = !on; };
    buttons(true);
    try {
      while (currentConv() === c && c.messages.at(-1) === m && m.live && !document.hidden) {
        let r;
        try { r = await api('/api/reply/' + m.rid); }
        catch (e) {
          if (e.offline) break;
          const since = Date.now() - (c.updated || 0);
          if (since > 60000) { delete m.live; if (!m.content) m.error = 'this reply was cut off before it was done.'; saveConvs(); renderMessages(); }
          break;   // not started yet, or gone
        }
        const node = msgNode(c.messages.length - 1);
        if (node) {
          const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
          fillMsg(node, { ...m, content: r.content, thinking: r.thinking }, r.state === 'running');
          if (atEnd) messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        if (r.state !== 'running') { await pull(); break; }
        await sleep(1000);
      }
    } finally { following = ''; buttons(false); }
  }
  setInterval(follow, 1500);
  pull();
})();
