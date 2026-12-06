// Differential fuzzing: generate random, well-typed Kiln programs, run each one in the reference
// interpreter and as WebAssembly (with and without optimizations), and demand the same output
// down to the character, and the same error at the same source position. A program that
// disagrees is cut down line by line to a small one that still disagrees.
//
// Programs always terminate: loops have small constant bounds or a counter, and functions only
// call functions defined before them, so there is no recursion.

import { frontEnd, runWasm, runInterp } from './compile.js';
import { generate } from './codegen.js';
import { KilnError } from './lexer.js';

/** mulberry32: a small, fast, seeded generator */
export function random(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: xs => xs[Math.floor(next() * xs.length)],
    chance: p => next() < p,
  };
}

const SCALARS = ['int', 'float', 'bool'];
const INT_EDGES = ['0', '1', '2', '3', '7', '10', '31', '32', '255', '65536', '2147483647', '(-1)', '(-2)', '(-2147483648)', '(-2147483647)'];
const FLOAT_EDGES = ['0.0', '(-0.0)', '0.5', '1.0', '(-1.5)', '3.25', '1e300', '1e-300', '2.5e10', '(-7.75)', '0.1'];

const floatText = x => {
  const s = String(x);
  return /[.e]/.test(s) ? s : `${s}.0`;
};

/** A random program as source text. */
export function generateProgram(seed) {
  const r = random(seed);
  const lines = [];
  const fns = [];
  let nVar = 0;
  let indent = 1;
  const out = s => lines.push('  '.repeat(indent) + s);

  // scopes: a stack of Maps name -> {type, mut}
  let scopes;
  const visible = () => {
    const m = new Map();
    for (const sc of scopes) for (const [k, v] of sc) m.set(k, v);
    return [...m].map(([name, v]) => ({ name, ...v }));
  };
  const varsOf = (type, mutOnly = false) => visible().filter(v => v.type === type && (!mutOnly || v.mut));
  const declare = (type, mut) => {
    // now and then, shadow a visible variable instead of making a new one
    const old = visible();
    const name = old.length && r.chance(0.1) ? r.pick(old).name : `v${nVar++}`;
    scopes[scopes.length - 1].set(name, { type, mut });
    return name;
  };

  let fnIndex = 0; // functions callable from here: fns[0 .. fnIndex - 1]
  const callable = ret => fns.slice(0, fnIndex).filter(f => f.ret === ret);

  // ---------- expressions ----------

  function expr(type, d) {
    if (type === 'int') return intExpr(d);
    if (type === 'float') return floatExpr(d);
    if (type === 'bool') return boolExpr(d);
    return arrayExpr(type, d);
  }

  const leaf = type => {
    const vs = varsOf(type);
    if (vs.length && r.chance(0.6)) return r.pick(vs).name;
    if (type === 'int') return r.chance(0.6) ? r.pick(INT_EDGES) : String(r.int(-100000, 100000)).replace(/^-(.*)/, '(-$1)');
    if (type === 'float') return r.chance(0.6) ? r.pick(FLOAT_EDGES) : `(${floatText(Math.round((r.next() * 200 - 100) * 1000) / 1000)})`;
    return r.pick(['true', 'false']);
  };

  const arrays = elem => visible().filter(v => v.type === `[${elem}]`);
  const call = (ret, d) => {
    const fs = callable(ret);
    if (!fs.length) return null;
    const f = r.pick(fs);
    return `${f.name}(${f.params.map(t => expr(t, d - 1)).join(', ')})`;
  };
  const index = (elem, d) => {
    const as = arrays(elem);
    if (!as.length) return null;
    const a = r.pick(as).name;
    // a loop variable can be shadowed by a later let of any type, so check what the name means now
    const now = visible();
    const loop = loopVars.filter(l => l.array === a && now.some(v => v.name === l.name && v.type === 'int'));
    if (loop.length && r.chance(0.6)) return `${a}[${r.pick(loop).name}]`;
    const choice = r.int(0, 9);
    if (choice < 5) return `${a}[(${intExpr(d - 1)} & 3)]`;
    if (choice < 8) return `${a}[abs(${intExpr(d - 1)} % max(len(${a}), 1))]`;
    return `${a}[${intExpr(d - 1)}]`;
  };

  function intExpr(d) {
    if (d <= 0 || r.chance(0.25)) return leaf('int');
    for (;;) {
      switch (r.int(0, 13)) {
        case 0: case 1: case 2: {
          const op = r.pick(['+', '-', '*', '+', '-', '&', '|', '^', '<<', '>>']);
          return `(${intExpr(d - 1)} ${op} ${intExpr(d - 1)})`;
        }
        case 3: {
          const op = r.pick(['/', '%']);
          const k = r.int(0, 9);
          const right = k < 5 ? `(${intExpr(d - 1)} | 1)` : k < 8 ? r.pick(['2', '3', '10', '(-1)', '7', '(-4)']) : intExpr(d - 1);
          return `(${intExpr(d - 1)} ${op} ${right})`;
        }
        case 4:
          return `${r.pick(['-', '~'])}${intExpr(d - 1)}`;
        case 5:
          return `(${floatExpr(d - 1)} as int)`;
        case 6:
          return `(${boolExpr(d - 1)} as int)`;
        case 7: {
          const as = visible().filter(v => v.type[0] === '[');
          if (!as.length) break;
          return `len(${r.pick(as).name})`;
        }
        case 8: {
          const e = index('int', d);
          if (e) return e;
          break;
        }
        case 9: {
          const e = call('int', d);
          if (e) return e;
          break;
        }
        case 10:
          return `abs(${intExpr(d - 1)})`;
        case 11:
          return `${r.pick(['min', 'max'])}(${intExpr(d - 1)}, ${intExpr(d - 1)})`;
        default:
          return leaf('int');
      }
    }
  }

  function floatExpr(d) {
    if (d <= 0 || r.chance(0.25)) return leaf('float');
    for (;;) {
      switch (r.int(0, 10)) {
        case 0: case 1: case 2:
          return `(${floatExpr(d - 1)} ${r.pick(['+', '-', '*', '/'])} ${floatExpr(d - 1)})`;
        case 3:
          return `-${floatExpr(d - 1)}`;
        case 4:
          return `(${intExpr(d - 1)} as float)`;
        case 5:
          return `sqrt(${floatExpr(d - 1)})`;
        case 6: {
          const f = r.pick(['abs', 'min', 'max']);
          return f === 'abs' ? `abs(${floatExpr(d - 1)})` : `${f}(${floatExpr(d - 1)}, ${floatExpr(d - 1)})`;
        }
        case 7: {
          const e = index('float', d);
          if (e) return e;
          break;
        }
        case 8: {
          const e = call('float', d);
          if (e) return e;
          break;
        }
        default:
          return leaf('float');
      }
    }
  }

  function boolExpr(d) {
    if (d <= 0 || r.chance(0.25)) return leaf('bool');
    for (;;) {
      switch (r.int(0, 9)) {
        case 0: case 1: {
          const t = r.pick(['int', 'int', 'float']);
          return `(${expr(t, d - 1)} ${r.pick(['<', '<=', '>', '>=', '==', '!='])} ${expr(t, d - 1)})`;
        }
        case 2:
          return `!${boolExpr(d - 1)}`;
        case 3: case 4:
          return `(${boolExpr(d - 1)} ${r.pick(['&&', '||', '&', '|', '^', '==', '!='])} ${boolExpr(d - 1)})`;
        case 5: {
          const e = index('bool', d);
          if (e) return e;
          break;
        }
        case 6: {
          const e = call('bool', d);
          if (e) return e;
          break;
        }
        default:
          return leaf('bool');
      }
    }
  }

  function arrayExpr(type, d) {
    const elem = type.slice(1, -1);
    const vs = varsOf(type);
    if (vs.length && r.chance(0.4)) return r.pick(vs).name;
    const k = r.int(0, 9);
    if (k < 4) {
      const n = r.int(0, 9) < 8 ? String(r.int(0, 6)) : r.chance(0.7) ? `(${intExpr(d - 1)} & 7)` : intExpr(d - 1);
      return `[${expr(elem, d - 1)}; ${n}]`;
    }
    if (k < 8) return `[${Array.from({ length: r.int(1, 5) }, () => expr(elem, d - 1)).join(', ')}]`;
    const c = call(type, d);
    return c ?? `[${expr(elem, d - 1)}; 2]`;
  }

  // ---------- statements ----------

  const loopVars = []; // {name, array} for the loop variables in scope
  let loopDepth = 0;
  let inLoop = 0;

  function block(n, d) {
    scopes.push(new Map());
    for (let i = 0; i < n; i++) stmt(d);
    scopes.pop();
  }

  const randomType = () => {
    const k = r.int(0, 9);
    if (k < 6) return SCALARS[k % 3];
    return r.pick(['[int]', '[float]', '[bool]', '[int]']);
  };

  function stmt(d) {
    const k = r.int(0, 19);
    if (k < 5) {
      const t = randomType();
      const e = expr(t, 3);
      const mut = r.chance(0.6);
      const name = declare(t, mut);
      return out(`let ${mut ? 'mut ' : ''}${name} = ${e};`);
    }
    if (k < 8) {
      const vs = visible().filter(v => v.mut);
      if (!vs.length) return stmt(d);
      const v = r.pick(vs);
      if (v.type === 'int' && r.chance(0.5)) return out(`${v.name} ${r.pick(['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='])} ${intExpr(2)};`);
      if (v.type === 'float' && r.chance(0.5)) return out(`${v.name} ${r.pick(['+=', '-=', '*=', '/='])} ${floatExpr(2)};`);
      if (v.type === 'bool' && r.chance(0.3)) return out(`${v.name} ${r.pick(['&=', '|=', '^='])} ${boolExpr(2)};`);
      return out(`${v.name} = ${expr(v.type, 3)};`);
    }
    if (k < 10) {
      const as = visible().filter(v => v.type[0] === '[');
      if (!as.length) return stmt(d);
      const a = r.pick(as);
      const elem = a.type.slice(1, -1);
      const target = index(elem, 2) ?? `${a.name}[0]`;
      if (elem === 'int' && r.chance(0.3)) return out(`${target} ${r.pick(['+=', '-=', '*=', '/=', '^='])} ${intExpr(2)};`);
      if (elem === 'float' && r.chance(0.3)) return out(`${target} ${r.pick(['+=', '*=', '/='])} ${floatExpr(2)};`);
      return out(`${target} = ${expr(elem, 2)};`);
    }
    if (k < 12 && d > 0) {
      out(`if ${boolExpr(3)} {`);
      indent++;
      block(r.int(1, 3), d - 1);
      indent--;
      if (r.chance(0.5)) {
        out('} else {');
        indent++;
        block(r.int(1, 3), d - 1);
        indent--;
      }
      return out('}');
    }
    if (k < 14 && d > 0 && loopDepth < 2) {
      const i = `i${nVar++}`;
      const as = visible().filter(v => v.type[0] === '[');
      let header;
      let array = null;
      if (as.length && r.chance(0.5)) {
        // for i in 0..len(a): the code generator drops the bounds checks on a[i] here, unless a is reassigned
        array = r.pick(as).name;
        header = `for ${i} in ${r.pick(['0', '0', '1'])}..len(${array}) {`;
      } else {
        const lo = r.int(-2, 2);
        header = `for ${i} in ${lo}..${lo + r.int(0, 4)} {`;
      }
      out(header);
      indent++;
      loopDepth++;
      inLoop++;
      scopes.push(new Map([[i, { type: 'int', mut: false }]]));
      loopVars.push({ name: i, array });
      block(r.int(1, 4), d - 1);
      loopVars.pop();
      scopes.pop();
      inLoop--;
      loopDepth--;
      indent--;
      return out('}');
    }
    if (k < 15 && d > 0 && loopDepth < 2) {
      const w = `w${nVar++}`;
      out(`let mut ${w} = 0;`);
      out(`while ${w} < ${r.int(0, 4)}${r.chance(0.3) ? ` && ${boolExpr(2)}` : ''} {`);
      indent++;
      out(`${w} += 1;`);
      loopDepth++;
      inLoop++;
      block(r.int(1, 3), d - 1);
      inLoop--;
      loopDepth--;
      indent--;
      return out('}');
    }
    if (k < 16 && inLoop) {
      return out(`if ${boolExpr(2)} { ${r.pick(['break', 'continue'])}; }`);
    }
    if (k < 18) {
      const n = r.int(0, 3);
      const args = Array.from({ length: n }, () => (r.chance(0.2) ? JSON.stringify(r.pick(['x', 'value:', 'a b', '=', ''])) : expr(randomType().replace(/^\[.*\]$/, 'int'), 2)));
      return out(`print(${args.join(', ')});`);
    }
    if (k < 19) {
      const fs = callable('void');
      if (fs.length) {
        const f = r.pick(fs);
        return out(`${f.name}(${f.params.map(t => expr(t, 2)).join(', ')});`);
      }
      return out(`putc(${r.chance(0.9) ? `65 + (${intExpr(2)} & 15)` : intExpr(2)});`);
    }
    if (currentRet && currentRet !== 'void' && d > 0) {
      return out(`if ${boolExpr(2)} { return ${expr(currentRet, 2)}; }`);
    }
    return out(`putc(${r.chance(0.9) ? `65 + (${intExpr(2)} & 15)` : intExpr(2)});`);
  }

  // ---------- functions ----------

  let currentRet = null;
  const nFns = r.int(0, 3);
  for (let f = 0; f < nFns; f++) {
    const params = Array.from({ length: r.int(0, 3) }, () => randomType());
    const ret = r.pick(['int', 'float', 'bool', 'void', '[int]', 'int']);
    const name = `f${f}`;
    fnIndex = f;
    scopes = [new Map()];
    const names = params.map((t, i) => {
      const pn = `p${i}`;
      scopes[0].set(pn, { type: t, mut: false });
      return `${pn}: ${t}`;
    });
    lines.push(`fn ${name}(${names.join(', ')})${ret === 'void' ? '' : ` -> ${ret}`} {`);
    currentRet = ret;
    indent = 1;
    // the final return is in the same scope as the body's lets, which may shadow parameters
    scopes.push(new Map());
    for (let i = r.int(1, 5); i > 0; i--) stmt(2);
    if (ret !== 'void') out(`return ${expr(ret, 3)};`);
    scopes.pop();
    lines.push('}');
    fns.push({ name, params, ret });
  }

  fnIndex = fns.length;
  currentRet = 'void';
  scopes = [new Map()];
  lines.push('fn main() {');
  indent = 1;
  const n = r.int(3, 10);
  for (let i = 0; i < n; i++) stmt(3);
  // print everything still in scope, so every value can be compared
  const show = visible().filter(v => v.type[0] !== '[').map(v => v.name);
  const arrs = visible().filter(v => v.type[0] === '[').map(v => `len(${v.name})`);
  if (show.length || arrs.length) out(`print(${[...show, ...arrs].join(', ')});`);
  lines.push('}');
  return lines.join('\n');
}

const sameTrap = (a, b) => (!a && !b)
  || Boolean(a && b && a.code === b.code && (a.at?.offset ?? -1) === (b.at?.offset ?? -1) && a.a === b.a && a.b === b.b);

const describe = r => (r.trap ? `${JSON.stringify(r.output.slice(-200))} then trap ${r.trap.code} (${r.trap.message}) at offset ${r.trap.at?.offset}` : JSON.stringify(r.output.slice(-200)));

/**
 * Run a program in the interpreter and compiled both ways.
 * @returns {{ok: boolean, why?: string, ref?: object}}
 */
export function differential(src, { limit = 1 << 16 } = {}) {
  const program = frontEnd(src);
  const ref = runInterp(program, { limit });
  for (const optimize of [false, true]) {
    const { bytes, sites } = generate(program, { optimize });
    if (!WebAssembly.validate(bytes)) return { ok: false, why: `invalid module (optimize: ${optimize})`, ref };
    const got = runWasm(bytes, sites, { limit });
    if (got.output !== ref.output || !sameTrap(got.trap, ref.trap)) {
      return { ok: false, why: `optimize: ${optimize}\n  interpreter: ${describe(ref)}\n  WebAssembly: ${describe(got)}`, ref, got };
    }
  }
  return { ok: true, ref };
}

/**
 * Cut a failing program down: repeatedly delete a line, or a whole { ... } block, while the
 * result still type-checks and still fails.
 */
export function reduce(src, fails) {
  let lines = src.split('\n');
  const valid = ls => {
    try {
      frontEnd(ls.join('\n'));
      return true;
    } catch (e) {
      if (e instanceof KilnError) return false;
      throw e;
    }
  };
  const blockEnd = (ls, i) => {
    if (!ls[i].trimEnd().endsWith('{')) return -1;
    let depth = 0;
    for (let j = i; j < ls.length; j++) {
      for (const ch of ls[j]) {
        if (ch === '{') depth++;
        if (ch === '}') depth--;
      }
      if (depth === 0) return j;
    }
    return -1;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < lines.length; i++) {
      const end = blockEnd(lines, i);
      const spans = end > i ? [[i, end], [i, i]] : [[i, i]];
      for (const [a, b] of spans) {
        const cand = [...lines.slice(0, a), ...lines.slice(b + 1)];
        if (valid(cand) && fails(cand.join('\n'))) {
          lines = cand;
          changed = true;
          i--;
          break;
        }
      }
    }
  }
  return lines.join('\n');
}

/** What a set of programs exercised: statement kinds, operators by type, builtins, traps. */
export function features(program, ref, seen = new Set()) {
  const walk = n => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    switch (n.kind) {
      case 'Binary': seen.add(`${n.opType} ${n.op}`); break;
      case 'Unary': seen.add(`${n.type} unary ${n.op}`); break;
      case 'Cast': seen.add(`${n.from} as ${n.type}`); break;
      case 'Call': seen.add(n.builtin ? `${n.builtin}(${n.builtin === 'abs' || n.builtin === 'min' || n.builtin === 'max' ? n.type : ''})` : 'call'); break;
      case 'Assign': seen.add(`${n.target.kind === 'Var' ? 'variable' : 'element'} ${n.op}`); break;
      case undefined: break;
      default: if (n.kind !== 'Type' && n.kind !== 'Program' && n.kind !== 'Fn') seen.add(n.kind);
    }
    for (const [k, v] of Object.entries(n)) if (k !== 'at' && k !== 'opAt' && k !== 'nameAt' && k !== 'close') walk(v);
  };
  walk(program.fns);
  if (ref?.trap) seen.add(`trap ${ref.trap.code}`);
  return seen;
}
