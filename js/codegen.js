// The code generator: the checked syntax tree to a WebAssembly module. WebAssembly is a stack
// machine with structured control flow, so expressions become postfix instruction sequences and
// Kiln's if, while and for become WebAssembly's if, block and loop.
//
// Every instruction remembers the source statement it came from, which is how the playground
// links each line of source to its WebAssembly. Every check that can fail at run time (division,
// array bounds, allocation) is explicit, and reports the source position of the operation.
//
// With `optimize`, the generator also folds constant expressions, drops the zero check when
// dividing by a non-zero constant, skips zero-filling fresh arrays (the heap only grows, so new
// memory is already zero), and stops emitting code after a return, break or continue.

import { assemble } from './wasm.js';
import { elemOf } from './check.js';
import {
  TRAP, INT_MIN, MAX_BYTES, MAX_PAGES, HEADER, DATA_START, shiftOf, layoutData, evalBinary, cast, unary,
} from './runtime.js';

const valType = t => (t === 'float' ? 'f64' : 'i32');

export const IMPORTS = [
  { module: 'env', name: 'putc', params: ['i32', 'i32'], results: [] }, // character, site
  { module: 'env', name: 'print_i32', params: ['i32'], results: [] },
  { module: 'env', name: 'print_f64', params: ['f64'], results: [] },
  { module: 'env', name: 'print_bool', params: ['i32'], results: [] },
  { module: 'env', name: 'print_str', params: ['i32', 'i32'], results: [] }, // address, length
  { module: 'env', name: 'trap', params: ['i32', 'i32', 'i32', 'i32'], results: [] }, // code, site, a, b
];
const PUTC = 0;
const PRINT_I32 = 1;
const PRINT_F64 = 2;
const PRINT_BOOL = 3;
const PRINT_STR = 4;
const TRAP_FN = 5;
const NEW_ARRAY = 6;
const FIRST_USER = 7;

const TRAP_NOTE = {
  [TRAP.divZero]: 'trap: division by zero',
  [TRAP.overflow]: 'trap: integer overflow',
  [TRAP.bounds]: 'trap: index out of bounds',
  [TRAP.negLen]: 'trap: negative length',
  [TRAP.oom]: 'trap: out of memory',
};

const OPS = {
  int: {
    '+': 'i32.add', '-': 'i32.sub', '*': 'i32.mul', '&': 'i32.and', '|': 'i32.or', '^': 'i32.xor',
    '<<': 'i32.shl', '>>': 'i32.shr_s', '<': 'i32.lt_s', '<=': 'i32.le_s', '>': 'i32.gt_s', '>=': 'i32.ge_s',
    '==': 'i32.eq', '!=': 'i32.ne',
  },
  bool: { '&': 'i32.and', '|': 'i32.or', '^': 'i32.xor', '==': 'i32.eq', '!=': 'i32.ne' },
  float: {
    '+': 'f64.add', '-': 'f64.sub', '*': 'f64.mul', '/': 'f64.div', '<': 'f64.lt', '<=': 'f64.le',
    '>': 'f64.gt', '>=': 'f64.ge', '==': 'f64.eq', '!=': 'f64.ne',
  },
};

/** The value of a constant expression, or undefined. Folding uses the interpreter's arithmetic. */
export function constOf(e) {
  if (e.cv === undefined) e.cv = computeConst(e) ?? null;
  return e.cv ?? undefined;
}

function computeConst(e) {
  switch (e.kind) {
    case 'Int':
    case 'Float':
    case 'Bool':
      return e.value;
    case 'Unary': {
      const v = constOf(e.expr);
      return v === undefined ? undefined : unary(e.op, e.type, v);
    }
    case 'Binary': {
      const l = constOf(e.left);
      if (e.op === '&&' || e.op === '||') {
        if (l === undefined) return undefined;
        if (l === (e.op === '||')) return l; // true || x and false && x never look at x
        return constOf(e.right);
      }
      const r = constOf(e.right);
      if (l === undefined || r === undefined) return undefined;
      return evalBinary(e.op, e.opType, l, r); // undefined when it would trap: that stays a run-time error
    }
    case 'Cast': {
      const v = constOf(e.expr);
      return v === undefined ? undefined : cast(e.from, e.type, v);
    }
    default:
      return undefined;
  }
}

// +0 only: -0.0 is not all zero bits, and in JavaScript -0 === 0 (a bug the fuzzer found)
const isZero = v => Object.is(v, 0) || v === false;

/** Whether a statement always jumps away, so nothing after it in its block can run. */
function jumps(s) {
  switch (s.kind) {
    case 'Return': case 'Break': case 'Continue': return true;
    case 'Block': return s.stmts.some(jumps);
    case 'If': return Boolean(s.else) && jumps(s.then) && jumps(s.else);
    default: return false;
  }
}

/** Whether a loop body has a continue for this loop (not one inside a nested loop). */
function hasContinue(s) {
  switch (s.kind) {
    case 'Continue': return true;
    case 'Block': return s.stmts.some(hasContinue);
    case 'If': return hasContinue(s.then) || Boolean(s.else && hasContinue(s.else));
    default: return false;
  }
}

/** Whether a statement assigns to the variable in `slot` (a later `let` of the same name is a new slot). */
function assigns(s, slot) {
  switch (s.kind) {
    case 'Assign': return s.target.kind === 'Var' && s.target.slot === slot;
    case 'Block': return s.stmts.some(x => assigns(x, slot));
    case 'If': return assigns(s.then, slot) || Boolean(s.else && assigns(s.else, slot));
    case 'While': case 'For': return assigns(s.body, slot);
    default: return false;
  }
}

/**
 * @returns {{module, bytes: Uint8Array, sections, sites: object[], data}}
 *   sites[i] is the source span of trap site i, which the compiled code passes to env.trap and env.putc
 */
export function generate(program, { optimize = true } = {}) {
  const data = layoutData(program.strings);
  const sites = [];
  const siteOf = at => {
    sites.push(at);
    return sites.length - 1;
  };
  // what the optimizer did, for the playground
  const stats = { folded: 0, boundsChecksDropped: 0, divChecksDropped: 0, deadStatements: 0 };
  const isLiteral = e => e.kind === 'Int' || e.kind === 'Float' || e.kind === 'Bool';
  const funcs = [newArrayFunction()];
  for (const f of program.fns) funcs.push(genFunction(f));
  const module = {
    imports: IMPORTS,
    funcs,
    memory: { min: data.pages, max: MAX_PAGES },
    globals: [{ name: 'heap', type: 'i32', init: data.heapStart }],
    exports: [{ name: 'main', kind: 'func', index: FIRST_USER + program.main }, { name: 'memory', kind: 'memory', index: 0 }],
    data: data.bytes.length ? [{ offset: DATA_START, bytes: data.bytes, strings: program.strings, offsets: data.offsets }] : [],
  };
  const { bytes, sections } = assemble(module);
  return { module, bytes, sections, sites, data, stats };

  function genFunction(f) {
    const used = new Set();
    const unique = n => {
      let m = n;
      for (let k = 2; used.has(m); k++) m = `${n}_${k}`;
      used.add(m);
      return m;
    };
    const vars = f.slotTypes.map((t, i) => ({ name: unique(f.slotNames[i]), type: valType(t) }));
    const body = [];
    let here = f.at;
    const emit = (...ins) => {
      ins.at = here;
      body.push(ins);
      return ins;
    };
    const labels = [];
    const loops = [];
    let nLoop = 0;
    // (index, array) variable pairs known to be in bounds: inside `for i in k..len(a)` with k >= 0,
    // as long as the body never assigns to a (arrays never change length, and i can't be assigned)
    const inBounds = [];

    // scratch locals, reused once released
    const free = { i32: [], f64: [] };
    const temp = type => {
      if (free[type].length) return free[type].pop();
      vars.push({ name: unique('tmp'), type });
      return vars.length - 1;
    };
    const release = (type, l) => free[type].push(l);

    const open = (op, label = null, type = null) => {
      emit(op, type).label = label;
      labels.push(label);
    };
    const close = () => {
      labels.pop();
      emit('end');
    };
    const jump = (op, label) => {
      emit(op, labels.length - 1 - labels.lastIndexOf(label)).target = label;
    };
    const trap = (code, at, pushA = null, pushB = null) => {
      emit('i32.const', code).note = TRAP_NOTE[code];
      emit('i32.const', siteOf(at)).note = `site: line ${at.line}, column ${at.col}`;
      if (pushA) pushA();
      else emit('i32.const', 0);
      if (pushB) pushB();
      else emit('i32.const', 0);
      emit('call', TRAP_FN);
      emit('unreachable');
    };
    const pushConst = (t, v) => {
      if (t === 'float') emit('f64.const', v);
      else emit('i32.const', t === 'bool' ? (v ? 1 : 0) : v);
    };

    // Evaluate e now (into a scratch local if needed) and return a way to push its value again.
    // Re-reading a variable is safe: nothing inside an expression can assign to a local.
    const hold = e => {
      if (optimize) {
        const c = constOf(e);
        if (c !== undefined) {
          if (!isLiteral(e)) stats.folded++;
          return { get: () => pushConst(e.type, c), done() {}, constant: c };
        }
      }
      if (e.kind === 'Var') return { get: () => emit('local.get', e.slot), done() {}, slot: e.slot };
      const t = temp(valType(e.type));
      expr(e);
      emit('local.set', t);
      return { get: () => emit('local.get', t), done: () => release(valType(e.type), t) };
    };

    // ---------- statements ----------

    const stmt = s => {
      const outer = here;
      here = s.at;
      switch (s.kind) {
        case 'Block':
          for (let i = 0; i < s.stmts.length; i++) {
            stmt(s.stmts[i]);
            if (optimize && jumps(s.stmts[i])) {
              stats.deadStatements += s.stmts.length - 1 - i;
              break;
            }
          }
          break;
        case 'Let':
          expr(s.init);
          emit('local.set', s.slot);
          break;
        case 'Assign':
          assign(s);
          break;
        case 'If': {
          here = s.cond.at;
          const c = optimize ? constOf(s.cond) : undefined;
          if (c === true) stmt(s.then);
          else if (c === false) {
            if (s.else) stmt(s.else);
          } else {
            expr(s.cond);
            open('if');
            stmt(s.then);
            if (s.else) {
              emit('else');
              stmt(s.else);
            }
            close();
          }
          break;
        }
        case 'While': {
          here = s.cond.at;
          const c = optimize ? constOf(s.cond) : undefined;
          if (c === false) break;
          const id = ++nLoop;
          open('block', `exit${id}`);
          open('loop', `loop${id}`);
          if (c !== true) {
            expr(s.cond);
            emit('i32.eqz');
            jump('br_if', `exit${id}`);
          }
          loops.push({ brk: `exit${id}`, cont: `loop${id}` });
          stmt(s.body);
          loops.pop();
          jump('br', `loop${id}`);
          close();
          close();
          break;
        }
        case 'For': {
          here = { ...s.at, len: s.body.at.offset - s.at.offset };
          const id = ++nLoop;
          expr(s.from);
          emit('local.set', s.slot);
          const end = optimize ? constOf(s.to) : undefined;
          if (end === undefined) {
            expr(s.to);
            emit('local.set', s.endSlot);
          }
          open('block', `exit${id}`);
          open('loop', `loop${id}`);
          emit('local.get', s.slot);
          if (end === undefined) emit('local.get', s.endSlot);
          else emit('i32.const', end);
          emit('i32.ge_s');
          jump('br_if', `exit${id}`);
          const inner = !optimize || hasContinue(s.body);
          if (inner) open('block', `next${id}`);
          loops.push({ brk: `exit${id}`, cont: `next${id}` });
          const arr = s.to.kind === 'Call' && s.to.builtin === 'len' && s.to.args[0].kind === 'Var' ? s.to.args[0].slot : -1;
          const from = optimize ? constOf(s.from) : undefined;
          const safe = arr >= 0 && from !== undefined && from >= 0 && !assigns(s.body, arr);
          if (safe) inBounds.push({ i: s.slot, a: arr });
          stmt(s.body);
          if (safe) inBounds.pop();
          loops.pop();
          if (inner) close();
          emit('local.get', s.slot);
          emit('i32.const', 1);
          emit('i32.add');
          emit('local.set', s.slot);
          jump('br', `loop${id}`);
          close();
          close();
          break;
        }
        case 'Break':
          jump('br', loops[loops.length - 1].brk);
          break;
        case 'Continue':
          jump('br', loops[loops.length - 1].cont);
          break;
        case 'Return':
          if (s.value) expr(s.value);
          emit('return');
          break;
        case 'ExprStmt':
          expr(s.expr);
          if (s.expr.type !== 'void') emit('drop');
          break;
        default:
          throw new Error(`unknown statement ${s.kind}`);
      }
      here = outer;
    };

    const assign = s => {
      const t = s.target;
      const op = s.op === '=' ? null : s.op.slice(0, -1);
      if (t.kind === 'Var') {
        if (op) binaryOp(op, s.opType, () => emit('local.get', t.slot), s.value, s.opAt, t);
        else expr(s.value);
        emit('local.set', t.slot);
        return;
      }
      const elem = t.type;
      const shift = shiftOf(elem);
      const load = elem === 'float' ? 'f64.load' : 'i32.load';
      const store = elem === 'float' ? 'f64.store' : 'i32.store';
      const A = hold(t.array);
      const I = hold(t.index);
      boundsCheck(A, I, t.at);
      const offset = address(A, I, shift);
      if (op) {
        const addr = temp('i32');
        emit('local.tee', addr);
        binaryOp(op, s.opType, () => {
          emit('local.get', addr);
          emit(load, shift, offset);
        }, s.value, s.opAt);
        emit(store, shift, offset);
        release('i32', addr);
      } else {
        expr(s.value);
        emit(store, shift, offset);
      }
      A.done();
      I.done();
    };

    // ---------- expressions ----------

    const expr = e => {
      if (optimize) {
        const c = constOf(e);
        if (c !== undefined) {
          if (!isLiteral(e)) stats.folded++;
          return pushConst(e.type, c);
        }
      }
      switch (e.kind) {
        case 'Int':
        case 'Float':
        case 'Bool':
          return pushConst(e.type, e.value);
        case 'Var':
          return emit('local.get', e.slot);
        case 'Unary':
          if (e.op === '-' && e.type === 'int') {
            emit('i32.const', 0);
            expr(e.expr);
            return emit('i32.sub');
          }
          expr(e.expr);
          if (e.op === '-') return emit('f64.neg');
          if (e.op === '!') return emit('i32.eqz');
          emit('i32.const', -1);
          return emit('i32.xor');
        case 'Binary':
          if (e.op === '&&' || e.op === '||') {
            expr(e.left);
            open('if', null, 'i32');
            if (e.op === '&&') expr(e.right);
            else emit('i32.const', 1);
            emit('else');
            if (e.op === '&&') emit('i32.const', 0);
            else expr(e.right);
            return close();
          }
          return binaryOp(e.op, e.opType, () => expr(e.left), e.right, e.opAt, e.left);
        case 'Cast':
          expr(e.expr);
          if (e.from === 'int' && e.type === 'float') emit('f64.convert_i32_s');
          if (e.from === 'float' && e.type === 'int') emit('i32.trunc_sat_f64_s');
          return undefined;
        case 'Call':
          return call(e);
        case 'Index': {
          const shift = shiftOf(e.type);
          const A = hold(e.array);
          const I = hold(e.index);
          boundsCheck(A, I, e.at);
          const offset = address(A, I, shift);
          emit(e.type === 'float' ? 'f64.load' : 'i32.load', shift, offset);
          A.done();
          I.done();
          return undefined;
        }
        case 'ArrayLit': {
          const elem = elemOf(e.type);
          const shift = shiftOf(elem);
          const p = temp('i32');
          emit('i32.const', e.elems.length);
          newArray(shift, e.at);
          emit('local.set', p);
          e.elems.forEach((x, k) => {
            if (optimize && isZero(constOf(x))) return; // fresh memory is already zero
            emit('local.get', p);
            expr(x);
            emit(elem === 'float' ? 'f64.store' : 'i32.store', shift, HEADER + (k << shift));
          });
          emit('local.get', p);
          return release('i32', p);
        }
        case 'ArrayRep': {
          const elem = elemOf(e.type);
          const shift = shiftOf(elem);
          const n = temp('i32');
          const p = temp('i32');
          expr(e.count);
          emit('local.tee', n);
          newArray(shift, e.at);
          emit('local.set', p);
          if (!(optimize && isZero(constOf(e.value)))) {
            // the value is evaluated once per element, so [[0; 3]; 3] makes three separate rows
            const k = temp('i32');
            const id = ++nLoop;
            emit('i32.const', 0);
            emit('local.set', k);
            open('block', `exit${id}`);
            open('loop', `fill${id}`);
            emit('local.get', k);
            emit('local.get', n);
            emit('i32.ge_s');
            jump('br_if', `exit${id}`);
            emit('local.get', p);
            emit('local.get', k);
            emit('i32.const', shift);
            emit('i32.shl');
            emit('i32.add');
            expr(e.value);
            emit(elem === 'float' ? 'f64.store' : 'i32.store', shift, HEADER);
            emit('local.get', k);
            emit('i32.const', 1);
            emit('i32.add');
            emit('local.set', k);
            jump('br', `fill${id}`);
            close();
            close();
            release('i32', k);
          }
          emit('local.get', p);
          release('i32', n);
          return release('i32', p);
        }
        default:
          throw new Error(`unknown expression ${e.kind}`);
      }
    };

    const newArray = (shift, at) => {
      emit('i32.const', shift);
      emit('i32.const', siteOf(at)).note = `site: line ${at.line}, column ${at.col}`;
      emit('call', NEW_ARRAY);
    };

    // traps unless 0 <= index < length; one unsigned comparison covers negative indexes too
    const boundsCheck = (A, I, at) => {
      if (A.slot !== undefined && inBounds.some(p => p.i === I.slot && p.a === A.slot)) {
        stats.boundsChecksDropped++;
        return;
      }
      I.get();
      A.get();
      emit('i32.load', 2, 0);
      emit('i32.ge_u');
      open('if');
      trap(TRAP.bounds, at, () => I.get(), () => {
        A.get();
        emit('i32.load', 2, 0);
      });
      close();
    };

    // push the element's address, less the offset that the load or store adds; return that offset
    const address = (A, I, shift) => {
      A.get();
      // a constant index goes into the instruction's offset (if it is out of bounds, the check traps first)
      const k = I.constant;
      if (k !== undefined && k >= 0 && k < 1 << 24) return HEADER + k * (1 << shift);
      I.get();
      emit('i32.const', shift);
      emit('i32.shl');
      emit('i32.add');
      return HEADER;
    };

    const binaryOp = (op, t, pushLeft, right, at, leftNode = null) => {
      if (t === 'int' && (op === '/' || op === '%')) return intDivision(op, pushLeft, right, at, leftNode);
      pushLeft();
      expr(right);
      return emit(OPS[t][op]);
    };

    // the checks need both operands twice: a variable or constant can simply be read again,
    // anything else is evaluated once into a scratch local
    const intDivision = (op, pushLeft, right, at, leftNode) => {
      const instr = op === '/' ? 'i32.div_s' : 'i32.rem_s';
      const r = optimize ? constOf(right) : undefined;
      if (r !== undefined && r !== 0 && !(op === '/' && r === -1)) {
        stats.divChecksDropped++;
        pushLeft();
        emit('i32.const', r);
        return emit(instr);
      }
      let L;
      if (leftNode) L = hold(leftNode);
      else {
        const l = temp('i32');
        pushLeft();
        emit('local.set', l);
        L = { get: () => emit('local.get', l), done: () => release('i32', l) };
      }
      const R = hold(right);
      R.get();
      emit('i32.eqz');
      open('if');
      trap(TRAP.divZero, at);
      close();
      if (op === '/') {
        L.get();
        emit('i32.const', INT_MIN);
        emit('i32.eq');
        R.get();
        emit('i32.const', -1);
        emit('i32.eq');
        emit('i32.and');
        open('if');
        trap(TRAP.overflow, at);
        close();
      }
      L.get();
      R.get();
      emit(instr);
      R.done();
      return L.done();
    };

    const call = e => {
      switch (e.builtin) {
        case 'print': {
          const site = siteOf(e.at);
          e.args.forEach((a, k) => {
            if (k) {
              emit('i32.const', 32).note = "' '";
              emit('i32.const', site);
              emit('call', PUTC);
            }
            if (a.type === 'str') {
              emit('i32.const', data.offsets[a.string]).note = JSON.stringify(a.value);
              emit('i32.const', a.value.length);
              emit('call', PRINT_STR);
              return;
            }
            expr(a);
            emit('call', a.type === 'int' ? PRINT_I32 : a.type === 'float' ? PRINT_F64 : PRINT_BOOL);
          });
          emit('i32.const', 10).note = "'\\n'";
          emit('i32.const', site);
          return emit('call', PUTC);
        }
        case 'putc':
          expr(e.args[0]);
          emit('i32.const', siteOf(e.at));
          return emit('call', PUTC);
        case 'len':
          expr(e.args[0]);
          return emit('i32.load', 2, 0);
        case 'sqrt':
          expr(e.args[0]);
          return emit('f64.sqrt');
        case 'abs': {
          if (e.type === 'float') {
            expr(e.args[0]);
            return emit('f64.abs');
          }
          const X = hold(e.args[0]);
          emit('i32.const', 0);
          X.get();
          emit('i32.sub');
          X.get();
          X.get();
          emit('i32.const', 0);
          emit('i32.lt_s');
          emit('select');
          return X.done();
        }
        case 'min':
        case 'max': {
          if (e.type === 'float') {
            expr(e.args[0]);
            expr(e.args[1]);
            return emit(`f64.${e.builtin}`);
          }
          const A = hold(e.args[0]);
          const B = hold(e.args[1]);
          A.get();
          B.get();
          A.get();
          B.get();
          emit(e.builtin === 'min' ? 'i32.lt_s' : 'i32.gt_s');
          emit('select');
          A.done();
          return B.done();
        }
        default:
          for (const a of e.args) expr(a);
          return emit('call', FIRST_USER + e.fn);
      }
    };

    stmt(f.body);
    here = f.body.close;
    // a function that returns a value can still "fall off" its end as far as WebAssembly's
    // validator knows (after an if whose branches both return); mark that point unreachable
    if (f.retType !== 'void' && body[body.length - 1]?.[0] !== 'return') emit('unreachable');
    const nParams = f.params.length;
    return {
      name: f.name,
      params: vars.slice(0, nParams),
      results: f.retType === 'void' ? [] : [valType(f.retType)],
      locals: vars.slice(nParams),
      body,
      source: f,
    };
  }

  // new_array(n, shift, site): allocate an array of n elements of 1 << shift bytes from the heap
  function newArrayFunction() {
    const body = [];
    const e = (...ins) => {
      body.push(ins);
      return ins;
    };
    const N = 0;
    const SHIFT = 1;
    const SITE = 2;
    const P = 3;
    const END = 4;
    const fail = code => {
      e('if');
      e('i32.const', code).note = TRAP_NOTE[code];
      e('local.get', SITE);
      e('local.get', N);
      e('i32.const', 0);
      e('call', TRAP_FN);
      e('unreachable');
      e('end');
    };
    e('local.get', N);
    e('i32.const', 0);
    e('i32.lt_s');
    fail(TRAP.negLen);
    e('local.get', N);
    e('i32.const', MAX_BYTES);
    e('local.get', SHIFT);
    e('i32.shr_u');
    e('i32.gt_u');
    fail(TRAP.oom);
    // end = (heap + 8 + (n << shift) + 7) & -8
    e('global.get', 0);
    e('local.tee', P);
    e('local.get', N);
    e('local.get', SHIFT);
    e('i32.shl');
    e('i32.add');
    e('i32.const', HEADER + 7);
    e('i32.add');
    e('i32.const', -8);
    e('i32.and');
    e('local.tee', END);
    e('i32.const', MAX_BYTES);
    e('i32.gt_u');
    fail(TRAP.oom);
    // grow the memory if the array runs past its end
    e('local.get', END);
    e('memory.size');
    e('i32.const', 16);
    e('i32.shl');
    e('i32.gt_u');
    e('if');
    e('local.get', END);
    e('i32.const', 65535);
    e('i32.add');
    e('i32.const', 16);
    e('i32.shr_u');
    e('memory.size');
    e('i32.sub');
    e('memory.grow');
    e('i32.const', -1);
    e('i32.eq');
    fail(TRAP.oom);
    e('end');
    e('local.get', END);
    e('global.set', 0);
    e('local.get', P);
    e('local.get', N);
    e('i32.store', 2, 0);
    e('local.get', P);
    return {
      name: 'new_array',
      params: [{ name: 'n', type: 'i32' }, { name: 'shift', type: 'i32' }, { name: 'site', type: 'i32' }],
      results: ['i32'],
      locals: [{ name: 'p', type: 'i32' }, { name: 'end', type: 'i32' }],
      body,
      runtime: true,
    };
  }
}
