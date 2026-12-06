// The reference interpreter: walks the checked syntax tree directly. It is written to be obviously
// right rather than fast, and it defines what a Kiln program means. The compiler is tested by
// running random programs both ways and comparing every character of output and every error.
//
// It even mirrors the compiled program's heap: arrays take the same number of bytes from the same
// starting address, so "out of memory" happens at exactly the same allocation in both.

import {
  TRAP, MAX_BYTES, HEADER, shiftOf, layoutData, divTrap, intBinary, floatBinary, boolBinary, cast, unary,
} from './runtime.js';
import { elemOf } from './check.js';

const NORMAL = 0;
const BREAK = 1;
const CONTINUE = 2;
const RETURN = 3;

export function interpret(program, host) {
  const fns = program.fns;
  let heap = layoutData(program.strings).heapStart;
  let result;

  function newArray(n, elem, at) {
    const shift = shiftOf(elem);
    if (n < 0) host.trap(TRAP.negLen, at, n);
    if (n > MAX_BYTES >>> shift) host.trap(TRAP.oom, at, n);
    const end = (heap + HEADER + n * (1 << shift) + 7) & ~7;
    if (end > MAX_BYTES) host.trap(TRAP.oom, at, n);
    heap = end;
    if (elem === 'int') return new Int32Array(n);
    if (elem === 'float') return new Float64Array(n);
    return new Array(n);
  }

  function call(f, args) {
    const L = new Array(f.slotTypes.length);
    for (let i = 0; i < args.length; i++) L[i] = args[i];
    if (run(f.body.stmts, L) === RETURN) {
      const v = result;
      result = undefined;
      return v;
    }
    return undefined;
  }

  function run(stmts, L) {
    for (const s of stmts) {
      const signal = exec(s, L);
      if (signal !== NORMAL) return signal;
    }
    return NORMAL;
  }

  function exec(s, L) {
    switch (s.kind) {
      case 'Block':
        return run(s.stmts, L);
      case 'Let':
        L[s.slot] = ev(s.init, L);
        return NORMAL;
      case 'Assign':
        assign(s, L);
        return NORMAL;
      case 'If':
        if (ev(s.cond, L)) return run(s.then.stmts, L);
        if (!s.else) return NORMAL;
        return s.else.kind === 'If' ? exec(s.else, L) : run(s.else.stmts, L);
      case 'While':
        while (ev(s.cond, L)) {
          const signal = run(s.body.stmts, L);
          if (signal === BREAK) break;
          if (signal === RETURN) return RETURN;
        }
        return NORMAL;
      case 'For':
        L[s.slot] = ev(s.from, L);
        L[s.endSlot] = ev(s.to, L);
        while (L[s.slot] < L[s.endSlot]) {
          const signal = run(s.body.stmts, L);
          if (signal === BREAK) break;
          if (signal === RETURN) return RETURN;
          L[s.slot] = (L[s.slot] + 1) | 0;
        }
        return NORMAL;
      case 'Break':
        return BREAK;
      case 'Continue':
        return CONTINUE;
      case 'Return':
        result = s.value ? ev(s.value, L) : undefined;
        return RETURN;
      case 'ExprStmt':
        ev(s.expr, L);
        return NORMAL;
      default:
        throw new Error(`unknown statement ${s.kind}`);
    }
  }

  function binary(op, t, a, b, at) {
    if (t === 'int') {
      if (op === '/' || op === '%') {
        const code = divTrap(op, a, b);
        if (code) host.trap(code, at);
      }
      return intBinary(op, a, b);
    }
    return t === 'float' ? floatBinary(op, a, b) : boolBinary(op, a, b);
  }

  function assign(s, L) {
    const t = s.target;
    const op = s.op === '=' ? null : s.op.slice(0, -1);
    if (t.kind === 'Var') {
      L[t.slot] = op ? binary(op, s.opType, L[t.slot], ev(s.value, L), s.opAt) : ev(s.value, L);
      return;
    }
    // the array, then the index, then the bounds check, then (for x[i] op= v) the old value, then v
    const a = ev(t.array, L);
    const i = ev(t.index, L);
    if (i < 0 || i >= a.length) host.trap(TRAP.bounds, t.at, i, a.length);
    if (op) {
      const old = a[i];
      a[i] = binary(op, s.opType, old, ev(s.value, L), s.opAt);
    } else {
      a[i] = ev(s.value, L);
    }
  }

  function ev(e, L) {
    switch (e.kind) {
      case 'Int':
      case 'Float':
      case 'Bool':
        return e.value;
      case 'Var':
        return L[e.slot];
      case 'Unary':
        return unary(e.op, e.type, ev(e.expr, L));
      case 'Binary':
        if (e.op === '&&') return ev(e.left, L) ? ev(e.right, L) : false;
        if (e.op === '||') return ev(e.left, L) ? true : ev(e.right, L);
        return binary(e.op, e.opType, ev(e.left, L), ev(e.right, L), e.opAt);
      case 'Cast':
        return cast(e.from, e.type, ev(e.expr, L));
      case 'Call':
        return callExpr(e, L);
      case 'Index': {
        const a = ev(e.array, L);
        const i = ev(e.index, L);
        if (i < 0 || i >= a.length) host.trap(TRAP.bounds, e.at, i, a.length);
        return a[i];
      }
      case 'ArrayLit': {
        // allocated first, then filled left to right, like the compiled code
        const a = newArray(e.elems.length, elemOf(e.type), e.at);
        for (let k = 0; k < e.elems.length; k++) a[k] = ev(e.elems[k], L);
        return a;
      }
      case 'ArrayRep': {
        // [v; n]: n first, then v once per element
        const n = ev(e.count, L);
        const a = newArray(n, elemOf(e.type), e.at);
        for (let k = 0; k < n; k++) a[k] = ev(e.value, L);
        return a;
      }
      default:
        throw new Error(`unknown expression ${e.kind}`);
    }
  }

  function callExpr(e, L) {
    switch (e.builtin) {
      case 'print':
        e.args.forEach((a, k) => {
          if (k) host.putc(32, e.at);
          if (a.type === 'str') return host.printStr(a.value);
          const v = ev(a, L);
          if (a.type === 'int') host.printInt(v);
          else if (a.type === 'float') host.printFloat(v);
          else host.printBool(v);
        });
        host.putc(10, e.at);
        return undefined;
      case 'putc':
        host.putc(ev(e.args[0], L), e.at);
        return undefined;
      case 'len':
        return ev(e.args[0], L).length;
      case 'sqrt':
        return Math.sqrt(ev(e.args[0], L));
      case 'abs': {
        const v = ev(e.args[0], L);
        if (e.type === 'float') return Math.abs(v);
        return v < 0 ? (-v) | 0 : v;
      }
      case 'min':
      case 'max': {
        const a = ev(e.args[0], L);
        const b = ev(e.args[1], L);
        if (e.type === 'float') return e.builtin === 'min' ? Math.min(a, b) : Math.max(a, b);
        if (e.builtin === 'min') return a < b ? a : b;
        return a > b ? a : b;
      }
      default: {
        const args = e.args.map(a => ev(a, L));
        return call(fns[e.fn], args);
      }
    }
  }

  call(fns[program.main], []);
}
