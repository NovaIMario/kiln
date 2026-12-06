// A small code editor with no dependencies: a transparent textarea laid exactly over a
// syntax-highlighted copy of its text. The outer box scrolls both together, with the line
// numbers. Typing, selection, undo and the clipboard are the textarea's own.

import { KEYWORDS } from './lexer.js';
import { BUILTIN_NAMES } from './check.js';

const TYPES = new Set(['int', 'float', 'bool']);
const TOKEN = /(\/\/[^\n]*)|(\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?)|(0[xX][\da-fA-F_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(\s+)|([^\s\w"])/g;

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Split source into [start, end, class] runs for highlighting. */
export function highlight(src) {
  const runs = [];
  TOKEN.lastIndex = 0;
  for (let m; (m = TOKEN.exec(src));) {
    const start = m.index;
    const end = start + m[0].length;
    let cls = '';
    if (m[1] || m[2]) cls = 'c';
    else if (m[3]) cls = 's';
    else if (m[4]) cls = 'n';
    else if (m[5]) {
      const w = m[5];
      if (KEYWORDS.has(w)) cls = w === 'true' || w === 'false' ? 'n' : 'k';
      else if (TYPES.has(w)) cls = 't';
      else if (BUILTIN_NAMES.has(w)) cls = 'b';
      else if (/^\s*\(/.test(src.slice(end, end + 40))) cls = 'f';
    }
    runs.push([start, end, cls]);
  }
  return runs;
}

export class Editor {
  /**
   * @param {HTMLElement} root
   * @param {{onChange?: (src: string) => void, onCursor?: (line: number) => void, onRun?: (e: KeyboardEvent) => void}} handlers
   */
  constructor(root, { onChange, onCursor, onRun } = {}) {
    this.root = root;
    root.classList.add('ed');
    // .ed scrolls; .ed-inner is as big as the text (or the box); the textarea covers .ed-code exactly
    root.innerHTML = `<div class="ed-inner"><div class="ed-gutter" aria-hidden="true"></div>
      <div class="ed-code"><div class="ed-bands" aria-hidden="true"></div><pre class="ed-hl" aria-hidden="true"></pre>
      <textarea class="ed-input" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Kiln source code"></textarea></div></div>`;
    this.gutter = root.querySelector('.ed-gutter');
    this.bands = root.querySelector('.ed-bands');
    this.hl = root.querySelector('.ed-hl');
    this.ta = root.querySelector('textarea');
    this.diag = null;
    this.marked = [];
    this.onChange = onChange;
    this.onCursor = onCursor;
    this.lastLine = 0;
    this.ta.addEventListener('input', () => {
      this.render();
      this.caretIntoView();
      this.onChange?.(this.ta.value);
    });
    this.ta.addEventListener('keydown', e => this.key(e, onRun));
    const cursor = () => {
      const line = this.cursorLine();
      if (line !== this.lastLine) {
        this.lastLine = line;
        this.onCursor?.(line);
      }
    };
    this.ta.addEventListener('keyup', cursor);
    this.ta.addEventListener('click', cursor);
    this.ta.addEventListener('focus', cursor);
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === this.ta) cursor();
    });
  }

  get value() {
    return this.ta.value;
  }

  set value(src) {
    this.ta.value = src;
    this.diag = null;
    this.render();
    this.root.scrollTop = 0;
    this.root.scrollLeft = 0;
  }

  /** Line height and character width, measured once from the rendered text. */
  metrics() {
    if (!this.m) {
      const probe = document.createElement('span');
      probe.textContent = 'x'.repeat(40);
      this.hl.appendChild(probe);
      const r = probe.getBoundingClientRect();
      probe.remove();
      const cs = getComputedStyle(this.hl);
      this.m = { ch: r.width / 40, lh: parseFloat(cs.lineHeight), top: parseFloat(cs.paddingTop), left: parseFloat(cs.paddingLeft) };
    }
    return this.m;
  }

  render() {
    const src = this.ta.value;
    const d = this.diag;
    let html = '';
    for (const [s, e, cls] of highlight(src)) {
      // split runs at the edges of the diagnostic, so its characters can be underlined
      const cuts = [s];
      if (d && d.start > s && d.start < e) cuts.push(d.start);
      if (d && d.end > s && d.end < e) cuts.push(d.end);
      cuts.push(e);
      for (let i = 0; i < cuts.length - 1; i++) {
        const a = cuts[i];
        const b = cuts[i + 1];
        const inErr = d && a >= d.start && a < d.end;
        const c = [cls, inErr ? `err ${d.kind}` : ''].filter(Boolean).join(' ');
        const text = esc(src.slice(a, b));
        html += c ? `<span class="${c}">${text}</span>` : text;
      }
    }
    // an error at the very end of the text (say, a missing brace) still needs something to underline
    if (d && d.start >= src.length) html += `<span class="err ${d.kind}"> </span>`;
    this.hl.innerHTML = `${html}\n `;
    const lines = src.split('\n').length;
    if (lines !== this.lines || d?.line !== this.diagLine) {
      this.lines = lines;
      this.diagLine = d?.line;
      let g = '';
      for (let i = 1; i <= lines; i++) g += i === d?.line ? `<span class="bad">${i}</span>\n` : `${i}\n`;
      this.gutter.innerHTML = g;
    }
    this.drawBands();
  }

  /** Underline a span: {offset, len, line, kind: 'syntax' | 'type' | 'runtime'}, or null to clear. */
  setDiagnostic(d) {
    this.diag = d && { start: d.offset, end: d.offset + Math.max(1, d.len), line: d.line, kind: d.kind };
    this.render();
  }

  /** Shade whole source lines, as the WebAssembly view points at them. */
  mark(lines) {
    this.marked = lines;
    this.drawBands();
  }

  drawBands() {
    const { lh, top } = this.metrics();
    this.bands.innerHTML = this.marked.map(l => `<div style="top:${top + (l - 1) * lh}px;height:${lh}px"></div>`).join('');
  }

  cursorLine() {
    const v = this.ta.value;
    let n = 1;
    for (let i = 0; i < this.ta.selectionStart; i++) if (v.charCodeAt(i) === 10) n++;
    return n;
  }

  select(offset, len) {
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(offset, offset + len);
    this.caretIntoView(true);
  }

  /** Keep the caret inside the scrolled box (the textarea itself never scrolls). */
  caretIntoView(center = false) {
    const { ch, lh, top, left } = this.metrics();
    const v = this.ta.value.slice(0, this.ta.selectionStart);
    const line = v.split('\n').length - 1;
    const col = v.length - v.lastIndexOf('\n') - 1;
    const gw = this.gutter.offsetWidth;
    const y = top + line * lh;
    const x = left + col * ch;
    const box = this.root;
    if (center && (y < box.scrollTop || y + lh > box.scrollTop + box.clientHeight)) {
      box.scrollTop = y - box.clientHeight / 2;
    } else if (y < box.scrollTop) box.scrollTop = y - lh;
    else if (y + 2 * lh > box.scrollTop + box.clientHeight) box.scrollTop = y + 2 * lh - box.clientHeight;
    const visible = box.clientWidth - gw;
    if (x < box.scrollLeft + 8) box.scrollLeft = Math.max(0, x - 40);
    else if (x + 3 * ch > box.scrollLeft + visible) box.scrollLeft = x + 3 * ch - visible;
  }

  /** Insert text as if typed, so that undo still works. */
  insert(text) {
    if (!document.execCommand('insertText', false, text)) {
      const { selectionStart: a, selectionEnd: b, value } = this.ta;
      this.ta.value = value.slice(0, a) + text + value.slice(b);
      this.ta.selectionStart = this.ta.selectionEnd = a + text.length;
      this.ta.dispatchEvent(new Event('input'));
    }
  }

  key(e, onRun) {
    const ta = this.ta;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      onRun?.(e);
      return;
    }
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const { selectionStart: a, selectionEnd: b, value } = ta;
      const multi = value.slice(a, b).includes('\n');
      if (!multi && !e.shiftKey) {
        e.preventDefault();
        this.insert('  ');
        return;
      }
      // indent or outdent every selected line
      e.preventDefault();
      const start = value.lastIndexOf('\n', a - 1) + 1;
      const block = value.slice(start, b);
      const changed = e.shiftKey ? block.replace(/^ {1,2}/gm, '') : block.replace(/^/gm, '  ');
      ta.setSelectionRange(start, b);
      this.insert(changed);
      ta.setSelectionRange(start, start + changed.length);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // keep the indentation, and add a level after an opening brace
      e.preventDefault();
      const { selectionStart: a, value } = ta;
      const lineStart = value.lastIndexOf('\n', a - 1) + 1;
      const indent = /^ */.exec(value.slice(lineStart, a))[0];
      const before = value.slice(lineStart, a).trimEnd();
      const after = value.slice(a, value.indexOf('\n', a) === -1 ? value.length : value.indexOf('\n', a)).trim();
      if (before.endsWith('{') && after.startsWith('}')) {
        this.insert(`\n${indent}  \n${indent}`);
        ta.selectionStart = ta.selectionEnd = a + indent.length + 3;
      } else {
        this.insert(`\n${indent}${before.endsWith('{') ? '  ' : ''}`);
      }
      return;
    }
    if (e.key === '}') {
      // a closing brace on an otherwise empty line goes back one level
      const { selectionStart: a, value } = ta;
      const lineStart = value.lastIndexOf('\n', a - 1) + 1;
      const head = value.slice(lineStart, a);
      if (/^ {2,}$/.test(head)) {
        e.preventDefault();
        ta.setSelectionRange(a - 2, a);
        this.insert('}');
      }
    }
  }
}
