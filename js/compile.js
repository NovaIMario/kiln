// The whole pipeline in one place: source text to a checked program, to WebAssembly, and running
// it either compiled or in the reference interpreter. Used by the tests, the fuzzer and the page.

import { parse } from './parser.js';
import { check } from './check.js';
import { generate } from './codegen.js';
import { interpret } from './interp.js';
import { makeHost, toTrap } from './runtime.js';

export { KilnError } from './lexer.js';
export { KilnTrap, TRAP } from './runtime.js';

/** Parse and type-check. Throws a KilnError pointing at the first problem. */
export function frontEnd(src) {
  return check(parse(src));
}

/** Source to WebAssembly. Throws a KilnError for a program that doesn't parse or type-check. */
export function compile(src, { optimize = true } = {}) {
  const program = frontEnd(src);
  return { program, ...generate(program, { optimize }) };
}

/** The imports a compiled program needs, wired to a host from makeHost. */
export function imports(host, sites, memory) {
  const strings = new Map();
  return {
    env: {
      putc: (c, site) => host.putc(c, sites[site]),
      print_i32: x => host.printInt(x),
      print_f64: x => host.printFloat(x),
      print_bool: b => host.printBool(b !== 0),
      print_str: (ptr, len) => {
        // keyed by address and length: an empty string has the same address as the next one
        const key = ptr * 0x1000000 + len;
        let s = strings.get(key);
        if (s === undefined) {
          s = String.fromCharCode(...new Uint8Array(memory.current.buffer, ptr, len));
          strings.set(key, s);
        }
        host.printStr(s);
      },
      trap: (code, site, a, b) => host.trap(code, sites[site], a, b),
    },
  };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Run compiled bytes. Synchronous compilation is fine in Node and in a worker.
 * @returns {{output: string, trap: import('./runtime.js').KilnTrap | null, ms: number}}
 */
export function runWasm(bytes, sites, hostOptions = {}) {
  const host = makeHost(hostOptions);
  const memory = { current: null };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports(host, sites, memory));
  memory.current = instance.exports.memory;
  const t0 = now();
  let trap = null;
  try {
    instance.exports.main();
  } catch (e) {
    trap = toTrap(e);
  }
  return { output: host.output(), trap, ms: now() - t0 };
}

/** Run a checked program in the reference interpreter. */
export function runInterp(program, hostOptions = {}) {
  const host = makeHost(hostOptions);
  const t0 = now();
  let trap = null;
  try {
    interpret(program, host);
  } catch (e) {
    trap = toTrap(e);
  }
  return { output: host.output(), trap, ms: now() - t0 };
}

/** line and column (1-based) of an offset in the source */
export function position(src, offset) {
  let line = 1;
  let start = 0;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src[i] === '\n') {
      line++;
      start = i + 1;
    }
  }
  return { line, col: offset - start + 1 };
}
