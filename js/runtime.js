// What a running Kiln program can do to the outside world: print, and fail. The WebAssembly
// host and the reference interpreter both go through these functions, so they print the same
// characters and fail with the same messages. Also the arithmetic rules that both the
// interpreter and the constant folder use, and the memory layout the code generator follows.

export const TRAP = {
  divZero: 1,
  overflow: 2,
  bounds: 3,
  negLen: 4,
  oom: 5,
  notChar: 6,
  stack: 7,
  outputLimit: 8,
};

export const INT_MIN = -2147483648;
export const INT_MAX = 2147483647;

// Linear memory: string literals from DATA_START, then the heap, which only grows. An array is an
// 8-byte header (its length, then 4 unused bytes) followed by its elements: 4 bytes for int, bool
// and array references, 8 for float, so float elements are always 8-byte aligned.
export const PAGE = 65536;
export const MAX_PAGES = 4096; // 256 MiB
export const MAX_BYTES = MAX_PAGES * PAGE;
export const DATA_START = 16;
export const HEADER = 8;
export const shiftOf = elem => (elem === 'float' ? 3 : 2);

export class KilnTrap extends Error {
  /**
   * A runtime error. `at` is the source span of the operation that failed, when there is one.
   * @param {number} code one of TRAP
   */
  constructor(code, at = null, a = 0, b = 0) {
    super(trapMessage(code, a, b));
    this.code = code;
    this.at = at;
    this.a = a;
    this.b = b;
  }
}

export function trapMessage(code, a, b) {
  switch (code) {
    case TRAP.divZero: return 'Division by zero';
    case TRAP.overflow: return 'Integer overflow: -2147483648 / -1 is 2147483648, which does not fit in an int';
    case TRAP.bounds: return `Index ${a} is out of bounds for an array of length ${b}`;
    case TRAP.negLen: return `An array can't have a negative length (${a})`;
    case TRAP.oom: return `Out of memory: an array of ${a} elements does not fit in the 256 MiB heap`;
    case TRAP.notChar: return `putc(${a}): ${a} is not a character code`;
    case TRAP.stack: return 'Stack overflow: too many nested calls';
    case TRAP.outputLimit: return 'Stopped: the program printed more than the output limit';
    default: return `Unknown trap ${code}`;
  }
}

/** Where each string literal lives in memory, and where the heap starts. */
export function layoutData(strings) {
  const offsets = [];
  const bytes = [];
  for (const s of strings) {
    offsets.push(DATA_START + bytes.length);
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
  }
  const heapStart = (DATA_START + bytes.length + 7) & ~7;
  return { offsets, bytes: Uint8Array.from(bytes), heapStart, pages: Math.max(1, Math.ceil(heapStart / PAGE)) };
}

/** Floats print in their shortest round-trip form, always with a '.', an exponent, or a name. */
export function formatFloat(x) {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (Object.is(x, -0)) return '-0.0';
  const s = String(x);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

// ---------- arithmetic, exactly as WebAssembly does it ----------

/** The trap an int division or remainder would hit, or 0. */
export function divTrap(op, a, b) {
  if (b === 0) return TRAP.divZero;
  if (op === '/' && a === INT_MIN && b === -1) return TRAP.overflow;
  return 0;
}

/** a op b on two ints (wrapping, like i32). Division must have been checked with divTrap first. */
export function intBinary(op, a, b) {
  switch (op) {
    case '+': return (a + b) | 0;
    case '-': return (a - b) | 0;
    case '*': return Math.imul(a, b);
    // the double quotient never rounds across an integer for 32-bit operands, so truncating it is exact
    case '/': return (a / b) | 0;
    case '%': return (a % b) | 0; // like i32.rem_s: the sign of the dividend, and INT_MIN % -1 is 0
    case '&': return a & b;
    case '|': return a | b;
    case '^': return a ^ b;
    case '<<': return a << b; // JavaScript and WebAssembly both use the low 5 bits of the count
    case '>>': return a >> b;
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '==': return a === b;
    case '!=': return a !== b;
    default: throw new Error(`no int operator ${op}`);
  }
}

export function floatBinary(op, a, b) {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return a / b;
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '==': return a === b;
    case '!=': return a !== b;
    default: throw new Error(`no float operator ${op}`);
  }
}

export function boolBinary(op, a, b) {
  switch (op) {
    case '&': return a && b;
    case '|': return a || b;
    case '^': case '!=': return a !== b;
    case '==': return a === b;
    default: throw new Error(`no bool operator ${op}`);
  }
}

/** a op b for operands of type t, or undefined if it would trap. */
export function evalBinary(op, t, a, b) {
  if (t === 'int') {
    if ((op === '/' || op === '%') && divTrap(op, a, b)) return undefined;
    return intBinary(op, a, b);
  }
  return t === 'float' ? floatBinary(op, a, b) : boolBinary(op, a, b);
}

/** float as int: like i32.trunc_sat_f64_s, NaN gives 0 and out-of-range values saturate. */
export function floatToInt(x) {
  if (Number.isNaN(x)) return 0;
  if (x >= INT_MAX) return INT_MAX;
  if (x <= INT_MIN) return INT_MIN;
  return Math.trunc(x) | 0;
}

export function cast(from, to, v) {
  if (from === to) return v;
  if (from === 'int' && to === 'float') return v;
  if (from === 'float' && to === 'int') return floatToInt(v);
  if (from === 'bool' && to === 'int') return v ? 1 : 0;
  throw new Error(`no cast from ${from} to ${to}`);
}

export function unary(op, t, v) {
  if (op === '-') return t === 'int' ? (-v) | 0 : -v;
  if (op === '!') return !v;
  return ~v;
}

// ---------- printing ----------

const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * The functions a program calls to print and to fail. Output is kept up to `limit` characters;
 * `onFlush(text)`, if given, receives it in pieces as it is printed: every `flushEvery`
 * characters, or after `flushMs` milliseconds.
 */
export function makeHost({ limit = 1 << 20, onFlush = null, flushEvery = 4096, flushMs = 0 } = {}) {
  const chunks = [];
  let size = 0;
  let pending = '';
  let last = clock();
  const write = s => {
    size += s.length;
    if (size > limit) throw new KilnTrap(TRAP.outputLimit);
    pending += s;
    if (pending.length >= flushEvery || (flushMs && clock() - last >= flushMs)) flush();
  };
  const flush = () => {
    if (!pending) return;
    chunks.push(pending);
    if (onFlush) onFlush(pending);
    pending = '';
    last = clock();
  };
  return {
    putc(c, at) {
      if (!(c >= 0 && c <= 0x10ffff) || (c >= 0xd800 && c <= 0xdfff)) throw new KilnTrap(TRAP.notChar, at, c);
      write(String.fromCodePoint(c));
    },
    printInt: x => write(String(x)),
    printFloat: x => write(formatFloat(x)),
    printBool: b => write(b ? 'true' : 'false'),
    printStr: s => write(s),
    trap(code, at, a = 0, b = 0) {
      throw new KilnTrap(code, at, a, b);
    },
    flush,
    output() {
      flush();
      return chunks.join('');
    },
  };
}

/** Turn whatever a run threw into a KilnTrap, or rethrow it if it is a bug in Kiln itself. */
export function toTrap(e) {
  if (e instanceof KilnTrap) return e;
  if (e instanceof RangeError && /call stack/i.test(e.message)) return new KilnTrap(TRAP.stack);
  throw e;
}
