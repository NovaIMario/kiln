import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, runWasm, runInterp, TRAP } from '../js/compile.js';
import { EXAMPLES } from '../js/examples.js';
import { toWat } from '../js/wat.js';

/** Run a program three ways (interpreted, compiled, compiled with optimizations); they must agree. */
function run(src, opts) {
  const results = [false, true].map(optimize => {
    const c = compile(src, { optimize });
    assert.ok(WebAssembly.validate(c.bytes), `invalid module (optimize: ${optimize})`);
    return runWasm(c.bytes, c.sites, opts);
  });
  const ref = runInterp(compile(src).program, opts);
  for (const r of results) {
    assert.equal(r.output, ref.output);
    assert.equal(r.trap?.code, ref.trap?.code);
    assert.equal(r.trap?.message, ref.trap?.message);
    assert.deepEqual(r.trap?.at ?? null, ref.trap?.at ?? null);
  }
  return ref;
}
const main = body => `fn main() {\n${body}\n}`;
const out = body => run(main(body)).output;

test('every example gives the known answer, three ways', () => {
  const expect = {
    hello: [/x \* y = 17\.5/, /1 \+ 2 \+ \.\.\. \+ 100 = 5050/, /2147483647 \+ 1 = -2147483648/],
    fib: [/fib\(30\) = 832040/, /fib 46 = 1836311903/, /fib 47 = -1323752223/],
    primes: [/There are 78498 primes up to 1000000\nThe largest is 999983\n/, /prime 15 is 47/],
    mandelbrot: [/@@@@@@@@@@/],
    queens: [/8 queens: 92/, /10 queens: 724/],
    sort: [/sorted: true/],
    collatz: [/Longest below 10000 is 6171 with 261 steps/, /27114424/],
    life: [/generation 4\n(.*\n){4}\.{5}#\.{10}\n\.{6}#\.{9}\n\.{4}###\.{9}\n/],
    nbody: [],
    errors: [/average of 3, 4, 8: 5\n/],
  };
  assert.deepEqual(EXAMPLES.map(e => e.id).sort(), Object.keys(expect).sort());
  const outputs = {};
  for (const ex of EXAMPLES) {
    const r = run(ex.source);
    outputs[ex.id] = r.output;
    for (const re of expect[ex.id]) assert.match(r.output, re, ex.id);
    if (ex.id !== 'errors') assert.equal(r.trap, null, ex.id);
  }
  const energies = outputs.nbody.match(/-0\.\d+/g).map(x => Number(x).toFixed(9));
  assert.deepEqual(energies.slice(0, 2), ['-0.169075164', '-0.169087605']); // the Benchmarks Game's published output
});

test('run-time errors name the operation and its position', () => {
  const at = src => {
    const r = run(src);
    return r.trap && { code: r.trap.code, line: r.trap.at?.line, col: r.trap.at?.col, message: r.trap.message, output: r.output };
  };
  const errors = EXAMPLES.find(e => e.id === 'errors').source;
  assert.deepEqual(at(errors), { code: TRAP.divZero, line: 11, col: 16, message: 'Division by zero', output: 'average of 3, 4, 8: 5\naverage of nothing: ' });
  assert.equal(at(main('let x = -2147483648;\nlet y = -1;\nprint(x / y);')).code, TRAP.overflow);
  assert.equal(out('let x = -2147483648;\nlet y = -1;\nprint(x % y);'), '0\n'); // i32.rem_s does not trap here
  assert.deepEqual(at(main('let a = [1, 2, 3];\nlet i = -1;\nprint(a[i]);')), { code: TRAP.bounds, line: 4, col: 7, message: 'Index -1 is out of bounds for an array of length 3', output: '' });
  assert.match(at(main('let a = [[1], [2]];\na[1][3] = 0;')).message, /Index 3 is out of bounds for an array of length 1/);
  assert.equal(at(main('let n = 2 - 5;\nlet a = [0; n];')).message, "An array can't have a negative length (-3)");
  assert.equal(at(main('let a = [1.5; 40000000];')).code, TRAP.oom); // 320 MB of floats
  assert.equal(at(main('putc(-5);')).message, 'putc(-5): -5 is not a character code');
  assert.equal(at('fn f(n: int) -> int { return f(n + 1) + 1; }\nfn main() { print(f(0)); }').code, TRAP.stack);
  const long = run(main('while true { print("again"); }'), { limit: 1000 });
  assert.equal(long.trap.code, TRAP.outputLimit);
  assert.equal(long.output.length, 996);
});

test('out of memory happens at the same allocation compiled and interpreted', () => {
  // 64 arrays of 1M ints is 256 MiB plus headers, more than the heap; both stop at the same one
  const r = run(main('let mut kept = 0;\nfor i in 0..100 {\n  let a = [0; 1048576];\n  kept += 1;\n  print(kept);\n}'));
  assert.equal(r.trap.code, TRAP.oom);
  assert.match(r.output, /\n63\n$/);
});

test('int arithmetic wraps, divides toward zero and shifts by the low 5 bits', () => {
  assert.equal(out('let a = 2147483647;\nlet b = -2147483648;\nprint(a + 1, b - 1, a * a, -b, abs(b));'), '-2147483648 2147483647 1 -2147483648 -2147483648\n');
  assert.equal(out('let a = -7;\nprint(a / 2, a % 2, 7 / -2, 7 % -2);'), '-3 -1 -3 1\n');
  assert.equal(out('let s = 33;\nprint(1 << s, -16 >> 2, 1 << 31, ~0, 5 ^ 3);'), '2 -4 -2147483648 -1 6\n');
});

test('floats follow IEEE 754, and float as int saturates', () => {
  assert.equal(out('let z = 0.0;\nprint(1.0 / z, -1.0 / z, z / z, -z, 0.1 + 0.2, 1e21, 2.0);'), 'inf -inf NaN -0.0 0.30000000000000004 1e+21 2.0\n');
  assert.equal(out('let n = 0.0 / 0.0;\nprint(n == n, n != n, n < 1.0, min(-0.0, 0.0), max(-0.0, 0.0));'), 'false true false -0.0 0.0\n');
  assert.equal(out('let big = 1e10;\nprint(big as int, -big as int, (0.0 / 0.0) as int, -2.9 as int, 2.9 as int);'), '2147483647 -2147483648 0 -2 2\n');
  assert.equal(out('print(sqrt(2.0), sqrt(-1.0), abs(-3.5), true as int);'), '1.4142135623730951 NaN 3.5 1\n');
});

test('evaluation order: left to right, and print shows each argument as it goes', () => {
  const src = 'fn f(tag: int, a: [int]) -> int {\n  print("f", tag);\n  a[0] += 1;\n  return a[0];\n}\n'
    + 'fn main() {\n  let a = [0];\n  print(f(1, a) - f(2, a), a[0]);\n  a[0] = f(3, a) * 10;\n  print(a[0]);\n}';
  assert.equal(run(src).output, 'f 1\nf 2\n-1 2\nf 3\n30\n');
  // `false && x` and `true || x` never evaluate x
  assert.equal(out('let a = [1];\nlet b = false && a[5] == 0;\nlet c = true || a[5] == 0;\nprint(b, c);'), 'false true\n');
});

test('[v; n] evaluates v once per element, so rows are separate arrays', () => {
  assert.equal(out('let g = [[0; 2]; 3];\ng[0][1] = 7;\nprint(g[0][1], g[1][1], g[2][1]);'), '7 0 0\n');
  assert.equal(out('let row = [0; 2];\nlet g = [row; 3];\ng[0][1] = 7;\nprint(g[1][1]);'), '7\n'); // one row, three references
});

test('dropped bounds checks stay safe when the loop reassigns or shadows the array', () => {
  const reassigned = run(main('let mut a = [1, 2, 3];\nfor i in 0..len(a) {\n  a = [9];\n  print(a[i]);\n}'));
  assert.equal(reassigned.output, '9\n');
  assert.equal(reassigned.trap.code, TRAP.bounds);
  const shadowed = run(main('let a = [1, 2, 3];\nfor i in 0..len(a) {\n  let a = [9];\n  print(a[i]);\n}'));
  assert.equal(shadowed.trap.code, TRAP.bounds);
  // when they are safe, they are gone: the loop in sum has no bounds check
  const src = 'fn sum(a: [int]) -> int {\n  let mut s = 0;\n  for i in 0..len(a) {\n    s += a[i];\n  }\n  return s;\n}\nfn main() { print(sum([1, 2, 3])); }';
  const wat = fn => {
    const t = toWat(compile(src, { optimize: fn }).module).text;
    return t.slice(t.indexOf('(func $sum'), t.indexOf('\n  (func $main'));
  };
  assert.doesNotMatch(wat(true), /index out of bounds/);
  assert.match(wat(false), /index out of bounds/);
  assert.equal(out('let a = [1, 2, 3];\nlet mut s = 0;\nfor i in 1..len(a) { s += a[i]; }\nprint(s);'), '5\n');
});

test('constant folding keeps run-time errors at run time', () => {
  const c = compile(main('let x = 6 * 7 + (1 << 4);\nprint(x, 10 / 0);'));
  const wat = toWat(c.module).text;
  assert.match(wat, /i32\.const 58/); // folded
  assert.match(wat, /trap: division by zero/); // not folded away: it has to fail when it runs
  assert.equal(runWasm(c.bytes, c.sites).trap.code, TRAP.divZero);
});

test('optimized code is smaller and does the same work', () => {
  for (const ex of EXAMPLES) {
    const a = compile(ex.source, { optimize: false }).bytes.length;
    const b = compile(ex.source, { optimize: true }).bytes.length;
    assert.ok(b <= a, `${ex.id}: ${b} > ${a}`);
  }
});
