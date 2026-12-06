// The type checker. It resolves every name, gives every expression a type, and gives every
// variable a numbered slot in its function (a WebAssembly local, or a cell in the interpreter's
// frame). The checked tree is shared by the code generator and the reference interpreter.
//
// Types are strings: 'int' (32-bit, wrapping), 'float' (64-bit IEEE), 'bool', 'void', and arrays
// written '[int]', '[[float]]' and so on.

import { KilnError } from './lexer.js';

export const isArray = t => t[0] === '[';
export const elemOf = t => t.slice(1, -1);
const typeOf = node => (node.name === 'array' ? `[${typeOf(node.elem)}]` : node.name);

/** Built-in functions: name -> the signatures it accepts, tried in order. */
const BUILTINS = {
  putc: [[['int'], 'void']],
  len: [[['[*]'], 'int']],
  sqrt: [[['float'], 'float']],
  abs: [[['int'], 'int'], [['float'], 'float']],
  min: [[['int', 'int'], 'int'], [['float', 'float'], 'float']],
  max: [[['int', 'int'], 'int'], [['float', 'float'], 'float']],
};
export const BUILTIN_NAMES = new Set(['print', ...Object.keys(BUILTINS)]);

const VERB = { '+': 'add', '-': 'subtract', '*': 'multiply', '/': 'divide', '%': 'take the remainder of' };

/** Edit distance where swapping two neighbouring letters counts as one edit (optimal string alignment). */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function suggest(name, candidates) {
  let best = null;
  let bestD = Math.max(1, Math.floor(name.length / 3));
  for (const c of candidates) {
    const d = distance(name, c);
    if (d <= bestD && d < name.length) {
      best = c;
      bestD = d;
    }
  }
  return best ? `. Did you mean ${best}?` : '';
}

export function check(program) {
  const fail = (msg, at) => {
    throw new KilnError(msg, at, 'type');
  };
  const fns = new Map();
  for (const f of program.fns) {
    if (BUILTIN_NAMES.has(f.name)) fail(`${f.name} is a built-in function, so it can't be redeclared`, f.nameAt);
    if (fns.has(f.name)) fail(`There is already a function called ${f.name}, on line ${fns.get(f.name).nameAt.line}`, f.nameAt);
    f.index = fns.size;
    f.paramTypes = f.params.map(p => typeOf(p.type));
    f.retType = f.ret ? typeOf(f.ret) : 'void';
    fns.set(f.name, f);
  }
  const main = fns.get('main');
  if (!main) fail('A program needs a main function, where it starts: fn main() { ... }', { line: 1, col: 1, offset: 0, len: 0 });
  if (main.params.length || main.retType !== 'void') fail('main takes no parameters and returns nothing: fn main() { ... }', main.nameAt);

  const strings = new Map(); // every string literal, for the data segment
  for (const f of program.fns) checkFn(f);
  program.strings = [...strings.keys()];
  program.main = main.index;
  return program;

  function checkFn(f) {
    const slots = [];
    const names = [];
    const scopes = [new Map()];
    const loops = []; // for each enclosing loop: whether it has a break
    const declare = (name, type, mut, at) => {
      const slot = slots.length;
      slots.push(type);
      names.push(name);
      scopes[scopes.length - 1].set(name, { type, mut, slot, at });
      return slot;
    };
    const lookup = name => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const v = scopes[i].get(name);
        if (v) return v;
      }
      return null;
    };
    const visible = () => scopes.flatMap(s => [...s.keys()]);

    f.params.forEach((p, i) => {
      if (f.params.findIndex(q => q.name === p.name) !== i) fail(`There are two parameters called ${p.name}`, p.at);
      p.slot = declare(p.name, f.paramTypes[i], false, p.at);
    });
    if (!block(f.body) && f.retType !== 'void') {
      fail(`${f.name} should return a ${f.retType}, but it can reach its end without a return`, f.body.close);
    }
    f.slotTypes = slots;
    f.slotNames = names;

    // ---------- statements: each returns whether it always returns from the function ----------

    function block(b, scope = new Map()) {
      scopes.push(scope);
      let returns = false;
      for (const s of b.stmts) if (stmt(s)) returns = true;
      scopes.pop();
      return returns;
    }

    function stmt(s) {
      switch (s.kind) {
        case 'Block':
          return block(s);
        case 'Let': {
          const t = value(s.init);
          if (s.type) {
            const want = typeOf(s.type);
            if (t !== want) fail(`${s.name} is declared as ${want}, but its value is ${article(t)}`, s.init.at);
          }
          s.slot = declare(s.name, t, s.mut, s.nameAt);
          s.valueType = t;
          return false;
        }
        case 'Assign': {
          let t;
          if (s.target.kind === 'Var') {
            const v = lookup(s.target.name);
            if (!v) fail(`There is no variable called ${s.target.name}${suggest(s.target.name, visible())}`, s.target.at);
            if (!v.mut) fail(`${s.target.name} can't be changed: declare it with let mut ${s.target.name}`, s.target.at);
            s.target.slot = v.slot;
            s.target.type = v.type;
            t = v.type;
          } else {
            t = expr(s.target);
          }
          if (s.op === '=') {
            const vt = value(s.value);
            if (vt !== t) fail(`Can't assign ${article(vt)} to ${describeTarget(s.target)}, which holds ${article(t)}`, s.value.at);
          } else {
            const op = s.op.slice(0, -1);
            const rt = binaryType(op, t, value(s.value), s.opAt);
            if (rt !== t) fail(`${s.op} would turn ${describeTarget(s.target)} from ${article(t)} into ${article(rt)}`, s.opAt);
            s.opType = t;
          }
          s.valueType = t;
          return false;
        }
        case 'If': {
          condition(s.cond, 'if');
          const a = block(s.then);
          const b = s.else ? (s.else.kind === 'If' ? stmt(s.else) : block(s.else)) : false;
          return a && b;
        }
        case 'While': {
          condition(s.cond, 'while');
          loops.push({ broke: false });
          block(s.body);
          const l = loops.pop();
          // `while true` without a break never finishes, so nothing after it is reachable
          return s.cond.kind === 'Bool' && s.cond.value && !l.broke;
        }
        case 'For': {
          const from = value(s.from);
          const to = value(s.to);
          if (from !== 'int') fail(`A range starts at an int, not ${article(from)}`, s.from.at);
          if (to !== 'int') fail(`A range ends at an int, not ${article(to)}`, s.to.at);
          const scope = new Map();
          scopes.push(scope);
          s.slot = declare(s.name, 'int', false, s.nameAt);
          s.endSlot = slots.length;
          slots.push('int'); // the end of the range, evaluated once
          names.push(`${s.name}_end`);
          scopes.pop();
          loops.push({ broke: false });
          block(s.body, scope);
          loops.pop();
          return false;
        }
        case 'Break':
        case 'Continue':
          if (!loops.length) fail(`${s.kind.toLowerCase()} only works inside a loop`, s.at);
          if (s.kind === 'Break') loops[loops.length - 1].broke = true;
          return false;
        case 'Return':
          if (f.retType === 'void') {
            if (s.value) fail(`${f.name} doesn't return a value, so return takes none here`, s.value.at);
          } else {
            if (!s.value) fail(`${f.name} returns ${article(f.retType)}: write return and a value`, s.at);
            const t = value(s.value);
            if (t !== f.retType) fail(`${f.name} returns ${article(f.retType)}, not ${article(t)}`, s.value.at);
          }
          return true;
        case 'ExprStmt':
          if (s.expr.kind !== 'Call') fail(s.expr.kind === 'Binary' && s.expr.op === '==' ? 'This compares but does nothing with the result. Did you mean = ?' : 'This value is computed and then thrown away', s.expr.at);
          expr(s.expr);
          return false;
        default:
          throw new Error(`unknown statement ${s.kind}`);
      }
    }

    function condition(e, what) {
      const t = value(e);
      if (t !== 'bool') fail(`The condition of ${what} must be a bool, not ${article(t)}${t === 'int' ? ': compare it, as in x != 0' : ''}`, e.at);
    }

    // ---------- expressions ----------

    /** An expression that must produce a value. */
    function value(e) {
      const t = expr(e);
      if (t === 'void') fail(`${e.name} returns nothing, so there is no value to use here`, e.at);
      return t;
    }

    function expr(e) {
      e.type = exprType(e);
      return e.type;
    }

    function exprType(e) {
      switch (e.kind) {
        case 'Int':
          if (e.big) fail('2147483648 is too big for an int: the largest is 2147483647', e.at);
          return 'int';
        case 'Float':
          return 'float';
        case 'Bool':
          return 'bool';
        case 'Str':
          return fail('Strings can only be printed, as in print("hello")', e.at);
        case 'Var': {
          const v = lookup(e.name);
          if (!v) {
            if (fns.has(e.name) || BUILTIN_NAMES.has(e.name)) fail(`${e.name} is a function: call it with ${e.name}(...)`, e.at);
            fail(`There is no variable called ${e.name}${suggest(e.name, visible())}`, e.at);
          }
          e.slot = v.slot;
          return v.type;
        }
        case 'Unary': {
          const t = value(e.expr);
          if (e.op === '-' && (t === 'int' || t === 'float')) return t;
          if (e.op === '!' && t === 'bool') return 'bool';
          if (e.op === '~' && t === 'int') return 'int';
          const want = { '-': 'an int or a float', '!': 'a bool', '~': 'an int' }[e.op];
          return fail(`${e.op} needs ${want}, not ${article(t)}`, e.at);
        }
        case 'Binary': {
          const l = value(e.left);
          const r = value(e.right);
          e.opType = l;
          return binaryType(e.op, l, r, e.opAt);
        }
        case 'Cast': {
          const from = value(e.expr);
          const to = typeOf(e.to);
          const ok = (from === 'int' || from === 'float') ? (to === 'int' || to === 'float') : from === 'bool' && to === 'int';
          if (!ok) fail(`Can't convert ${article(from)} to ${article(to)}${from === 'int' && to === 'bool' ? ': compare it instead, as in x != 0' : ''}`, e.at);
          e.from = from;
          return to;
        }
        case 'Call':
          return call(e);
        case 'Index': {
          const a = value(e.array);
          if (!isArray(a)) fail(`Only arrays can be indexed, and this is ${article(a)}`, e.array.at);
          const i = value(e.index);
          if (i !== 'int') fail(`An array index must be an int, not ${article(i)}`, e.index.at);
          return elemOf(a);
        }
        case 'ArrayLit': {
          const t = value(e.elems[0]);
          for (const x of e.elems.slice(1)) {
            const u = value(x);
            if (u !== t) fail(`Every element of an array has the same type: this is ${article(u)}, but the first is ${article(t)}`, x.at);
          }
          return `[${t}]`;
        }
        case 'ArrayRep': {
          const t = value(e.value);
          const n = value(e.count);
          if (n !== 'int') fail(`An array's length must be an int, not ${article(n)}`, e.count.at);
          return `[${t}]`;
        }
        default:
          throw new Error(`unknown expression ${e.kind}`);
      }
    }

    function call(e) {
      if (e.name === 'print') {
        e.builtin = 'print';
        for (const a of e.args) {
          if (a.kind === 'Str') {
            a.type = 'str';
            if (!strings.has(a.value)) strings.set(a.value, strings.size);
            a.string = strings.get(a.value);
            continue;
          }
          const t = value(a);
          if (isArray(t)) fail("print can't print a whole array; print its elements", a.at);
        }
        return 'void';
      }
      const sigs = BUILTINS[e.name];
      if (sigs) {
        const types = e.args.map(value);
        for (const [params, ret] of sigs) {
          if (params.length === types.length && params.every((p, i) => p === types[i] || (p === '[*]' && isArray(types[i])))) {
            e.builtin = e.name;
            e.argTypes = types;
            return ret;
          }
        }
        const want = sigs.map(([p]) => `${e.name}(${p.map(x => (x === '[*]' ? 'array' : x)).join(', ')})`).join(' or ');
        return fail(`${e.name} takes ${want}, not ${e.name}(${types.join(', ')})`, e.at);
      }
      const f2 = fns.get(e.name);
      if (!f2) {
        const v = lookup(e.name);
        fail(v ? `${e.name} is a variable, not a function` : `There is no function called ${e.name}${suggest(e.name, [...fns.keys(), ...BUILTIN_NAMES])}`, e.nameAt);
      }
      if (e.args.length !== f2.params.length) {
        fail(`${e.name} takes ${f2.params.length} ${f2.params.length === 1 ? 'argument' : 'arguments'}, but this call passes ${e.args.length}`, e.at);
      }
      e.args.forEach((a, i) => {
        const t = value(a);
        if (t !== f2.paramTypes[i]) fail(`Argument ${f2.params[i].name} of ${e.name} is ${article(f2.paramTypes[i])}, not ${article(t)}`, a.at);
      });
      e.fn = f2.index;
      return f2.retType;
    }

    function binaryType(op, l, r, at) {
      const num = l === r && (l === 'int' || l === 'float');
      switch (op) {
        case '+': case '-': case '*': case '/':
          if (num) return l;
          break;
        case '%':
          if (l === 'int' && r === 'int') return 'int';
          if (num) fail('% works on ints only', at);
          break;
        case '&': case '|': case '^':
          if (l === r && (l === 'int' || l === 'bool')) return l;
          break;
        case '<<': case '>>':
          if (l === 'int' && r === 'int') return 'int';
          break;
        case '<': case '<=': case '>': case '>=':
          if (num) return 'bool';
          break;
        case '==': case '!=':
          if (l === r && !isArray(l)) return 'bool';
          if (l === r) fail('Arrays can\'t be compared with == or !=; compare their elements', at);
          break;
        case '&&': case '||':
          if (l === 'bool' && r === 'bool') return 'bool';
          break;
        default:
          throw new Error(`unknown operator ${op}`);
      }
      if (VERB[op] && (l === 'int' || l === 'float') && (r === 'int' || r === 'float')) {
        fail(`Can't ${VERB[op]} ${article(l)} and ${article(r)}: convert one with as ${l === 'int' ? 'float' : 'int'}`, at);
      }
      return fail(`${op} doesn't work on ${article(l)} and ${article(r)}`, at);
    }
  }
}

function article(t) {
  if (t === 'void') return 'nothing';
  if (isArray(t)) return `an array ${t}`;
  return `${t === 'int' ? 'an' : 'a'} ${t}`;
}

function describeTarget(t) {
  return t.kind === 'Var' ? t.name : 'this element';
}
