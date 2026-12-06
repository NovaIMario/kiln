// The WebAssembly text format (WAT) of a generated module, for people to read. Each line keeps the
// source span it came from, so the playground can link source lines and WebAssembly lines.

import { formatFloat } from './runtime.js';

const watFloat = x => {
  if (Number.isNaN(x)) return 'nan';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (Object.is(x, -0)) return '-0';
  return formatFloat(x);
};

const watString = bytes => {
  let s = '';
  for (const b of bytes) {
    if (b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c) s += String.fromCharCode(b);
    else s += `\\${b.toString(16).padStart(2, '0')}`;
  }
  return `"${s}"`;
};

/**
 * @returns {{text: string, lines: {text: string, at: object | null, fn: number | null}[]}}
 *   fn is the index of the function a line belongs to, among the module's own functions
 */
export function toWat(mod) {
  const lines = [];
  const line = (text, at = null, fn = null) => lines.push({ text, at, fn });
  const fnNames = [...mod.imports.map(im => im.name), ...mod.funcs.map(f => f.name)];
  const sig = (params, results, named) => {
    const p = params.length ? ` (param${params.map(x => (named ? ` $${x.name} ${x.type}` : ` ${x.type ?? x}`)).join('')})` : '';
    const r = results.length ? ` (result ${results.join(' ')})` : '';
    return named ? params.map(x => ` (param $${x.name} ${x.type})`).join('') + r : p + r;
  };

  line('(module');
  for (const im of mod.imports) line(`  (import "${im.module}" "${im.name}" (func $${im.name}${sig(im.params, im.results, false)}))`);
  line(`  (memory (export "memory") ${mod.memory.min} ${mod.memory.max})`);
  for (const g of mod.globals) line(`  (global $${g.name} (mut ${g.type}) (i32.const ${g.init}))`);
  for (const e of mod.exports) if (e.kind === 'func') line(`  (export "${e.name}" (func $${fnNames[e.index]}))`);

  mod.funcs.forEach((f, fi) => {
    const all = [...f.params, ...f.locals];
    const at0 = f.source ? f.source.at : null;
    line('', null, fi);
    line(`  (func $${f.name}${sig(f.params, f.results, true)}`, at0 && { ...at0, len: f.source.body.at.offset - at0.offset }, fi);
    for (const l of f.locals) line(`    (local $${l.name} ${l.type})`, null, fi);
    let depth = 2;
    for (const ins of f.body) {
      const [op, a, b] = ins;
      if (op === 'end' || op === 'else') depth--;
      let text = op;
      switch (op) {
        case 'block': case 'loop': case 'if':
          if (ins.label) text += ` $${ins.label}`;
          if (a) text += ` (result ${a})`;
          break;
        case 'br': case 'br_if':
          text += ins.target ? ` $${ins.target}` : ` ${a}`;
          break;
        case 'call':
          text += ` $${fnNames[a]}`;
          break;
        case 'local.get': case 'local.set': case 'local.tee':
          text += ` $${all[a].name}`;
          break;
        case 'global.get': case 'global.set':
          text += ` $${mod.globals[a].name}`;
          break;
        case 'i32.load': case 'f64.load': case 'i32.store': case 'f64.store': {
          const natural = op.startsWith('f64') ? 3 : 2;
          if (b) text += ` offset=${b}`;
          if (a !== natural) text += ` align=${1 << a}`;
          break;
        }
        case 'i32.const':
          text += ` ${a}`;
          break;
        case 'f64.const':
          text += ` ${watFloat(a)}`;
          break;
        default:
          break;
      }
      if (ins.note) text = `${text.padEnd(22)} ;; ${ins.note}`;
      line(`${'  '.repeat(depth)}${text}`, ins.at ?? null, fi);
      if (op === 'block' || op === 'loop' || op === 'if' || op === 'else') depth++;
    }
    line('  )', null, fi);
  });

  for (const d of mod.data) {
    line('');
    d.strings.forEach((s, i) => {
      const bytes = [...s].map(c => c.charCodeAt(0));
      line(`  (data (i32.const ${d.offsets[i]}) ${watString(bytes)})`);
    });
  }
  line(')');
  return { text: lines.map(l => l.text).join('\n'), lines };
}
