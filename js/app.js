// The playground: compiles as you type, runs programs in a worker, and links the source to the
// WebAssembly it becomes.

import { Editor } from './editor.js';
import { EXAMPLES } from './examples.js';
import { lex, KilnError } from './lexer.js';
import { parse } from './parser.js';
import { check } from './check.js';
import { generate } from './codegen.js';
import { toWat } from './wat.js';
import { generateProgram } from './fuzz.js';
import { TRAP } from './runtime.js';

const $ = s => document.querySelector(s);
const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* storage blocked: nothing is remembered */
    }
  },
};
const fmt = n => n.toLocaleString('en-GB');
const msText = x => (x < 1 ? `${x.toFixed(2)} ms` : x < 100 ? `${x.toFixed(1)} ms` : x < 10000 ? `${Math.round(x)} ms` : `${(x / 1000).toFixed(1)} s`);
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ICON_BAD = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zm-.9 4.2h1.8v5.8H9.1zm.9 9.1a1.15 1.15 0 1 1 0-2.3 1.15 1.15 0 0 1 0 2.3z"/></svg>';

const state = {
  compiled: null, // {program, gen, tokens, ms, wat}
  error: null,
  optimize: true,
  tab: 'output',
  running: null,
  hot: [],
  runtimeDiag: null,
};

// ---------- the editor, compiled as you type ----------

const editor = new Editor($('#editor'), {
  onChange: () => {
    state.runtimeDiag = null;
    scheduleCompile();
    scheduleSave();
    syncExampleSelect();
  },
  onCursor: line => linkSourceLine(line),
  onRun: e => start(e.shiftKey ? 'compare' : 'run'),
});

let compileTimer;
function scheduleCompile() {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(compileNow, 120);
}

function compileNow() {
  clearTimeout(compileTimer);
  const src = editor.value;
  const t0 = performance.now();
  // how far it got, stage by stage, for the pipeline section
  const partial = { src, tokens: null, ast: null };
  state.partial = partial;
  try {
    partial.tokens = lex(src);
    partial.ast = parse(src);
    const program = check(partial.ast);
    const gen = generate(program, { optimize: state.optimize });
    state.compiled = { program, gen, tokens: partial.tokens, ms: performance.now() - t0, src };
    state.error = null;
  } catch (e) {
    if (!(e instanceof KilnError)) {
      console.error(e);
      state.error = { message: `Internal compiler error: ${e.message}`, at: { line: 1, col: 1, offset: 0, len: 0 }, kind: 'internal' };
    } else {
      state.error = e;
    }
    state.compiled = null;
  }
  const d = state.error ? { ...state.error.at, kind: state.error.kind } : state.runtimeDiag;
  editor.setDiagnostic(d);
  renderStatus();
  renderWat();
  renderBinary();
  renderPipeline();
}

const where = at => `Line ${at.line}, column ${at.col}`;

function renderStatus() {
  const el = $('#status');
  if (state.error) {
    const kind = state.error.kind === 'type' ? 'Type error' : state.error.kind === 'internal' ? 'Bug' : 'Syntax error';
    el.innerHTML = `<span class="bad" aria-hidden="true">✕</span> <span>${kind}: <button type="button" class="link-button" id="goto-error">${where(state.error.at)}</button> ${esc(state.error.message)}</span>`;
    $('#goto-error').onclick = () => editor.select(state.error.at.offset, state.error.at.len);
    return;
  }
  const { gen, ms } = state.compiled;
  const n = state.compiled.program.fns.length;
  el.innerHTML = `<span class="ok" aria-hidden="true">✓</span> <span>Compiled in ${msText(ms)} to <b>${fmt(gen.bytes.length)}</b> bytes of WebAssembly · ${n} ${n === 1 ? 'function' : 'functions'}${state.optimize ? ' · optimized' : ''}</span>`;
}

// ---------- the WebAssembly text, linked to the source ----------

const WAT_TOKEN = /(;;.*$)|(\$[\w.]+)|("(?:[^"\\]|\\.)*")|(\b[a-z][a-z0-9_]*\.[a-z0-9_.=]+)|(\b(?:block|loop|if|else|end|br_if|br|call|return|drop|select|unreachable)\b)|(\b(?:module|import|func|param|result|local|memory|global|export|data|mut|i32|f64)\b)|(-?\b\d[\d.e+-]*\b|\bnan\b|-?\binf\b)/g;

function colorWat(text) {
  let html = '';
  let last = 0;
  WAT_TOKEN.lastIndex = 0;
  for (let m; (m = WAT_TOKEN.exec(text));) {
    html += esc(text.slice(last, m.index));
    const cls = m[1] ? 'wm' : m[2] ? 'wv' : m[3] ? 'ws' : m[4] ? 'wi' : m[5] ? 'wc' : m[6] ? 'wk' : 'wn';
    html += `<span class="${cls}">${esc(m[0])}</span>`;
    last = m.index + m[0].length;
  }
  return html + esc(text.slice(last));
}

function renderWat() {
  const box = $('#wat');
  state.hot = [];
  if (!state.compiled) {
    box.innerHTML = '<p class="placeholder">Fix the error in the source to see the WebAssembly.</p>';
    $('#wat-info').textContent = '';
    return;
  }
  const { lines } = toWat(state.compiled.gen.module);
  state.compiled.wat = lines;
  box.innerHTML = lines.map((l, i) => `<div class="wl"${l.at ? ` data-line="${l.at.line}"` : ''} data-i="${i}">${colorWat(l.text) || ' '}</div>`).join('');
  $('#wat-info').textContent = `${fmt(lines.length)} lines`;
  linkSourceLine(editor.cursorLine(), false);
}

function linkSourceLine(line, scroll = true) {
  for (const el of state.hot) el.classList.remove('hot');
  if (!state.compiled) return;
  state.hot = [...document.querySelectorAll(`#wat .wl[data-line="${line}"]`)];
  for (const el of state.hot) el.classList.add('hot');
  const n = state.hot.filter(el => !/^\s*$/.test(el.textContent)).length;
  $('#wat-link').textContent = n
    ? `Line ${line} of the source became the ${n} highlighted ${n === 1 ? 'line' : 'lines'}.`
    : `Line ${line} of the source has no instructions of its own.`;
  if (scroll && n && state.tab === 'wat') {
    const box = $('#wat');
    const el = state.hot[0];
    if (el.offsetTop < box.scrollTop || el.offsetTop > box.scrollTop + box.clientHeight - 40) box.scrollTop = el.offsetTop - box.clientHeight / 3;
  }
}

$('#wat').addEventListener('mouseover', e => {
  const el = e.target.closest('.wl[data-line]');
  editor.mark(el ? [Number(el.dataset.line)] : []);
});
$('#wat').addEventListener('mouseleave', () => editor.mark([]));
$('#wat').addEventListener('click', e => {
  const el = e.target.closest('.wl[data-line]');
  if (!el || !state.compiled?.wat) return;
  const at = state.compiled.wat[Number(el.dataset.i)].at;
  if (at) editor.select(at.offset, at.len);
});

// ---------- the binary ----------

function renderBinary() {
  const tbody = $('#sections tbody');
  const hex = $('#hex');
  if (!state.compiled) {
    tbody.innerHTML = '';
    hex.innerHTML = '';
    $('#bin-info').textContent = 'Fix the error in the source to see the binary.';
    return;
  }
  const { bytes, sections } = state.compiled.gen;
  const total = bytes.length;
  $('#bin-info').textContent = `${fmt(total)} bytes: an 8-byte header ("\\0asm", version 1), then ${sections.length} sections`;
  tbody.innerHTML = sections.map(s => {
    const pct = (100 * s.size) / total;
    return `<tr><td>${esc(s.name)} <span class="muted">(id ${s.id})</span></td><td class="num">0x${s.start.toString(16).padStart(4, '0')}</td><td class="num">${fmt(s.size)}</td>`
      + `<td><span class="meter"><span style="width:${Math.max(pct, 0.6).toFixed(1)}%"></span><span>${pct < 1 ? '<1' : Math.round(pct)}%</span></span></td></tr>`;
  }).join('');
  const parts = [{ name: 'header', start: 0, size: 8 }, ...sections];
  const out = [];
  const limit = 64 * 1024;
  for (const p of parts) {
    out.push(`<span class="h">${p.name === 'header' ? 'header: magic number and version' : `${esc(p.name)} section, ${fmt(p.size)} bytes`}</span>`);
    for (let a = p.start; a < Math.min(p.start + p.size, limit); a += 16) {
      const end = Math.min(a + 16, p.start + p.size);
      const row = [...bytes.slice(a, end)];
      const hexs = row.map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
      const ascii = row.map(b => (b >= 32 && b < 127 ? String.fromCharCode(b) : '·')).join('');
      out.push(`<span class="o">${a.toString(16).padStart(6, '0')}</span>  ${hexs}  <span class="a">${esc(ascii)}</span>`);
    }
  }
  if (total > limit) out.push('<span class="h">(the rest is not shown)</span>');
  hex.innerHTML = out.join('\n');
}

// ---------- the pipeline section ----------

function countNodes(n) {
  if (!n || typeof n !== 'object') return 0;
  if (Array.isArray(n)) return n.reduce((s, x) => s + countNodes(x), 0);
  let c = n.kind && n.kind !== 'Type' ? 1 : 0;
  for (const [k, v] of Object.entries(n)) {
    if (k !== 'at' && k !== 'opAt' && k !== 'nameAt' && k !== 'close' && typeof v === 'object') c += countNodes(v);
  }
  return c;
}

function renderPipeline() {
  const set = (id, text) => {
    $(id).textContent = text;
  };
  const c = state.compiled;
  if (!c) {
    const p = state.partial;
    for (const id of ['#p-lex', '#p-parse', '#p-check', '#p-gen', '#p-asm']) set(id, '—');
    if (p.tokens) set('#p-lex', `${fmt(p.src.length)} characters → ${fmt(p.tokens.length - 1)} tokens`);
    if (p.ast) set('#p-parse', `${fmt(countNodes(p.ast.fns))} nodes in the tree`);
    const failed = !p.tokens ? '#p-lex' : !p.ast ? '#p-parse' : state.error.kind === 'internal' ? '#p-gen' : '#p-check';
    set(failed, `Stopped here: ${state.error.message}`);
    return;
  }
  const { program, gen, tokens, src } = c;
  const vars = program.fns.reduce((s, f) => s + f.slotTypes.length, 0);
  const instrs = gen.module.funcs.reduce((s, f) => s + f.body.length, 0);
  const st = gen.stats;
  const dropped = st.boundsChecksDropped + st.divChecksDropped;
  const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
  set('#p-lex', `${fmt(src.length)} characters → ${fmt(tokens.length - 1)} tokens`);
  set('#p-parse', `${fmt(countNodes(program.fns))} nodes in the tree`);
  set('#p-check', `${program.fns.length} ${program.fns.length === 1 ? 'function' : 'functions'}, ${vars} ${vars === 1 ? 'variable' : 'variables'}, ${program.strings.length} ${program.strings.length === 1 ? 'string' : 'strings'}`);
  set('#p-gen', state.optimize
    ? `${fmt(instrs)} instructions; ${plural(st.folded, 'constant', 'constants')} folded, ${plural(dropped, 'check', 'checks')} dropped`
    : `${fmt(instrs)} instructions, unoptimized`);
  set('#p-asm', `${fmt(gen.bytes.length)} bytes in ${gen.sections.length} sections`);
}

// ---------- running ----------

let worker = null;
let runId = 0;
let watchdog = null;
const outputEl = $('#output');
const MAX_SHOWN = 200000;

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = onWorker;
    worker.onerror = e => {
      if (!state.running) return;
      finishRun();
      setRunState(`The worker failed to start: ${esc(e.message ?? 'unknown error')}`);
    };
  }
  return worker;
}

function setRunState(html, running = false) {
  $('#run-state').innerHTML = running ? `<span class="spin" aria-hidden="true"></span>${html}` : html;
  $('#stop').hidden = !running;
}

function start(mode) {
  compileNow();
  switchTab('output');
  if (state.error) {
    $('#trap').hidden = false;
    $('#trap').innerHTML = `${ICON_BAD}<span>The program doesn't compile yet. <button type="button" class="link-button" id="trap-go">${where(state.error.at)}</button>: ${esc(state.error.message)}</span>`;
    $('#trap-go').onclick = () => editor.select(state.error.at.offset, state.error.at.len);
    editor.select(state.error.at.offset, state.error.at.len);
    return;
  }
  if (state.running) stop(null);
  const id = ++runId;
  state.running = { id, mode, shown: 0, truncated: false };
  outputEl.textContent = '';
  $('#trap').hidden = true;
  $('#compare-result').hidden = true;
  state.runtimeDiag = null;
  editor.setDiagnostic(null);
  setRunState('Running…', true);
  getWorker().postMessage({ id, source: editor.value, optimize: state.optimize, mode, limit: 1 << 20 });
  clearTimeout(watchdog);
  const seconds = mode === 'compare' ? 60 : 15;
  watchdog = setTimeout(() => stop(`Stopped after ${seconds} seconds: the program may never finish.`), seconds * 1000);
}

function stop(message = 'Stopped.') {
  if (!state.running) return;
  worker?.terminate();
  worker = null;
  finishRun();
  if (message) setRunState(esc(message));
}

function finishRun() {
  clearTimeout(watchdog);
  state.running = null;
  $('#stop').hidden = true;
}

function appendOutput(text) {
  const r = state.running;
  if (r.truncated) return;
  if (r.shown + text.length > MAX_SHOWN) {
    // end on a whole line
    let part = text.slice(0, MAX_SHOWN - r.shown);
    const nl = part.lastIndexOf('\n');
    part = nl >= 0 ? part.slice(0, nl + 1) : `${part}\n`;
    outputEl.append(part, '… (the rest of the output is not shown)');
    r.truncated = true;
    return;
  }
  outputEl.append(text);
  r.shown += text.length;
}

function onWorker({ data }) {
  const r = state.running;
  if (!r || data.id !== r.id) return;
  if (data.type === 'out') appendOutput(data.text);
  else if (data.type === 'progress') setRunState('WebAssembly done. Now timing the interpreter…', true);
  else if (data.type === 'error') {
    finishRun();
    setRunState(esc(data.message));
  } else if (data.type === 'done') {
    finishRun();
    showResult(data, r.mode);
  }
}

function showResult({ compileMs, wasm, interp }, mode) {
  const ran = wasm.trap ? 'Stopped' : 'Ran';
  setRunState(`${ran} after <b>${msText(wasm.ms)}</b> <span class="muted">(compiled and instantiated in ${msText(compileMs)})</span>`);
  $('#p-run').textContent = `Last run: ${msText(wasm.ms)}${interp ? `; the interpreter took ${msText(interp.ms)}` : ''}`;
  if (wasm.trap) {
    const t = wasm.trap;
    const at = t.at;
    $('#trap').hidden = false;
    const limit = t.code === TRAP.outputLimit;
    $('#trap').innerHTML = limit
      ? `${ICON_BAD}<span><b>Too much output.</b> The program printed more than a megabyte, so it was stopped.</span>`
      : `${ICON_BAD}<span><b>Run-time error.</b> ${esc(t.message)}${at ? `, at <button type="button" class="link-button" id="trap-go">line ${at.line}, column ${at.col}</button>` : ''}.</span>`;
    if (at && !limit) {
      state.runtimeDiag = { ...at, kind: 'runtime' };
      editor.setDiagnostic(state.runtimeDiag);
      $('#trap-go').onclick = () => editor.select(at.offset, at.len);
    }
  }
  if (mode === 'compare' && interp) {
    const max = Math.max(wasm.ms, interp.ms, 0.001);
    const ratio = interp.ms / Math.max(wasm.ms, 0.001);
    const box = $('#compare-result');
    box.hidden = false;
    const verdict = max < 5
      ? 'Under 5 ms each: too quick to time fairly. Try a bigger example, such as Quicksort or N-body'
      : ratio >= 1.05
        ? `WebAssembly was <b>${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}× faster</b>`
        : ratio > 1 / 1.05
          ? 'They took about the same time'
          : `The interpreter was <b>${(1 / ratio).toFixed(1)}× faster</b> this time`;
    box.innerHTML = `<h3>WebAssembly against the reference interpreter</h3>
      <div class="bars" role="img" aria-label="Run time: WebAssembly ${msText(wasm.ms)}, interpreter ${msText(interp.ms)}">
        <span class="label">WebAssembly</span><span class="track"><span class="bar main" style="width:${((100 * wasm.ms) / max).toFixed(2)}%"></span></span><span class="val">${msText(wasm.ms)}</span>
        <span class="label">Interpreter</span><span class="track"><span class="bar" style="width:${((100 * interp.ms) / max).toFixed(2)}%"></span></span><span class="val">${msText(interp.ms)}</span>
      </div>
      <p class="verdict">${verdict}. ${interp.same ? '<span class="ok">✓ Both printed exactly the same output</span>' : '<span class="bad">✕ The outputs differ: that is a bug in Kiln</span>'}${wasm.trap ? ' and stopped with the same error.' : '.'}</p>`;
  }
}

$('#run').addEventListener('click', () => start('run'));
$('#compare').addEventListener('click', () => start('compare'));
$('#stop').addEventListener('click', () => stop());
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && document.activeElement !== editor.ta) {
    e.preventDefault();
    start(e.shiftKey ? 'compare' : 'run');
  }
});

// ---------- tabs ----------

const TABS = ['output', 'wat', 'binary'];
function switchTab(name) {
  state.tab = name;
  for (const t of TABS) {
    const tab = $(`#tab-${t}`);
    tab.setAttribute('aria-selected', String(t === name));
    tab.tabIndex = t === name ? 0 : -1;
    $(`#panel-${t}`).hidden = t !== name;
  }
  if (name === 'wat') linkSourceLine(editor.cursorLine());
}
for (const t of TABS) $(`#tab-${t}`).addEventListener('click', () => switchTab(t));
$('.tabs').addEventListener('keydown', e => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const i = TABS.indexOf(state.tab);
  const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
  switchTab(next);
  $(`#tab-${next}`).focus();
});

// ---------- examples, sharing, drafts ----------

const select = $('#example');
select.innerHTML = `${EXAMPLES.map(e => `<option value="${e.id}">${esc(e.title)}</option>`).join('')}<option value="" disabled>Your program</option>`;

function syncExampleSelect() {
  const match = EXAMPLES.find(e => e.source === editor.value);
  select.value = match ? match.id : '';
}

function load(src) {
  editor.value = src;
  state.runtimeDiag = null;
  syncExampleSelect();
  compileNow();
  outputEl.textContent = '';
  $('#trap').hidden = true;
  $('#compare-result').hidden = true;
  if (!state.running) setRunState('Press <b>Run</b> (Ctrl+Enter) to compile and run the program. <b>Compare</b> also runs it in the reference interpreter.');
}

select.addEventListener('change', () => {
  const ex = EXAMPLES.find(e => e.id === select.value);
  if (!ex) return;
  load(ex.source);
  history.replaceState(null, '', `#${ex.id}`);
  scheduleSave();
});

$('#optimize').addEventListener('change', e => {
  state.optimize = e.target.checked;
  compileNow();
});

let saveTimer;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.set('kiln-draft', editor.value), 400);
}

const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function encodeShare(src) {
  const bytes = new TextEncoder().encode(src);
  if (typeof CompressionStream === 'undefined') return `text=${b64url(bytes)}`;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return `src=${b64url(new Uint8Array(await new Response(stream).arrayBuffer()))}`;
}

async function decodeShare(hash) {
  if (hash.startsWith('text=')) return new TextDecoder().decode(unb64url(hash.slice(5)));
  const stream = new Blob([unb64url(hash.slice(4))]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new TextDecoder().decode(await new Response(stream).arrayBuffer());
}

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    t.hidden = true;
  }, 2200);
}

$('#share').addEventListener('click', async () => {
  const hash = await encodeShare(editor.value);
  history.replaceState(null, '', `#${hash}`);
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Link copied: it holds the whole program');
  } catch {
    toast('The link to this program is now in the address bar');
  }
});

$('#random').addEventListener('click', () => {
  const seed = Math.floor(Math.random() * 1e9);
  load(`// A random program from the fuzzer (seed ${seed}). Compare runs it
// in the interpreter and as WebAssembly: the two must print exactly
// the same thing, and stop with the same error if there is one.\n\n${generateProgram(seed)}\n`);
  scheduleSave();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  start('compare');
});

// ---------- theme ----------

$('#theme').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set('kiln-theme', next);
});

// ---------- start ----------

async function init() {
  const hash = decodeURIComponent(location.hash.slice(1));
  let src = null;
  if (hash.startsWith('src=') || hash.startsWith('text=')) {
    try {
      src = await decodeShare(hash);
    } catch {
      toast("That link's program could not be read");
    }
  }
  if (src === null) src = EXAMPLES.find(e => e.id === hash)?.source ?? null;
  if (src === null) src = store.get('kiln-draft');
  if (!src) src = EXAMPLES[0].source;
  load(src);
}

init();
