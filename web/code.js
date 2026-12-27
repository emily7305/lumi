/* Lumi: Code tab: a local coding agent (Ollama tool calling) working in folders you open.
   Relies on helpers from app.js: $, $$, esc, api, uid, LS, settings, models, renderMarkdown, highlight,
   splitThink, fmtK, estimateTokens, freeComfyForChat, errText, flash, replyOptions, loopCheck, REPLY_CAP, userHolding,
   ollamaOnce. */
'use strict';
(() => {

// ==== State
let session = null;          // current session (see newSession for the shape)
let sessionsList = [];       // [{id,title,updated}]
let workspaces = [];         // absolute folder paths (first = primary)
let abort = null;            // AbortController while the agent runs
const approvals = new Map(); // item id -> resolve(decision)
const MAX_TOOL_CHARS = 16000;

function newSession() {
  return {
    id: uid(), title: 'New session', created: Date.now(), updated: Date.now(),
    history: [],              // main agent's Ollama messages (system prompt is rebuilt each call)
    items: [],                // transcript items
    agents: [{ id: 'main', kind: 'main', name: 'Main agent', status: 'idle', tools: 0, ctx: 0, gen: 0 }],
    todos: [],
    changes: {},              // abs path -> { rel, original (null = new file), current }
    allow: { edits: false, commands: false },
    ratio: 1, compactions: 0,
  };
}

// ==== Tools (offered to the model)
const fn = (name, description, properties, required = []) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const S = d => ({ type: 'string', description: d });
const TOOL_DEFS = {
  list_dir: fn('list_dir', 'List files and folders. Use depth 2-3 for an overview of a project.', { path: S('Folder path (default: project root)'), depth: { type: 'integer', description: '1-4, default 1' } }),
  read_file: fn('read_file', 'Read a text file with line numbers. Large files: read in chunks with offset/limit.', { path: S('File path'), offset: { type: 'integer', description: 'First line (1-based)' }, limit: { type: 'integer', description: 'Max lines, default 400' } }, ['path']),
  glob: fn('glob', 'Find files by name pattern, e.g. "**/*.py" or "src/**/test_*.js".', { pattern: S('Glob pattern'), path: S('Folder to search (default root)') }, ['pattern']),
  grep: fn('grep', 'Search file contents with a regular expression. Returns file:line: text.', { pattern: S('Regex'), path: S('Folder or file (default root)'), glob: S('Only files matching this name pattern, e.g. "*.ts"'), ignore_case: { type: 'boolean' } }, ['pattern']),
  edit_file: fn('edit_file', 'Replace an exact snippet in a file. old_string must match the file exactly (whitespace included) and be unique unless replace_all is true. Read the file first.', { path: S('File path'), old_string: S('Exact text to replace'), new_string: S('Replacement text'), replace_all: { type: 'boolean' } }, ['path', 'old_string', 'new_string']),
  write_file: fn('write_file', 'Create a new file or fully overwrite one. Prefer edit_file for changes to existing files.', { path: S('File path'), content: S('Full file content') }, ['path', 'content']),
  run_command: fn('run_command', 'Run a PowerShell command (Windows) in the project, e.g. tests, builds, git. Non-interactive; output is captured.', { command: S('PowerShell command'), cwd: S('Working folder (default project root)'), timeout: { type: 'integer', description: 'Seconds, default 120, max 900' } }, ['command']),
  task: fn('task', 'Delegate a self-contained job to a subagent with its own fresh context. Use "explore" (read-only) for searching/understanding code across many files, "general" for a separate piece of work. Returns the subagent\'s final report.', { description: S('3-6 word label'), prompt: S('Complete instructions: what to do, where to look, what to report back'), subagent_type: { type: 'string', enum: ['explore', 'general'] } }, ['description', 'prompt']),
  update_plan: fn('update_plan', 'Show/refresh your task list for multi-step work. Send the whole list each time.', { todos: { type: 'array', items: { type: 'object', properties: { content: S('Step'), status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['content', 'status'] } } }, ['todos']),
};
const READ_TOOLS = ['list_dir', 'read_file', 'glob', 'grep'];
const WRITE_TOOLS = ['edit_file', 'write_file'];

function toolsFor(kind, mode) {
  let names = [...READ_TOOLS];
  if (mode !== 'plan' && kind !== 'explore') names.push(...WRITE_TOOLS, 'run_command');
  if (kind === 'main') names.push('task', 'update_plan');
  return names.map(n => TOOL_DEFS[n]);
}

// ==== Prompts
async function projectInstructions() {
  for (const f of ['AGENTS.md']) {
    const r = await tool('raw_file', { path: f });
    if (!r.error && r.content) return `\n\n# Project instructions (${f})\n${r.content.slice(0, 8000)}`;
  }
  return '';
}

function systemPrompt(kind, mode, extra = '') {
  const folders = workspaces.map((w, i) => `- ${w}${i === 0 ? '  (primary — relative paths resolve here)' : ''}`).join('\n')
    || '- (none open: work only with the attached files, using their full paths; write any new files next to them)';
  const base = `Environment: Windows PC, shell is PowerShell. Today is ${new Date().toDateString()}.
Open folders (you can only access these):
${folders}`;
  if (kind === 'explore') return `You are a read-only exploration subagent inside Lumi. Investigate the code to complete the task you are given, using list_dir, glob, grep and read_file. Be efficient: search first, then read only the relevant parts.
${base}
Finish with a concise report: the answer, key findings, and relevant files as path:line. You cannot edit files or run commands.`;
  if (kind === 'general') return `You are a subagent inside Lumi handling one delegated task. Work autonomously with your tools, then finish with a concise report of what you did and found (files as path:line).
${base}
Read files before editing them. Make focused edits with edit_file. Some actions may need the user's approval; if one is denied, do not retry it — report it.`;
  const modeText = {
    ask: 'Edits and commands need the user\'s approval (they see a preview).',
    edits: 'Edits are applied automatically; commands need the user\'s approval.',
    plan: 'READ-ONLY mode: you cannot edit files or run commands. Investigate, then present a concrete step-by-step plan.',
    auto: 'Edits and most commands run without asking. Commands that delete files, reach outside the open folders or change the PC still wait for the user\'s approval, so avoid them when another way works.',
  }[mode];
  return `You are a coding agent in Lumi, working on the user's projects through tools. You are concise, careful and honest.
${base}
Permission mode: ${modeText}

How to work:
- Understand before changing: use glob/grep/read_file. For broad questions spanning many files, delegate to a "task" subagent of type "explore" so your own context stays small.
- For work with 3+ steps, keep a plan with update_plan and update it as steps finish.
- Read a file before editing it. Prefer small edit_file changes (old_string copied exactly, unique). Use write_file for new files.
- After changing code, verify when possible (run the project's tests, build or linter).
- Never invent file contents or claim you ran something you didn't. If an action is denied, adjust or ask the user instead of retrying it.
- When done, reply briefly: what you did or found, files as path:line, and anything the user should check.${extra}${mainMemory()}`;
}
/** Kept outside the history, so compaction never drops them: the task note and the current plan. */
function mainMemory() {
  if (!session) return '';
  const plan = (session.todos || []).length ? '\n\n## Your plan (from update_plan; keep it current)\n' +
    session.todos.map(t => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '>' : ' '}] ${t.content}`).join('\n') : '';
  return (session.taskNote ? '\n\n' + taskNoteBlock(session.taskNote) : '') + plan;
}

const SUMMARIZE_AGENT = `You compress an AI coding agent's working history so it can continue with less context.
Write a faithful summary for the agent's own memory:
- the user's request(s) and constraints, word for word if short
- what has been done so far: files read (key facts learned), files changed (what changed), commands run (results)
- current state, open problems, and the next steps that remain
Copy short but important code snippets, paths, error messages and names exactly. Bullet points, no commentary.`;

// ==== Server calls
async function tool(name, args) {
  try { return await api('/api/code/tool', { json: { name, args } }); }
  catch (e) { return { error: e.offline ? 'The connection to Lumi dropped during this call, so it may or may not have finished. Check before doing it again.' : e.message }; }
}

async function streamChat(body, signal, onDelta) {
  const rid = uid();   // the server keeps a copy of the reply, so a phone that lost its connection can pick it up
  const post = () => fetch('/ollama/api/chat', { method: 'POST', headers: replyHeaders({ id: rid, kind: 'code', view: 'code', title: session.title }), body: JSON.stringify(body), signal });
  let r = await post();
  if (!r.ok) {
    let err = errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`;
    if ('think' in body && /think/i.test(err)) { delete body.think; r = await post(); err = r.ok ? null : (errText(await r.json().catch(() => ({}))) || `HTTP ${r.status}`); }
    if (err) throw new Error(/tools/i.test(err) ? err + '. This model may not support tool calling.' : err);
  }
  const out = { content: '', thinking: '', tool_calls: [], prompt: 0, gen: 0, doneReason: '', looped: false };
  const looping = loopCheck();
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '', complete = false;
  const dropped = async e => {
    if (e.name === 'AbortError') { stopReply(rid); throw e; }
    const late = await pickUpReply(rid, signal, x => { out.content = x.content; out.thinking = x.thinking; onDelta(out); }).catch(e2 => { stopReply(rid); throw e2; });
    if (!late) throw e;
    if (late.state === 'error') throw new Error(late.error);
    out.tool_calls = late.tool_calls;
    out.prompt = late.end.prompt_eval_count || 0; out.gen = late.end.eval_count || 0; out.doneReason = late.end.done_reason || '';
    return out;
  };
  for (;;) {
    let part;
    try { part = await reader.read(); } catch (e) { return dropped(e); }
    const { value, done } = part;
    if (done && !complete) return dropped(new Error('The connection closed before the reply was done.'));
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (j.error) throw new Error(j.error);
      const m = j.message || {};
      if (m.content) out.content += m.content;
      if (m.thinking) out.thinking += m.thinking;
      if (m.tool_calls) out.tool_calls.push(...m.tool_calls);
      if (j.lumi_replace != null) { out.content = j.lumi_replace; out.thinking = ''; out.tool_calls = []; }   // held by a content check
      if (j.done) complete = true;
      if (j.done) { out.prompt = j.prompt_eval_count || 0; out.gen = j.eval_count || 0; out.doneReason = j.done_reason || ''; }
      // Thinking that keeps repeating itself never recovers: end this reply (closing the stream stops Ollama).
      if (looping(out.thinking || splitThink(out.content).think)) {
        out.looped = true;
        await reader.cancel().catch(() => {}); stopReply(rid);
        return out;
      }
      onDelta(out);
    }
  }
  return out;
}

// ==== Context
const estMsgs = msgs => msgs.reduce((t, m) => t + 4 + estimateTokens(m.content || '') +
  (m.tool_calls ? estimateTokens(JSON.stringify(m.tool_calls)) : 0), 0);
function runTokens(run, sys) {
  return Math.round((estimateTokens(sys) + estMsgs(run.history)) * (run.ratio || 1));
}
const ctxLimit = () => settings.compactAt > 0 ? (+settings.num_ctx || 32768) * settings.compactAt / 100 : Infinity;

function historyTranscript(msgs) {
  return msgs.map(m => {
    if (m.role === 'tool') return `TOOL RESULT (${m.tool_name}):\n${(m.content || '').slice(0, 1500)}${(m.content || '').length > 1500 ? '\n…' : ''}`;
    let t = `${m.role.toUpperCase()}:\n${splitThink(m.content || '').rest}`;
    if (m.tool_calls?.length) t += '\n' + m.tool_calls.map(c => `→ ${c.function.name}(${JSON.stringify(c.function.arguments).slice(0, 300)})`).join('\n');
    return t;
  }).join('\n\n');
}

/** Replace older history with a summary message. Works for the main agent and subagents. */
async function compactRun(run, model, signal) {
  const keep = Math.max(6, settings.keepMsgs | 0);
  let cut = run.history.length - keep;
  while (cut > 0 && run.history[cut].role === 'tool') cut--;     // never split a tool call from its results
  if (cut <= 1) return false;
  let transcript = historyTranscript(run.history.slice(0, cut));
  const maxChars = Math.floor((+settings.num_ctx || 32768) * 0.75 * 3.6);
  if (transcript.length > maxChars) transcript = '[…oldest part cut…]\n' + transcript.slice(-maxChars);
  const summary = splitThink(await ollamaOnce(model, [
    { role: 'system', content: SUMMARIZE_AGENT },
    { role: 'user', content: transcript },
  ], { temperature: 0.2, signal })).rest.trim();
  if (!summary) throw new Error('empty summary');
  // Main agent only: rewrite the task note from the whole history before the old steps go
  // (subagents are short jobs with their own brief). A failure keeps the old note.
  if (run === session) {
    const note = await writeTaskNote(model, session.taskNote, historyTranscript(run.history), signal);
    if (note) session.taskNote = note;
  }
  run.history.splice(0, cut, { role: 'user', content: `[Summary of earlier work — older steps were compacted to save context]\n${summary}\n\n(Continue the task from here.)` });
  run.ratio = run.ratio || 1;
  return true;
}

/** When there's nothing old enough to summarize, the context is usually full of big tool outputs
 *  (file reads, command logs). Trim all but the newest two down to their start and end. */
function trimToolResults(run, keepChars = 2000) {
  let trimmed = 0;
  const toolIdx = run.history.map((h, i) => h.role === 'tool' ? i : -1).filter(i => i >= 0);
  for (const i of toolIdx.slice(0, -2)) {
    const h = run.history[i], c = h.content || '';
    if (c.length <= keepChars + 200) continue;
    h.content = c.slice(0, keepChars / 2) + `\n…[trimmed ${c.length - keepChars} characters to save context — re-run the tool if you need it again]…\n` + c.slice(-keepChars / 2);
    trimmed++;
  }
  return trimmed;
}

// ==== Agent loop
/**
 * Run an agent until it answers without tool calls.
 * run = { history, ratio }, agent = entry in session.agents, emit(item) adds a transcript item to the right place.
 */
async function runAgent({ run, agent, kind, emit, extraSys = '' }) {
  const model = $('#cModel').value;
  const mode = $('#cMode').value;
  // A long run pauses at the step limit and says so.
  const maxSteps = kind === 'main' ? 150 : 50;
  agent.status = 'running'; agent.started = agent.started || Date.now(); agent.pause = null; renderAgents();
  let final = '', nudges = 0, badCalls = 0, loops = 0;
  // Loop guard: after long sessions (and compaction summaries) local models sometimes forget they already
  // did something and repeat the same tool call over and over. Track recent calls and step in.
  const recentCalls = [], warnedLoops = new Set();
  for (let step = 0; step < maxSteps; step++) {
    if (abort.signal.aborted) throw new DOMException('stopped', 'AbortError');
    const sys = systemPrompt(kind, mode, extraSys);
    // ---- auto-compact this agent's context before it overflows
    if (runTokens(run, sys) + 2048 > ctxLimit()) {
      const note = emit({ type: 'note', text: 'Context is getting full. Summarizing older steps…' });
      try {
        if (await compactRun(run, model, abort.signal)) {
          note.text = 'Older steps were summarized to free up memory.';
          if (kind === 'main') session.compactions = (session.compactions || 0) + 1;
        } else {
          const n = trimToolResults(run);
          note.text = n ? `The agent's memory was full of large tool results. Trimmed ${n} older one${n > 1 ? 's' : ''} to make room.`
                        : 'Memory is full, but there were no older steps to summarize.';
        }
      } catch (e) { if (e.name === 'AbortError') throw e; note.text = 'Problem: could not summarize older steps (' + e.message + ').'; }
      touch(note);
    }
    // ---- ask the model
    const item = emit({ type: 'assistant', text: '', thinking: '', live: true });
    const body = {
      model, stream: true, keep_alive: settings.keep_alive || '10m',
      messages: [{ role: 'system', content: sys }, ...run.history],
      tools: toolsFor(kind, mode),
    };
    const think = $('#cThink').value;
    if (think !== 'auto') body.think = think === 'on';
    // Room for a large write_file; a step retried after a loop runs a little warmer.
    body.options = await replyOptions(model, think, 0.3, REPLY_CAP * 2);
    if (loops) body.options.temperature = Math.min(1, Math.round((body.options.temperature + 0.15 * loops) * 100) / 100);
    const sentEst = estimateTokens(sys) + estMsgs(run.history);
    let res;
    try {
      res = await streamChat(body, abort.signal, o => { item.text = o.content; item.thinking = o.thinking; touch(item); });
    } catch (e) {
      // A tool call cut off mid-way (usually a big write_file when the context runs out) doesn't end the
      // whole run: tell the model what happened and let it try again in smaller pieces.
      if (e.name === 'AbortError' || !/tool call|unexpected end of JSON|invalid.*argument/i.test(e.message) || ++badCalls > 3) throw e;
      item.live = false;
      if (!item.text && !item.thinking) removeItem(item); else touch(item);
      emit({ type: 'note', text: 'The model\'s tool call was cut off. Asking it to retry in smaller pieces.' });
      trimToolResults(run);
      run.history.push({ role: 'user', content: '[Automatic note: your last tool call could not be read — it was cut off or was not valid JSON, probably because it was too long. ' +
        'If you were writing a large file, write it in smaller parts: create it with the first part, then add the rest with edit_file. Then continue the task.]' });
      continue;
    }
    item.live = false;
    item.text = splitThink(res.content).rest;
    item.thinking = (res.thinking + (splitThink(res.content).think ? '\n' + splitThink(res.content).think : '')).trim();
    if (!item.text && !item.thinking) removeItem(item); else touch(item);
    // ---- the reply looped: drop it (nothing goes into history) and ask again, at most twice per run
    if (res.looped) {
      if (++loops > 2) {
        emit({ type: 'note', text: 'Paused: the model kept repeating the same thinking. Press Continue to try again, or choose another model.', action: 'continue' });
        final = '(Stopped: the model kept repeating its thinking.)'; agent.pause = 'loop';
        agent.status = 'done'; agent.ended = Date.now(); agent.result = final; renderAgents();
        return final;
      }
      emit({ type: 'note', text: 'The model started repeating the same thinking, so Lumi stopped this step. Asking again.' });
      continue;
    }
    if (res.doneReason === 'length') emit({ type: 'note', text: `This reply reached the ${fmtK(REPLY_CAP * 2)} token limit and was cut off.` });
    // ---- bookkeeping: real token counts calibrate our estimates
    if (res.prompt) {
      run.ratio = Math.min(2.5, Math.max(0.5, res.prompt / Math.max(1, sentEst)));
      agent.ctx = res.prompt + res.gen;
    }
    agent.gen = (agent.gen || 0) + res.gen;
    const msg = { role: 'assistant', content: item.text || '' };
    if (res.tool_calls.length) msg.tool_calls = res.tool_calls;
    run.history.push(msg);
    renderAgents(); if (kind === 'main') updateCodeCtx();
    if (!res.tool_calls.length) {
      // Local models sometimes announce the next step ("Let me now…") or stop with plan steps still open,
      // without calling a tool, which ends the run. Nudge them to keep going, at most twice per run.
      const tail = (item.text || '').slice(-240);
      const openSteps = kind === 'main' && (session.todos || []).some(t => t.status !== 'completed');
      const announces = /\b(let me|i'll|i will|i'm going to|next,? i|now i('ll| will)?)\b[^.!?]*[.:…]?\s*$/i.test(tail);
      if ((openSteps || announces) && nudges < 2) {
        nudges++;
        emit({ type: 'note', text: 'The agent stopped mid-task. Asking it to continue.' });
        run.history.push({ role: 'user', content: '[Automatic note: you stopped without calling a tool' + (openSteps ? ' and your plan still has unfinished steps' : '') +
          '. If there is more to do, continue now by calling the next tool. If you are finished or blocked, say so clearly and stop.]' });
        continue;
      }
      final = item.text; break;
    }
    // ---- run the tools
    for (const call of res.tool_calls) {
      if (abort.signal.aborted) throw new DOMException('stopped', 'AbortError');
      const name = call.function?.name;
      let args = call.function?.arguments || {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      agent.tools++; renderAgents();
      const output = await execTool(name, args, kind, emit);
      run.history.push({ role: 'tool', tool_name: name, content: output.length > MAX_TOOL_CHARS ? output.slice(0, MAX_TOOL_CHARS / 2) + `\n…[${output.length - MAX_TOOL_CHARS} chars cut]…\n` + output.slice(-MAX_TOOL_CHARS / 2) : output });
      // ---- loop guard: same tool + same arguments 3 times within the last 10 calls
      const sig = name + ' ' + JSON.stringify(args);
      recentCalls.push(sig); if (recentCalls.length > 10) recentCalls.shift();
      const repeats = recentCalls.filter(s => s === sig).length;
      if (repeats >= 3 && !warnedLoops.has(sig) && name !== 'update_plan') {
        warnedLoops.add(sig);
        emit({ type: 'note', text: `The agent repeated the same ${name} call ${repeats}×. Telling it to change approach.` });
        run.history.push({ role: 'user', content: `[Automatic note: you have now called ${name} with exactly the same arguments ${repeats} times. You already have that result — ` +
          'do not call it again. Look at what you have learned so far, then take a different next step. If you are stuck, say clearly what is blocking you and stop.]' });
      } else if (repeats >= 5 && name !== 'update_plan') {
        emit({ type: 'note', text: `Paused: the agent kept repeating the same ${name} call. Tell it what to do differently, or press Continue.`, action: 'continue' });
        final = '(Stopped: the agent was repeating itself.)'; agent.pause = 'repeat';
        agent.status = 'done'; agent.ended = Date.now(); agent.result = final; renderAgents();
        return final;
      }
      saveSoon();
    }
    if (step === maxSteps - 1) {
      final = `(Paused after ${maxSteps} steps.)`; agent.pause = 'steps';
      if (kind === 'main') emit({ type: 'note', text: `Paused after ${maxSteps} steps, as a safety limit.`, action: 'continue' });
    }
  }
  agent.status = 'done'; agent.ended = Date.now(); agent.result = final; renderAgents();
  return final;
}

// ---- one tool call: permission check, preview, run, transcript card
async function execTool(name, args, kind, emit) {
  const item = emit({ type: 'tool', name, args, status: 'running' });
  const mode = $('#cMode').value;
  try {
    if (name === 'update_plan') {
      session.todos = (args.todos || []).map(t => ({ content: String(t.content || ''), status: t.status || 'pending' }));
      renderAgents();
      item.status = 'ok'; item.output = session.todos.map(t => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '>' : ' '}] ${t.content}`).join('\n');
      touch(item);
      return 'Plan updated.';
    }
    if (name === 'task') return await runSubagent(args, item);
    if (!TOOL_DEFS[name]) throw new Error(`Unknown tool "${name}". Available: ${toolsFor(kind, mode).map(t => t.function.name).join(', ')}`);
    if (!toolsFor(kind, mode).some(t => t.function.name === name)) throw new Error(`${name} is not allowed in this mode.`);

    // ---- permission
    const isWrite = WRITE_TOOLS.includes(name), isCmd = name === 'run_command';
    if (isCmd) delete args.approved;   // only the user's approval sets this, never the model
    // A command that reaches outside the open folders, deletes, or changes the PC always asks, in every mode
    // (Auto too) and even after "Allow all commands". The server refuses it without approval as well.
    const risks = isCmd ? ((await tool('check_command', { command: args.command, cwd: args.cwd })).reasons || []) : [];
    const needs = risks.length > 0 || (isWrite && mode === 'ask' && !session.allow.edits) || (isCmd && (mode === 'ask' || mode === 'edits') && !session.allow.commands);
    if (needs) {
      item.status = 'approval';
      item.preview = await buildPreview(name, args);
      if (risks.length) item.preview.risks = risks;
      touch(item); focusItem(item);
      setWaiting(true);   // so an approval card scrolled out of view doesn't look like the agent froze
      const decision = await new Promise(res => { approvals.set(item.id, res); asking.set(item.id, { id: item.id, name, args, risks, text: argSummary(name, args) }); reportAgent(); });
      approvals.delete(item.id); asking.delete(item.id); reportAgent();
      setWaiting(approvals.size > 0);
      if (decision.type === 'deny') {
        item.status = 'denied'; item.output = decision.feedback ? `Denied: ${decision.feedback}` : 'Denied by user.'; touch(item);
        return `The user denied this ${isCmd ? 'command' : 'edit'}.${decision.feedback ? ' Their feedback: ' + decision.feedback : ' Do not retry it; ask or take another approach.'}`;
      }
      if (decision.type === 'always') session.allow[isCmd ? 'commands' : 'edits'] = true;
      item.status = 'running'; touch(item);
    }
    const r = await tool(name, isCmd && risks.length ? { ...args, approved: true } : args);
    if (r.error) throw new Error(r.error);
    if (isWrite && r.path) recordChange(r.path, r.old, r.new);
    item.status = 'ok'; item.output = r.output || ''; item.exit = r.exit_code;
    if (isWrite) item.preview = { diff: diffHtml(r.old ?? '', r.new ?? '') };
    touch(item);
    if (isWrite) refreshTreeSoon();
    return r.output || 'Done.';
  } catch (e) {
    if (e.name === 'AbortError') { item.status = 'stopped'; touch(item); throw e; }
    item.status = 'error'; item.output = e.message; touch(item);
    return 'Error: ' + e.message;
  }
}

async function buildPreview(name, args) {
  if (name === 'run_command') return { command: args.command, cwd: args.cwd || workspaces[0] };
  const cur = await tool('raw_file', { path: args.path });
  const old = cur.error ? null : cur.content;
  if (name === 'write_file') return { path: args.path, isNew: old == null, diff: diffHtml(old || '', args.content || '') };
  // edit_file: simulate the replacement for an accurate diff
  if (old == null) return { path: args.path, error: 'File not found' };
  const t = old.replace(/\r\n/g, '\n'), o = (args.old_string || '').replace(/\r\n/g, '\n'), n = (args.new_string || '').replace(/\r\n/g, '\n');
  if (!o || !t.includes(o)) return { path: args.path, error: 'old_string not found in the file. This edit will fail.', diff: diffHtml(o, n) };
  return { path: args.path, diff: diffHtml(t, args.replace_all ? t.split(o).join(n) : t.replace(o, n)) };
}

function recordChange(path, oldText, newText) {
  const ch = session.changes[path];
  if (ch) ch.current = newText;
  else session.changes[path] = { rel: relPath(path), original: oldText ?? null, current: newText };
  renderChanges();
}

// ---- subagents
async function runSubagent(args, item) {
  const kind = args.subagent_type === 'general' ? 'general' : 'explore';
  const agent = { id: uid(), kind, name: args.description || 'Subagent', task: args.prompt || '', status: 'running', tools: 0, ctx: 0, gen: 0, items: [] };
  session.agents.push(agent);
  item.type = 'sub'; item.agentId = agent.id; item.status = 'running'; touch(item);
  renderAgents();
  const run = { history: [{ role: 'user', content: args.prompt || args.description || '' }], ratio: 1 };
  const emit = it => { it.id = uid(); it.parent = item.id; agent.items.push(it); touch(item); return it; };
  try {
    const result = await runAgent({ run, agent, kind, emit });
    item.status = 'ok'; item.output = result; touch(item);
    return `Subagent "${agent.name}" report:\n${result || '(no report)'}`;
  } catch (e) {
    agent.status = e.name === 'AbortError' ? 'stopped' : 'error'; agent.result = e.message; renderAgents();
    if (e.name === 'AbortError') throw e;
    item.status = 'error'; item.output = e.message; touch(item);
    return `Subagent failed: ${e.message}`;
  }
}

// ==== Send / commands
const COMMANDS = [
  { name: '/init', desc: 'Study the project and write an AGENTS.md guide for future sessions',
    prompt: () => 'Analyze this project and create (or improve) AGENTS.md in the project root. Use explore subagents if the project is large. Include: what the project is, tech stack, how to install/build/run/test (exact commands), folder structure overview, coding conventions you observe, and gotchas. Keep it concise and factual — only what you verified in the files.' },
  { name: '/review', desc: 'Review uncommitted changes (git diff) for bugs and risks',
    prompt: a => `Review the current uncommitted changes${a ? ` (focus: ${a})` : ''}. Run "git status" and "git diff" (and "git diff --staged") to see them — if this isn't a git repo, review the files I mention instead. Read surrounding code where needed. Report real problems only: bugs, edge cases, security issues, missing error handling — each with file:line, why it's wrong, and a suggested fix. Don't edit files.` },
  { name: '/explain', desc: 'Explain the codebase or a topic: /explain <topic>',
    prompt: a => a ? `Explain how ${a} works in this codebase. Find the relevant code (use an explore subagent for broad searches), then explain the flow step by step with file:line references.` : 'Give me a guided overview of this codebase: purpose, architecture, main modules and how they connect, entry points, and where to start reading. Use explore subagents to cover large areas. Reference files as path:line.' },
  { name: '/fix', desc: 'Investigate and fix a problem: /fix <what is wrong>',
    prompt: a => `Fix this problem: ${a || '(describe the problem)'}\nFirst find the root cause (reproduce it if possible), then make the smallest correct fix, then verify it (tests/build/run). Explain the cause and the fix briefly.` },
  { name: '/test', desc: 'Find and run the tests, then summarize failures',
    prompt: () => 'Figure out how this project runs its tests (check package.json, pyproject/pytest config, Makefile, README, etc.), run them, and summarize the results. For failures, show the key error and the likely cause with file:line. Don\'t change code unless I ask.' },
  { name: '/commit', desc: 'Write a commit message and commit the current changes',
    prompt: a => `Commit the current changes with git. Run git status and git diff to understand them, then stage the relevant files (not secrets or build output) and commit with a clear message: a short summary line, blank line, and a few bullet points of what changed and why.${a ? ' Extra notes: ' + a : ''}` },
  { name: '/compact', desc: 'Summarize older steps now to free up memory', local: () => compactNow() },
  { name: '/note', desc: 'Read or edit the task note the agent keeps after summarizing', local: () => editCodeNote() },
  { name: '/clear', desc: 'Start a new session', local: () => startNewSession() },
  { name: '/help', desc: 'Show commands and tips', local: () => showHelp() },
];

// ---- attachments: saved byte-for-byte under their original names; the agent gets the path (and text inline)
let cAtts = [];   // [{name, path, size, text, image?: base64}]
const IMG_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;
const fmtKB = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
function renderAtts() {
  $('#cAtts').innerHTML = cAtts.map((a, i) => `<span class="c-att${a.uploading ? ' up' : ''}" title="${esc(a.path || a.name)}">
    ${a.image ? `<img src="data:image/*;base64,${a.image}" alt="">` : '<span class="ico" data-asset="A026" aria-hidden="true"></span>'}
    <span class="n">${esc(a.name)}</span><small>${a.uploading ? 'adding…' : fmtKB(a.size)}</small>
    <button data-rm="${i}" aria-label="Remove ${esc(a.name)}" title="Remove" data-asset="A013">Remove</button></span>`).join('');
}
window.codeAddFiles = files => addCodeFiles(files);   // files dropped anywhere on the Code tab (app.js)
async function addCodeFiles(files) {
  for (const f of files) {
    if (f.size > 50 * 1048576) { toast(`"${f.name}" is bigger than 50 MB, so it wasn't attached.`, { kind: 'warn' }); continue; }
    const a = { name: f.name || 'pasted file', size: f.size, uploading: true };
    cAtts.push(a); renderAtts();
    try {
      const data = await new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
      const b64 = String(data).split(',')[1] || '';
      const res = await api('/api/code/attach', { json: { session: session.id, name: a.name, data: b64 } });
      Object.assign(a, { name: res.name, path: res.path, size: res.size, text: res.text, uploading: false });
      if (IMG_EXT.test(a.name) && b64.length < 14e6) a.image = b64;   // vision models also see pictures directly
    } catch (e) {
      cAtts = cAtts.filter(x => x !== a);
      toast(`Couldn't attach "${a.name}": ${e.message}`, { kind: 'error' });
    }
    renderAtts();
  }
}
$('#cAttachInput').onchange = e => { addCodeFiles([...e.target.files]); e.target.value = ''; };
$('#cAtts').onclick = e => { const b = e.target.closest('[data-rm]'); if (b) { cAtts.splice(+b.dataset.rm, 1); renderAtts(); } };
$('#cComposer').addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); $('#cComposer').classList.add('drop'); } });
$('#cComposer').addEventListener('dragleave', e => { if (!$('#cComposer').contains(e.relatedTarget)) $('#cComposer').classList.remove('drop'); });
$('#cComposer').addEventListener('drop', e => { if (!e.dataTransfer.files.length) return; e.preventDefault(); $('#cComposer').classList.remove('drop'); addCodeFiles([...e.dataTransfer.files]); });
$('#cPrompt').addEventListener('paste', e => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); addCodeFiles(fs); } });

async function attachmentsBlock(atts) {
  let s = '\n\nAttached files (saved byte-for-byte with their original names and formats; use these exact paths):';
  for (const a of atts) s += `\n- ${a.name} (${fmtKB(a.size)}): ${a.path}${a.text ? '' : a.image ? ' [image, shown to you with this message]' : ' [binary file: inspect it with run_command, e.g. a short Python script]'}`;
  for (const a of atts.filter(x => x.text)) {
    const r = await tool('raw_file', { path: a.path });
    if (!r.error) s += `\n\n<file name="${a.name}" path="${a.path}">\n${r.content.slice(0, 40000)}${r.content.length > 40000 ? '\n… (cut here; read the rest with read_file)' : ''}\n</file>`;
  }
  return s;
}

async function send() {
  if (abort) return;
  if (cAtts.some(a => a.uploading)) { toast('Still adding your files… send again in a moment.'); return; }
  const text = $('#cPrompt').value.trim() || (cAtts.length ? 'Please look at the attached file' + (cAtts.length > 1 ? 's.' : '.') : '');
  if (!text) return;
  hideSlash();
  const m = text.match(/^(\/\w+)\s*([\s\S]*)$/);
  const cmd = m && COMMANDS.find(c => c.name === m[1].toLowerCase());
  if (m && !cmd) { addItem({ type: 'note', text: `Unknown command ${m[1]}. Type / to see the list.` }); return; }
  $('#cPrompt').value = ''; autosizeC();
  if (cmd?.local) { await cmd.local(m[2]); return; }
  // Attached files are enough to work with on their own; without them the agent needs an open folder.
  if (!workspaces.length && !cAtts.length) { addItem({ type: 'error', text: 'Open a folder first (Folders, on the left) so the agent has something to work in, or attach a file.' }); return; }
  if (!$('#cModel').value) { addItem({ type: 'error', text: 'No chat model was found. Start Ollama from the sidebar, then send again.' }); return; }

  const prompt = cmd ? cmd.prompt(m[2].trim()) : text;
  if (session.title === 'New session') session.title = text.slice(0, 50);
  const atts = cAtts; cAtts = []; renderAtts();
  addItem({ type: 'user', text, files: atts.map(a => ({ name: a.name, size: a.size })) });
  // @file mentions -> attach file contents
  let content = prompt;
  const mentions = [...text.matchAll(/(?:^|\s)@([^\s]+)/g)].map(x => x[1]);
  for (const p of [...new Set(mentions)].slice(0, 8)) {
    const r = await tool('raw_file', { path: p });
    if (!r.error) content += `\n\n<file path="${p}">\n${r.content.slice(0, 40000)}\n</file>`;
  }
  if (atts.length) content += await attachmentsBlock(atts);
  const msg = { role: 'user', content };
  const imgs = atts.filter(a => a.image).map(a => a.image);
  if (imgs.length) msg.images = imgs;
  session.history.push(msg);
  await runMain();
}

/** Runs the session's done check after the agent says it's finished.
 *  Returns '' when there is none or it passed, otherwise the message that sends the agent back to work. */
async function runDoneCheck() {
  const command = (session.doneCheck || '').trim();
  if (!command || $('#cMode').value === 'plan' || !workspaces.length) return '';
  const item = addItem({ type: 'tool', name: 'run_command', args: { command }, status: 'running' });
  const r = await tool('run_command', { command, timeout: 600 });
  if (abort.signal.aborted) throw new DOMException('stopped', 'AbortError');
  const out = r.error || r.output || '';
  const passed = !r.error && r.exit_code === 0;
  item.status = passed ? 'ok' : 'error'; item.output = out; item.exit = r.exit_code; touch(item);
  if (passed) { addItem({ type: 'note', text: `Done check passed: ${command}` }); return ''; }
  addItem({ type: 'note', text: `Done check failed: ${command}` });
  return `[Automatic note: you said the task is finished, but the done check \`${command}\` failed. Its output:]\n` +
    out.slice(-6000) + '\n\nFix what it reports, then finish again. If it cannot pass, say clearly what is blocking it and stop.';
}

async function runMain() {
  abort = new AbortController();
  setBusy(true);
  const main = session.agents[0];
  try {
    await freeComfyForChat();
    const extra = await projectInstructions();
    // Keep going: continue on its own after a pause at a safety limit or a failed done check, up to the chosen count.
    const budget = +$('#cAuto').value || 0;
    let used = 0;
    for (;;) {
      await runAgent({ run: session, agent: main, kind: 'main', emit: addItem, extraSys: extra });
      let next = '';
      if (main.pause) {
        next = 'Continue where you left off.' + (main.pause === 'repeat' ? ' Do not repeat the call you were stuck on; take a different approach.' : '');
      } else {
        const fail = await runDoneCheck();
        if (fail) next = fail;
      }
      if (!next) break;
      if (used >= budget) {
        if (budget) addItem({ type: 'note', text: `Used all ${budget} automatic continues.` + (main.pause ? ' Press Continue to keep going.' : '') });
        else if (!main.pause) addItem({ type: 'note', text: 'Keep going is off, so the agent was not sent back. Turn it on in Session settings, or tell the agent what to fix.' });
        break;
      }
      used++;
      // The pause note's Continue button would only confuse while Lumi is already continuing.
      const pauseNote = [...session.items].reverse().find(it => it.action === 'continue');
      if (pauseNote) { delete pauseNote.action; touch(pauseNote); }
      addItem({ type: 'note', text: `Continuing on its own (${used} of ${budget}).` });
      session.history.push({ role: 'user', content: next });
    }
  } catch (e) {
    for (const [, res] of approvals) res({ type: 'deny', feedback: 'stopped' });
    approvals.clear(); asking.clear();
    if (e.name === 'AbortError') {
      addItem({ type: 'note', text: 'Stopped.' });
      session.agents.forEach(a => { if (a.status === 'running') a.status = 'stopped'; });
      // Keep history valid: drop a trailing assistant tool-call message whose results never arrived.
      // Every tool call needs a tool result, or the next request is malformed: fill in the missing ones.
      let ai = session.history.length - 1;
      while (ai >= 0 && session.history[ai].role === 'tool') ai--;
      const lastAsk = session.history[ai];
      if (lastAsk?.role === 'assistant' && lastAsk.tool_calls) {
        const answered = session.history.length - 1 - ai;
        for (const c of lastAsk.tool_calls.slice(answered))
          session.history.push({ role: 'tool', tool_name: c.function?.name, content: 'Stopped by the user before this ran.' });
      }
    } else {
      addItem({ type: 'error', text: 'Problem: ' + e.message });
      main.status = 'error';
    }
    $$('.ci .live').forEach(el => el.classList.remove('live'));
    session.items.forEach(it => { if (it.live) it.live = false; if (it.status === 'running' || it.status === 'approval') it.status = 'stopped'; });
    renderTranscript();
  } finally {
    abort = null; setBusy(false); setWaiting(false); renderAgents(); updateCodeCtx(); saveSoon();
    autoTitle(session);
  }
}

/** After the first reply, let the model name the session, like Chat does (unless you renamed it yourself). */
async function autoTitle(s) {
  if (s.titleSet || s.autoTitled) return;
  const firstUser = s.items.find(it => it.type === 'user');
  const firstReply = s.items.find(it => it.type === 'assistant' && splitThink(it.text || '').rest.trim());
  if (!firstUser || !firstReply) return;
  s.autoTitled = true;
  try {
    let t = await ollamaOnce($('#cModel').value, [
      { role: 'system', content: 'Write a short, specific title (2 to 6 words) for this coding session, in the language it is written in. Output only the title: no quotes, no trailing punctuation, no prefix like "Title:".' },
      { role: 'user', content: `USER: ${firstUser.text.slice(0, 1500)}\n\nASSISTANT: ${splitThink(firstReply.text).rest.slice(0, 1000)}` },
    ], { temperature: 0.3, maxTokens: 30, heldOk: false });
    t = splitThink(t).rest.replace(/^(title|session title)\s*:\s*/i, '').replace(/^["'`*#\s]+|["'`*.\s]+$/g, '').split('\n')[0].slice(0, 60);
    if (!t || s.titleSet) return;
    s.title = t;
    if (s === session) { renderSessionSelect(); saveSoon(); return; }
    await putSession(s);   // you moved to another session meanwhile: save this one as it is
    const e = sessionsList.find(x => x.id === s.id); if (e) e.title = t;
    renderSessionSelect();
  } catch { /* keep the first-message title */ }
}

async function compactNow() {
  if (abort || !session.history.length) return;
  abort = new AbortController(); setBusy(true);
  const note = addItem({ type: 'note', text: 'Summarizing older steps…' });
  try {
    const did = await compactRun(session, $('#cModel').value, abort.signal);
    note.text = did ? 'Older steps were summarized.' : 'Nothing older to summarize yet.';
    if (did) session.compactions = (session.compactions || 0) + 1;
  } catch (e) { note.text = 'Problem: could not summarize older steps (' + e.message + ').'; }
  finally { touch(note); abort = null; setBusy(false); updateCodeCtx(); saveSoon(); }
}

function showHelp() {
  addItem({ type: 'assistant', text:
`**Commands**
${COMMANDS.map(c => `- \`${c.name}\`: ${c.desc}`).join('\n')}

**Tips**
- Type \`@path/to/file\` to include a file in your message.
- The agent can start **subagents** (shown in the Agents panel). "explore" ones only read; "general" ones can edit too.
- **Permissions** (top bar): *Ask* previews every edit/command for approval; *Auto-accept edits* only asks for commands; *Read-only* plans without changing anything; *Full auto* never asks.
- Every file the agent changes appears under **Changes**, with a diff and a Revert button.
- Context: the meter shows how full the model's context is; older steps are summarized automatically at ${settings.compactAt}% (Settings).
- Put project notes in **AGENTS.md** (or run \`/init\`). It's included in every session automatically.` });
}

// ==== Transcript rendering
const tEl = () => $('#cTranscript');
function addItem(it) {
  it.id = it.id || uid();
  session.items.push(it);
  const el = renderItem(it);
  if (tEl().querySelector('.c-empty')) tEl().innerHTML = '';
  tEl().appendChild(el);
  if (codeStick || it.type === 'user') scrollDown();   // your own message always jumps down; the agent's steps don't if you scrolled up
  saveSoon();
  return it;
}
function removeItem(it) {
  session.items = session.items.filter(x => x !== it);
  for (const a of session.agents) if (a.items) a.items = a.items.filter(x => x !== it);
  tEl().querySelector(`[data-id="${it.id}"]`)?.remove();
  if (it.parent) touch(session.items.find(x => x.id === it.parent));
}
const dirty = new Set(); let raf = 0;
function touch(it) {
  if (!it) return;
  dirty.add(it);
  if (!raf) raf = requestAnimationFrame(() => {
    raf = 0;
    const keepTop = tEl().scrollTop;     // where you are, so re-rendering can't move you
    const redo = new Set();
    for (const x of dirty) {
      // A streaming reply is updated in place, so its thinking box keeps your open/closed choice and scrollbar drag.
      if (x.type === 'assistant') {
        const el = tEl().querySelector(`.ci[data-id="${x.id}"]`);
        if (el && patchAssistant(el, x)) continue;
      }
      redo.add(x.parent ? session.items.find(p => p.id === x.parent) || x : x);
    }
    for (const d of redo) {
      if (!d) continue;
      const old = tEl().querySelector(`.ci[data-id="${d.id}"]`);
      if (!old) continue;
      // Re-rendering replaces the element: keep each thinking box following the newest text
      // (unless you scrolled up inside it) instead of jumping back to its top.
      const prev = [...old.querySelectorAll('.think-body')].map(b => ({ top: b.scrollTop, follow: b.scrollHeight - b.scrollTop - b.clientHeight < 40 }));
      const fresh = renderItem(d);
      old.replaceWith(fresh);
      fresh.querySelectorAll('.think-body').forEach((b, i) => {
        const p = prev[i];
        b.scrollTop = !p || p.follow ? b.scrollHeight : p.top;
      });
    }
    dirty.clear();
    if (userHolding()) return;          // dragging a scrollbar or using a dropdown: don't scroll under it
    if (codeStick) scrollDown(); else tEl().scrollTop = keepTop;   // scrolled up? stay put while it works
  });
  saveSoon();
}
/** Bring a rendered assistant item up to date without replacing its element. False if it has no element to patch. */
function patchAssistant(el, it) {
  const content = el.querySelector(':scope > .content');
  if (!content) return false;
  let d = el.querySelector(':scope > details.thinking');
  if (it.thinking && !d) {
    el.insertAdjacentHTML('afterbegin', '<details class="thinking"><summary></summary><div class="think-body"></div></details>');
    d = el.firstElementChild;
    d.open = !!it.live && !it.text;
  } else if (!it.thinking && d) { d.remove(); d = null; }
  if (d) {
    const label = it.live && !it.text ? 'Thinking…' : 'Thought process';
    if (d.firstElementChild.textContent !== label) d.firstElementChild.textContent = label;
    // It folds away once the answer starts, unless you opened or closed it yourself.
    if (it.text && d.open && !d.dataset.touched) d.open = false;
    const tb = d.querySelector('.think-body');
    if (tb.textContent !== it.thinking) {
      const follow = !tb.textContent || tb.scrollHeight - tb.scrollTop - tb.clientHeight < 40;
      tb.textContent = it.thinking;
      if (follow && !userHolding()) tb.scrollTop = tb.scrollHeight;
    }
  }
  const html = it.text ? renderMarkdown(it.text) : (it.live && !it.thinking ? '<span class="muted">Working…</span>' : '');
  if (content._src !== html) { content.innerHTML = html; content._src = html; }
  content.classList.toggle('cursor', !!it.live);
  return true;
}
const scrollDown = () => { tEl().scrollTop = tEl().scrollHeight; codeStick = true; };
// Auto-scroll only while you're at the bottom; scrolling up pauses it, scrolling back down resumes it.
let codeStick = true;
watchUserScroll(tEl(), v => { codeStick = v; });
function focusItem(it) {
  requestAnimationFrame(() => tEl().querySelector(`[data-id="${it.parent || it.id}"]`)?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
}

function argSummary(name, a = {}) {
  switch (name) {
    case 'read_file': return a.path + (a.offset ? ` @${a.offset}` : '');
    case 'list_dir': return (a.path || '.') + (a.depth > 1 ? ` (depth ${a.depth})` : '');
    case 'glob': return a.pattern + (a.path ? ` in ${a.path}` : '');
    case 'grep': return `/${a.pattern}/` + (a.glob ? ` ${a.glob}` : '') + (a.path ? ` in ${a.path}` : '');
    case 'edit_file': case 'write_file': return a.path;
    case 'run_command': return a.command;
    case 'update_plan': return `${(a.todos || []).length} steps`;
    default: return JSON.stringify(a).slice(0, 120);
  }
}
const STATUS = { running: ['wait', 'Working'], approval: ['wait', 'Waiting for approval'], ok: ['ok', 'Done'], error: ['bad', 'Failed'], denied: ['bad', 'Denied'], stopped: ['bad', 'Stopped'] };

function renderItem(it, nested = false) {
  const el = document.createElement('div');
  el.className = 'ci ' + it.type + (nested ? ' nested' : '');
  el.dataset.id = it.id;
  if (nested) el.style.padding = '0';
  if (it.type === 'user') el.innerHTML = `<div class="bubble"><div class="who">${esc(youName() || 'You')}</div><div class="content">${renderMarkdown(it.text)}</div>${it.files?.length
    ? `<div class="c-sent-files">${it.files.map(f => `<span class="c-att sent"><span class="ico" data-asset="A026" aria-hidden="true"></span><span class="n">${esc(f.name)}</span><small>${fmtKB(f.size || 0)}</small></span>`).join('')}</div>` : ''}</div>`;
  else if (it.type === 'note') {
    el.textContent = it.text;
    if (it.action === 'continue') el.insertAdjacentHTML('beforeend', ' <button class="btn tiny primary" data-continue>Continue</button>');
  }
  else if (it.type === 'error') { el.classList.add('err'); el.textContent = it.text; }
  else if (it.type === 'assistant') {
    el.innerHTML = (it.thinking ? `<details class="thinking"${it.live && !it.text ? ' open' : ''}><summary>${it.live && !it.text ? 'Thinking…' : 'Thought process'}</summary><div class="think-body"></div></details>` : '') +
      `<div class="content${it.live ? ' cursor' : ''}">${it.text ? renderMarkdown(it.text) : (it.live && !it.thinking ? '<span class="muted">Working…</span>' : '')}</div>`;
    if (it.thinking) $('.think-body', el).textContent = it.thinking;
  } else if (it.type === 'tool') el.appendChild(toolCard(it));
  else if (it.type === 'sub') el.appendChild(subCard(it));
  return el;
}

function toolCard(it) {
  const [cls, label] = STATUS[it.status] || ['', it.status];
  const d = document.createElement('details');
  d.className = 'tool' + (it.status === 'approval' ? ' approval' : '');
  if (it.status === 'approval' || it.open || (it.preview?.diff && it.status === 'ok' && WRITE_TOOLS.includes(it.name) && it.open !== false)) d.open = true;
  d.addEventListener('toggle', () => { it.open = d.open; });
  const exit = it.exit != null && it.exit !== 0 ? ` <span class="tst bad">exit ${it.exit}</span>` : '';
  d.innerHTML = `<summary><span class="tname">${esc(it.name)}</span><span class="targ">${esc(argSummary(it.name, it.args))}</span><span class="tst ${cls}">${label}</span>${exit}</summary>`;
  const p = it.preview;
  if (it.status === 'approval') {
    const body = document.createElement('div'); body.className = 'ap-body';
    if (p?.command != null) body.innerHTML = `${p.risks?.length ? `<div class="mb-1 warn-line" data-asset="A031">Check this one: it ${p.risks.map(esc).join('; it ')}.</div>` : ''}<div class="small muted">Run in ${esc(p.cwd || '')}</div><pre class="out-flat mt-1 out">${esc(p.command)}</pre>`;
    else body.innerHTML = `${p?.error ? `<div class="mb-2 err" data-asset="A031">Problem: ${esc(p.error)}</div>` : ''}${p?.isNew ? '<div class="mb-1 muted">New file</div>' : ''}<div class="diff">${p?.diff || ''}</div>`;
    d.appendChild(body);
    const btns = document.createElement('div'); btns.className = 'ap-btns';
    const kind = it.name === 'run_command' ? 'commands' : 'edits';
    btns.innerHTML = `<button class="btn primary tiny" data-a="once">Allow</button>
      <input class="small input" aria-label="Note for the agent if you deny" placeholder="Or say what to do instead (Enter denies with this note)">
      <button class="btn danger tiny" data-a="deny">Deny</button>
      ${p?.risks?.length ? '' : `<div class="ap-always"><button class="btn ghost tiny" data-a="always" title="Stops asking about ${kind} until this session ends (commands that delete, reach outside the open folders or change the PC still ask)">Allow all ${kind} this session</button></div>`}`;
    btns.onclick = e => {
      const b = e.target.closest('[data-a]'); if (!b) return;
      const res = approvals.get(it.id); if (!res) return;
      res({ type: b.dataset.a, feedback: $('input', btns).value.trim() });
    };
    $('input', btns).onkeydown = e => { if (e.key === 'Enter') approvals.get(it.id)?.({ type: 'deny', feedback: e.target.value.trim() }); };
    d.appendChild(btns);
  } else {
    if (p?.diff && it.status === 'ok') { const df = document.createElement('div'); df.className = 'diff'; df.style.margin = '0 0 0'; df.innerHTML = p.diff; d.appendChild(df); }
    else if (it.output) { const pre = document.createElement('pre'); pre.className = 'out'; pre.textContent = it.output; d.appendChild(pre); }
  }
  return d;
}

function subCard(it) {
  const agent = session.agents.find(a => a.id === it.agentId) || { items: [], name: 'Subagent' };
  const d = document.createElement('details');
  d.className = 'sub';
  if (it.open) d.open = true;
  d.addEventListener('toggle', () => { it.open = d.open; });
  const [cls, label] = STATUS[it.status] || ['', it.status];
  d.innerHTML = `<summary><b>${esc(agent.name)}</b> <span class="badge">${agent.kind}</span>
    <span class="grow muted">${agent.tools || 0} tool calls${agent.ctx ? ' · ' + fmtK(agent.ctx) + ' ctx' : ''}</span>
    <span class="small tst ${cls}">${label}</span></summary>`;
  const steps = document.createElement('div'); steps.className = 'steps';
  steps.innerHTML = `<div class="small pre-wrap muted">Task: ${esc((agent.task || '').slice(0, 600))}</div>`;
  for (const s of agent.items || []) steps.appendChild(renderItem(s, true));
  // if a nested item needs approval, keep the card open
  if ((agent.items || []).some(s => s.status === 'approval')) d.open = true;
  d.appendChild(steps);
  return d;
}

function renderTranscript() {
  const t = tEl();
  if (!session.items.length) {
    // No folder yet: one clear next step. With a folder: the four most useful starts; the rest are one "/" away.
    const starters = ['/explain', '/fix', '/review', '/init'];
    t.innerHTML = `<div class="c-empty"><h2><span class="${workspaces.length ? 'lamp done' : 'lamp'}" aria-hidden="true"></span>What would you like to build?</h2>
      <div>${workspaces.length ? `Working in <b>${esc(workspaces[0])}</b>${workspaces.length > 1 ? ` +${workspaces.length - 1} more` : ''}.` : 'Open a project folder so the agent can read, search and edit its files, or attach a file.'}
      ${workspaces.length ? 'The agent can read, search and edit files and run commands.' : ''} You approve every change.</div>
      ${workspaces.length ? `<div class="cmds">${starters.map(n => COMMANDS.find(c => c.name === n)).filter(Boolean).map(c => `<button data-cmd="${c.name}"><code>${c.name}</code> <span class="muted">${esc(c.desc)}</span></button>`).join('')}</div>
      <div class="cmds-more muted">Type <code>/</code> in the box below for all commands (tests, commits, summarizing…).</div>`
      : '<div class="c-cta"><button type="button" class="btn primary big" data-open-folder>Open a folder</button></div>'}</div>`;
    return;
  }
  t.innerHTML = '';
  for (const it of session.items) t.appendChild(renderItem(it));
  scrollDown();
}
// ---- "waiting for your approval" banner + tab title, so a pending approval is never missed
const baseTitle = document.title;
function setWaiting(on) {
  $('#cWaiting').hidden = !on;
  document.title = on ? 'Paused: approval needed · ' + baseTitle : baseTitle;
}
$('#cWaiting').onclick = () => {
  const it = [...session.items, ...session.agents.flatMap(a => a.items || [])].find(x => x.status === 'approval');
  if (it) focusItem(it);
};

$('#cTranscript').addEventListener('click', e => {
  const sum = e.target.closest('details.thinking > summary');
  if (sum) sum.parentElement.dataset.touched = '1';   // your choice now wins over the automatic fold
  if (e.target.closest('[data-continue]')) {
    if (abort) return;
    $('#cPrompt').value = 'Continue where you left off.'; send(); return;
  }
  if (e.target.closest('[data-open-folder]')) { $('#cwOpen').click(); return; }
  const c = e.target.closest('[data-cmd]');
  if (c) { $('#cPrompt').value = c.dataset.cmd + ' '; $('#cPrompt').focus(); onPromptInput(); return; }
  const cp = e.target.closest('.copy-code');
  if (cp) { navigator.clipboard.writeText(cp.closest('.codeblock').querySelector('code').innerText); flash(cp, 'Copied'); }
});

// ==== Diff
function lineOps(a, b) {
  const A = a.replace(/\r\n/g, '\n').split('\n'), B = b.replace(/\r\n/g, '\n').split('\n');
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0; while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const a2 = A.slice(s, A.length - e), b2 = B.slice(s, B.length - e);
  const n = a2.length, m = b2.length;
  let mid = [];
  if (n * m > 4e6) mid = [...a2.map(l => ['-', l]), ...b2.map(l => ['+', l])];
  else {
    const dp = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i * (m + 1) + j] = a2[i] === b2[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) { mid.push([' ', a2[i]]); i++; j++; }
      else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) mid.push(['-', a2[i++]]);
      else mid.push(['+', b2[j++]]);
    }
    while (i < n) mid.push(['-', a2[i++]]);
    while (j < m) mid.push(['+', b2[j++]]);
  }
  return [...A.slice(0, s).map(l => [' ', l]), ...mid, ...A.slice(A.length - e).map(l => [' ', l])];
}
function diffStats(a, b) { const ops = lineOps(a, b); return { add: ops.filter(o => o[0] === '+').length, del: ops.filter(o => o[0] === '-').length }; }
function diffHtml(a, b, ctx = 3) {
  const ops = lineOps(a || '', b || '');
  const show = new Array(ops.length).fill(false);
  ops.forEach((o, i) => { if (o[0] !== ' ') for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) show[k] = true; });
  if (!ops.some(o => o[0] !== ' ')) return '<div class="h">(no changes)</div>';
  let html = '', gap = false, ln = 0;
  ops.forEach((o, i) => {
    if (o[0] !== '+') ln++;
    if (!show[i]) { gap = true; return; }
    if (gap || i === 0) { html += `<div class="h">@@ line ${ln} @@</div>`; gap = false; }
    html += `<div class="${o[0] === '+' ? 'a' : o[0] === '-' ? 'd' : ''}">${o[0]} ${esc(o[1])}</div>`;
  });
  return html;
}

// ==== Right panel
$('#cPanelTabs').onclick = e => { const b = e.target.closest('[data-p]'); if (b) showPanel(b.dataset.p); };
function showPanel(p) {
  $$('#cPanelTabs button').forEach(b => { b.classList.toggle('active', b.dataset.p === p); b.setAttribute('aria-pressed', String(b.dataset.p === p)); });
  ['agents', 'changes', 'file'].forEach(x => $('#cp-' + x).hidden = x !== p);
}
// On narrow windows the right column is a drawer: the "Changes" button opens it, and the close button, Esc or a click outside closes it.
const narrowCode = matchMedia('(max-width: 1100px)');
function setDrawer(open, focus = true) {
  const layout = $('.code-layout');
  if (!narrowCode.matches) open = false;
  layout.classList.toggle('drawer-open', open);
  $('#cPanelToggle').setAttribute('aria-expanded', String(open));
  if (open && focus) $('#cPanelClose').focus({ preventScroll: true });
  else if (!open && focus && layout.contains(document.activeElement) && $('#codeRight').contains(document.activeElement)) $('#cPanelToggle').focus({ preventScroll: true });
}
$('#cPanelToggle').onclick = () => {
  const open = !$('.code-layout').classList.contains('drawer-open');
  if (open && $('#cChangeCount').textContent) showPanel('changes');   // the button says "Changes", so open on them
  setDrawer(open);
};
$('#cPanelClose').onclick = () => setDrawer(false);
narrowCode.addEventListener('change', () => setDrawer(false, false));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('.code-layout').classList.contains('drawer-open') && !document.querySelector('.dlg-back, .menu:not([hidden])')) {
    e.preventDefault(); e.stopPropagation(); setDrawer(false);
  }
}, true);
document.addEventListener('pointerdown', e => {
  if ($('.code-layout').classList.contains('drawer-open') && !e.target.closest('#codeRight, #cPanelToggle, .dlg-back')) setDrawer(false, false);
});

function renderAgents() {
  if (!session) return;
  const el = $('#cp-agents');
  const todos = session.todos?.length ? `<div class="agent-card"><div class="ah">Plan</div>${session.todos.map(t =>
    `<div class="todo ${t.status}"><span class="tmark">${t.status === 'completed' ? 'Done' : t.status === 'in_progress' ? 'Doing' : 'To do'}</span> ${esc(t.content)}</div>`).join('')}</div>` : '';
  const dur = a => a.started ? Math.round(((a.ended || Date.now()) - a.started) / 1000) + 's' : '';
  const note = `<div class="agent-card"><div class="ah"><span>Task note</span><button type="button" class="btn tiny ghost" data-note-edit data-asset="A017" title="Read or edit the task note">Edit</button></div>${
    session.taskNote ? `<div class="task-note content">${renderMarkdown(session.taskNote)}</div>`
      : '<div class="small muted mt-1">Empty. Press Edit to add a goal and rules. Lumi also updates it when it summarizes older steps.</div>'}</div>`;
  el.innerHTML = note + todos + session.agents.map(a => `
    <div class="agent-card" data-agent="${a.id}">
      <div class="ah"><span>${esc(a.name)}</span><span class="badge ${a.status}">${a.status}</span></div>
      <div class="am">${a.kind}${a.tools ? ` · ${a.tools} tool calls` : ''}${a.ctx ? ` · ${fmtK(a.ctx)} ctx` : ''}${a.gen ? ` · ${fmtK(a.gen)} generated` : ''}${dur(a) && a.kind !== 'main' ? ' · ' + dur(a) : ''}</div>
      ${a.task ? `<div class="at" title="${esc(a.task)}">${esc(a.task)}</div>` : ''}
      ${a.result && a.kind !== 'main' ? `<details class="mt-1"><summary class="small muted">Report</summary><div class="text-2 content">${renderMarkdown(a.result)}</div></details>` : ''}
    </div>`).join('') + (session.agents.length === 1 ? '<div class="small muted mt-2">Subagents started by the main agent appear here, with their status and reports.</div>' : '');
}
$('#cp-agents').addEventListener('click', e => {
  if (e.target.closest('[data-note-edit]')) return editCodeNote();
  const card = e.target.closest('[data-agent]');
  if (!card || e.target.closest('details')) return;
  const it = session.items.find(x => x.agentId === card.dataset.agent);
  if (it) { it.open = true; touch(it); focusItem(it); }
});

function renderChanges() {
  if (!session) return;
  const list = Object.entries(session.changes);
  $('#cChangeCount').textContent = list.length ? `(${list.length})` : '';
  $('#cChangeCount2').textContent = list.length ? `(${list.length})` : '';
  $('#cp-changes').innerHTML = list.length ? list.map(([p, c]) => {
    const st = diffStats(c.original || '', c.current || '');
    return `<div class="chg" data-path="${esc(p)}">
      <div class="ch"><span class="p" title="${esc(p)}">${c.original == null ? '<span class="badge">New</span> ' : ''}${esc(c.rel)}</span>
        <span class="plus">+${st.add}</span><span class="minus">−${st.del}</span>
        <button class="btn tiny" data-c="view">Diff</button><button class="btn tiny danger" data-c="revert" title="${c.original == null ? 'Delete this new file' : 'Restore the original'}">Revert</button></div>
      <div class="diff" hidden></div></div>`;
  }).join('') : '<div class="pad-s small muted">Files changed in this session appear here. You can review and undo each change.</div>';
}
$('#cp-changes').addEventListener('click', async e => {
  const b = e.target.closest('[data-c]'); if (!b) return;
  const box = b.closest('.chg'), path = box.dataset.path, c = session.changes[path];
  if (b.dataset.c === 'view') {
    const d = $('.diff', box);
    if (d.hidden) d.innerHTML = diffHtml(c.original || '', c.current || '');
    d.hidden = !d.hidden;
  } else if (b.dataset.c === 'revert') {
    if (abort) return toast('Stop the agent first, then undo its change.', { kind: 'warn' });
    const created = c.original == null;
    if (!await askConfirm(created ? 'The agent created this file, so undoing its change moves the file to the Recycle Bin.' : 'The file goes back to how it was before this session. Later edits to it are lost.',
      { title: created ? `Delete ${c.rel}?` : `Restore ${c.rel}?`, ok: created ? 'Delete file' : 'Restore', danger: created })) return;
    const r = await tool('revert', { path, content: c.original });
    if (r.error) return toast(`Couldn't undo the change to ${c.rel}: ${r.error}`, { kind: 'error' });
    delete session.changes[path];
    addItem({ type: 'note', text: r.output });
    session.history.push({ role: 'user', content: `[Note: the user reverted ${c.rel} to its original state.]` });
    renderChanges(); refreshTreeSoon(); saveSoon();
  }
});

async function openFile(path) {
  showPanel('file');
  closeSidePanels();   // narrow windows: the folders panel steps aside for the file preview
  setDrawer(true, false);
  const el = $('#cp-file');
  el.innerHTML = '<div class="pad muted">Loading…</div>';
  const r = await tool('raw_file', { path });
  if (r.error) { el.innerHTML = `<div class="pad err">${esc(r.error)}</div>`; return; }
  const ext = (path.split('.').pop() || '').toLowerCase();
  const lines = r.content.split('\n');
  const code = r.content.length > 400000 ? esc(r.content) : highlight(r.content, ext);
  el.innerHTML = `<div class="fileview"><div class="fh"><span class="p" title="${esc(path)}">${esc(relPath(path))}</span>
    <span class="muted">${lines.length} lines</span><button class="btn tiny" id="fvMention">@ Mention</button></div>
    <pre><code>${code}</code></pre></div>`;
  $('#fvMention').onclick = () => { const p = $('#cPrompt'); p.value = (p.value ? p.value.trimEnd() + ' ' : '') + '@' + relPath(path).replace(/\\/g, '/') + ' '; p.focus(); };
}

// ==== Workspaces & tree
function relPath(p) {
  for (const w of workspaces) if (p.toLowerCase().startsWith(w.toLowerCase() + '\\') || p.toLowerCase().startsWith(w.toLowerCase() + '/')) {
    const r = p.slice(w.length + 1);
    return workspaces.length > 1 && w !== workspaces[0] ? w.split(/[\\/]/).pop() + '/' + r : r;
  }
  return p;
}
async function loadWorkspaces() {
  try { workspaces = (await api('/api/code/workspaces')).workspaces; } catch { workspaces = []; }
  renderWorkspaces();
}
async function setWorkspaces(body) {
  try { workspaces = (await api('/api/code/workspaces', { json: body })).workspaces; renderWorkspaces(); if (!session.items.length) renderTranscript(); }
  catch (e) { toastError("Couldn't update your open folders", e); }
}
function renderWorkspaces() {
  $('#cwList').innerHTML = workspaces.map((w, i) => `<div class="ws ${i === 0 ? 'active' : ''}" data-asset="A025" data-w="${esc(w)}" title="${esc(w)}${i === 0 ? ' (primary)' : ': click to make primary'}">
    <span class="n">${esc(w.split(/[\\/]/).pop() || w)}</span><button class="x" data-rm="${esc(w)}" title="Close folder" aria-label="Close folder" data-asset="A013">Remove</button></div>`).join('') ||
    '<div class="px-3 small muted">No folder open.</div>';
  renderTree();
}
$('#cwList').onclick = async e => {
  const rm = e.target.closest('[data-rm]');
  if (rm) { e.stopPropagation(); return setWorkspaces({ remove: rm.dataset.rm }); }
  const w = e.target.closest('[data-w]');
  if (w && w.dataset.w !== workspaces[0]) {   // make primary: remove + re-add others after it
    const rest = workspaces.filter(x => x !== w.dataset.w);
    for (const x of rest) await api('/api/code/workspaces', { json: { remove: x } });
    for (const x of rest) await api('/api/code/workspaces', { json: { add: x } });
    await loadWorkspaces();
  }
};
$('#cwOpen').onclick = async () => {
  const b = $('#cwOpen'); b.disabled = true; setLabel(b, 'Choose…');
  try { const r = await api('/api/code/pick', { json: {} }); if (r.path) await setWorkspaces({ add: r.path }); }
  catch (e) { toastError("Couldn't open the folder picker", e); }
  finally { b.disabled = false; setLabel(b, 'Open folder'); }
};
$('#cwPath').onkeydown = e => { if (e.key === 'Enter' && e.target.value.trim()) { setWorkspaces({ add: e.target.value.trim() }); e.target.value = ''; } };
$('#cwRefresh').onclick = () => renderTree();

const expanded = new Set();
async function renderTree() {
  const root = workspaces[0], el = $('#cwTree');
  if (!root) { el.innerHTML = ''; return; }
  el.innerHTML = '';
  el.appendChild(await treeLevel(root, 0));
}
async function treeLevel(dir, depth) {
  const box = document.createElement('div');
  const r = await tool('tree', { path: dir });
  if (r.error) { box.innerHTML = `<div class="pad-xs err">${esc(r.error)}</div>`; return box; }
  for (const e of r.entries) {
    const row = document.createElement('div');
    row.className = 'tn' + (e.skip ? ' skip' : '');
    row.style.paddingLeft = (6 + depth * 12) + 'px';
    row.title = e.path;
    row.innerHTML = `<span class="tw${e.dir && expanded.has(e.path) ? ' open' : ''}"${e.dir ? ' data-asset="A015"' : ''}></span> ${esc(e.name)}`;
    row.dataset.asset = e.dir ? 'A025' : 'A026';
    box.appendChild(row);
    const kids = document.createElement('div');
    box.appendChild(kids);
    if (e.dir && expanded.has(e.path)) kids.appendChild(await treeLevel(e.path, depth + 1));
    row.onclick = async () => {
      if (!e.dir) return openFile(e.path);
      if (expanded.has(e.path)) { expanded.delete(e.path); kids.innerHTML = ''; $('.tw', row).classList.remove('open'); }
      else { expanded.add(e.path); $('.tw', row).classList.add('open'); kids.appendChild(await treeLevel(e.path, depth + 1)); }
    };
  }
  if (!r.entries.length) box.innerHTML = `<div class="muted" style="padding-left:${18 + depth * 12}px">(empty folder)</div>`;
  return box;
}
let treeTimer = 0;
const refreshTreeSoon = () => { clearTimeout(treeTimer); treeTimer = setTimeout(renderTree, 600); };

// ==== Sessions
let saveTimer = 0, savingNow = Promise.resolve();
function saveSoon() {
  if (!session || !session.items.length) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    session.updated = Date.now();
    LS.set('codeSession', session.id);
    await putSession(session);
    const i = sessionsList.findIndex(s => s.id === session.id);
    const entry = { id: session.id, title: session.title, updated: session.updated };
    if (i >= 0) sessionsList[i] = entry; else sessionsList.unshift(entry);
    renderSessionSelect();
  }, 700);
}
/** One save at a time, each from the version the last one gave (rev), so two devices never write over each other. */
function putSession(s) {
  return savingNow = savingNow.then(async () => {
    try {
      const r = await api('/api/code/session', { json: s });
      s.rev = r.rev;
      if (!r.copied) return;
      const old = s.title;
      s.id = r.copied.id; s.title = r.copied.title; s.titleSet = true;
      if (s === session) LS.set('codeSession', s.id);
      toast(`“${old}” was also worked on from another device. Yours is kept as “${s.title}”.`, { kind: 'warn' });
      sessionsList = (await api('/api/code/sessions')).sessions || sessionsList;
      renderSessionSelect();
    } catch (e) { console.warn('session save failed', e); }
  });
}
function renderSessionSelect() {
  const list = [...sessionsList];
  if (!list.some(s => s.id === session.id)) list.unshift({ id: session.id, title: session.title });
  $('#csSelect').innerHTML = list.map(s => `<option value="${s.id}">${esc((s.title || 'Session').slice(0, 60))}</option>`).join('');
  $('#csSelect').value = session.id;
  updateSessionButtons();
}
// An empty new session isn't saved yet: Delete just discards it (back to the newest saved one), or is off if there is none.
function updateSessionButtons() {
  if (session) $('#csDelete').disabled = !session.items.length && !sessionsList.length;
}
async function loadSession(id) {
  try {
    const s = await api('/api/code/session/' + id);
    session = Object.assign(newSession(), s);
  } catch { session = newSession(); }
  LS.set('codeSession', session.id);
  afterSessionChange();
}
function startNewSession() {
  if (abort) return;
  session = newSession();
  afterSessionChange();
}
function afterSessionChange() {
  for (const id of [...approvals.keys()]) if (!elsewhere.has(id)) approvals.delete(id);
  $('#cCheck').value = session.doneCheck || '';
  renderSessionSelect(); renderTranscript(); renderAgents(); renderChanges(); updateCodeCtx();
}
$('#csNew').onclick = startNewSession;
$('#csRename').onclick = async () => {
  const name = await askText('Rename session', session.title, { ok: 'Rename' });
  if (!name) return;
  session.title = name.slice(0, 80); session.titleSet = true;
  renderSessionSelect();
  if (session.items.length) saveSoon();
};
$('#csSelect').onchange = () => { if (abort) { $('#csSelect').value = session.id; return; } loadSession($('#csSelect').value); };
$('#csDelete').onclick = async () => {
  if (abort) return;
  if (!session.items.length) { if (sessionsList.length) loadSession(sessionsList[0].id); return; }
  if (!await askConfirm('Its conversation is removed. Files the agent changed stay as they are.',
    { title: `Delete the session "${session.title}"?`, ok: 'Delete', danger: true })) return;
  try { await api('/api/code/session/delete', { json: { id: session.id } }); }
  catch (e) { return toastError("Couldn't delete the session", e); }
  sessionsList = sessionsList.filter(s => s.id !== session.id);
  startNewSession();
};

// ==== Top bar / composer
function updateCodeCtx() {
  if (!session) return;
  const max = +settings.num_ctx || 32768;
  const n = runTokens(session, systemPrompt('main', $('#cMode').value));
  const limit = ctxLimit();
  updateSessionButtons();
  $('#cCtxText').textContent = `~${fmtK(n)} / ${fmtK(max)} tokens${session.compactions ? ' · summarized' : ''}`;
  const f = $('#cCtxFill');
  f.style.width = Math.min(100, n / max * 100) + '%';
  f.className = n >= limit ? 'full' : n >= limit * 0.85 ? 'warn' : '';
  const subs = session.agents.slice(1);
  $('#cCtx').title = `What the agent reads each step: its instructions and the work so far.\n` +
    (isFinite(limit) ? `Older steps are summarized at ${fmtK(Math.round(limit))} (${settings.compactAt}% of ${fmtK(max)}). ` : 'Automatic summarizing is off. ') +
    `Subagents have their own memory and are summarized separately.\n` +
    `Written so far: ${(session.agents[0].gen || 0).toLocaleString()} tokens` + (subs.length ? ` + ${subs.reduce((t, a) => t + (a.gen || 0), 0).toLocaleString()} by ${subs.length} subagent${subs.length > 1 ? 's' : ''}` : '') +
    (session.compactions ? `\nSummarized ${session.compactions}× so far.` : '');
}
$('#cCompact').onclick = compactNow;
async function editCodeNote() {
  if (!session) return;
  const v = await editTaskNote(session.taskNote, 'code');
  if (v === null) return;
  if (v) session.taskNote = v; else delete session.taskNote;
  renderAgents(); updateCodeCtx(); saveSoon();
  toast(v ? 'Task note saved. The agent reads it with every step.' : 'Task note removed.', { kind: 'ok' });
}
$('#csNote').onclick = editCodeNote;
function setBusy(b) {
  reportAgent(b);
  $('#cSend').hidden = b; $('#cStop').hidden = !b;
  $('#csSelect').disabled = b; $('#csNew').disabled = b;
}
$('#cSend').onclick = send;
$('#cStop').onclick = () => abort?.abort();
$('#cMode').onchange = async () => {
  if ($('#cMode').value === 'auto') closeMenus();   // the confirm dialog must not sit under the open panel
  if ($('#cMode').value === 'auto' && !await askConfirm('The agent will edit files and run commands in your open folders without asking you first. Commands that delete files, reach outside the open folders or change the PC still ask.\n\nOnly use this when you trust the task and have a backup (for example git).',
    { title: 'Turn on Full auto?', ok: 'Turn on Full auto', danger: true })) {
    $('#cMode').value = LS.get('codeMode', 'ask'); return;
  }
  LS.set('codeMode', $('#cMode').value); updateCodeCtx(); updateModeNote();
};
// Full auto stays visibly "on" (honey edge + a note under the top bar), so it's never left on by accident.
function updateModeNote() {
  const auto = $('#cMode').value === 'auto';
  $('#cMode').classList.toggle('risky', auto);
  $('#cSessBtn').classList.toggle('risky', auto);   // the closed panel still shows it
  $('#cModeNote').hidden = !auto;
}
$('#cThink').onchange = () => LS.set('codeThink', $('#cThink').value);
$('#cAuto').onchange = () => LS.set('codeAuto', $('#cAuto').value);
$('#cCheck').onchange = () => { session.doneCheck = $('#cCheck').value.trim(); saveSoon(); };
$('#cModel').onchange = () => LS.set('codeModel', $('#cModel').value);

const cPrompt = $('#cPrompt');
function autosizeC() { cPrompt.style.height = 'auto'; cPrompt.style.height = Math.min(cPrompt.scrollHeight + 2, 240) + 'px'; }   // + the border
let slashSel = 0;
function slashMatches() {
  const v = cPrompt.value;
  if (!/^\/\w*$/.test(v)) return [];
  return COMMANDS.filter(c => c.name.startsWith(v.toLowerCase()));
}
function onPromptInput() {
  autosizeC();
  const list = slashMatches();
  const box = $('#cSlash');
  if (!list.length) return hideSlash();
  slashSel = Math.min(slashSel, list.length - 1);
  box.innerHTML = list.map((c, i) => `<div class="sl ${i === slashSel ? 'sel' : ''}" data-n="${c.name}"><b>${c.name}</b><span>${esc(c.desc)}</span></div>`).join('');
  box.hidden = false;
}
function hideSlash() { $('#cSlash').hidden = true; slashSel = 0; }
function pickSlash(name) { cPrompt.value = name + ' '; hideSlash(); cPrompt.focus(); autosizeC(); }
cPrompt.addEventListener('input', onPromptInput);
cPrompt.addEventListener('keydown', e => {
  const list = $('#cSlash').hidden ? [] : slashMatches();
  if (list.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); slashSel = (slashSel + 1) % list.length; return onPromptInput(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel - 1 + list.length) % list.length; return onPromptInput(); }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && cPrompt.value.trim() !== list[slashSel].name)) { e.preventDefault(); return pickSlash(list[slashSel].name); }
    if (e.key === 'Escape') return hideSlash();
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
$('#cSlash').onclick = e => { const r = e.target.closest('[data-n]'); if (r) pickSlash(r.dataset.n); };

// Share the Ollama model list with app.js (it calls fillModelSelects whenever models change).
const baseFill = fillModelSelects;
fillModelSelects = function () {
  baseFill();
  const sel = $('#cModel'), want = LS.get('codeModel', '');
  sel.innerHTML = models.map(modelOption).join('') || noModelsOption();
  const chat = LS.get('chatModel', '');
  sel.value = models.includes(want) ? want : models.includes(chat) ? chat : models[0] || '';
};

// ==== Other devices
// The agent runs in the page that started it. That page tells the server what it is doing and what it waits for, so a
// paired phone (or the PC, when the phone runs it) can see it and answer.
const asking = new Map();   // approval id -> what another device needs to show the question
let agentBusy = false, reports = 0;
async function reportAgent(busy = agentBusy) {
  agentBusy = busy;
  const mine = ++reports;
  while (mine === reports) {
    try {
      const { answers } = await api('/api/activity', { json: { wait: busy ? 20 : 0, approvals: [...asking.values()],
        items: busy ? [{ kind: 'code', label: 'The coding agent is working', detail: session.title, view: 'code' }] : [] } });
      for (const [id, a] of Object.entries(answers || {})) approvals.get(id)?.(a);
    } catch { if (!busy) return; await sleep(3000); }
    if (!busy) return;
  }
}
const elsewhere = new Map();   // approval id -> its card, asked by an agent on another device
window.codeApprovals = async list => {
  const host = $('#cElsewhere');
  for (const [id, card] of elsewhere) if (!list.some(a => a.id === id)) { card?.remove(); elsewhere.delete(id); approvals.delete(id); }
  for (const a of list) {
    if (elsewhere.has(a.id)) continue;
    elsewhere.set(a.id, null);
    const it = { id: a.id, name: a.name, args: a.args || {}, status: 'approval', preview: await buildPreview(a.name, a.args || {}) };
    if (a.risks?.length) it.preview.risks = a.risks;
    if (!elsewhere.has(a.id)) continue;   // answered while the preview loaded
    approvals.set(a.id, async d => {
      approvals.delete(a.id); elsewhere.get(a.id)?.remove();
      try { await api('/api/activity/answer', { json: { page: a.page, id: a.id, ...d } }); }
      catch (e) { toastError("Couldn't answer the agent", e); }
      if (!elsewhere.size || [...elsewhere.values()].every(c => !c?.isConnected)) host.hidden = true;
    });
    const card = toolCard(it); elsewhere.set(a.id, card); host.append(card);
  }
  host.hidden = !host.querySelector('details');
};
window.codeRemote = async ids => {
  try { sessionsList = (await api('/api/code/sessions')).sessions || []; } catch { return; }
  if (!session) return;
  if (ids.includes(session.id) && !abort && sessionsList.some(s => s.id === session.id)) {
    const y = $('#cTranscript').scrollTop;
    await loadSession(session.id);
    if (!codeStick) $('#cTranscript').scrollTop = y;
  } else renderSessionSelect();
};

// ==== Init
(async function initCode() {
  $('#cMode').value = LS.get('codeMode', 'ask');
  updateModeNote();
  $('#cThink').value = LS.get('codeThink', 'auto');
  $('#cAuto').value = LS.get('codeAuto', '0');
  session = newSession();
  await loadWorkspaces();
  try { sessionsList = (await api('/api/code/sessions')).sessions || []; } catch { sessionsList = []; }
  const saved = LS.get('codeSession', null);
  const last = sessionsList.some(s => s.id === saved) ? saved : sessionsList[0]?.id;   // reopen the latest session
  if (last) await loadSession(last);
  else afterSessionChange();
})();
})();
