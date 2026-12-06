import test from 'node:test';
import assert from 'node:assert/strict';
import { generateProgram, differential, reduce, features } from '../js/fuzz.js';
import { frontEnd, runInterp } from '../js/compile.js';

test('300 random programs: the interpreter and the compiled code agree on every one', () => {
  const seen = new Set();
  let traps = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const src = generateProgram(seed);
    const r = differential(src);
    assert.ok(r.ok, `seed ${seed}: ${r.why}\n${src}`);
    if (r.ref.trap) traps++;
    features(frontEnd(src), r.ref, seen);
  }
  // the programs exercise the whole language, failures included
  for (const f of ['While', 'For', 'Break', 'Continue', 'Return', 'ArrayRep', 'ArrayLit', 'int /', 'int %', 'int <<', 'float as int', 'element +=', 'trap 1', 'trap 3']) {
    assert.ok(seen.has(f), `no program used ${f}`);
  }
  assert.ok(traps > 30 && traps < 200, `${traps} of 300 trapped`);
});

test('every generated program type-checks', () => {
  // the generator once shadowed a loop variable with a bool and kept using it as an index
  // (first at seed 3405); a program the checker rejects tests nothing
  for (let seed = 1; seed <= 5000; seed++) {
    const src = generateProgram(seed);
    assert.doesNotThrow(() => frontEnd(src), `seed ${seed}:\n${src}`);
  }
});

test('the generator is deterministic', () => {
  assert.equal(generateProgram(42), generateProgram(42));
  assert.notEqual(generateProgram(42), generateProgram(43));
});

test('the reducer cuts a failing program down to what the failure needs', () => {
  // a stand-in for a compiler bug: "fails" whenever the program prints 13
  const src = [
    'fn helper(x: int) -> int {',
    '  let mut y = x * 2;',
    '  for i in 0..3 {',
    '    y += i;',
    '  }',
    '  return y;',
    '}',
    'fn main() {',
    '  let a = [1, 2, 3];',
    '  print(helper(4));',
    '  if a[0] == 1 {',
    '    print(13);',
    '    print(a[1]);',
    '  }',
    '  print(len(a));',
    '}',
  ].join('\n');
  const fails = s => /(^|\n)13\n/.test(runInterp(frontEnd(s)).output);
  assert.ok(fails(src));
  const small = reduce(src, fails);
  assert.ok(fails(small));
  assert.ok(small.split('\n').length <= 7, small);
  assert.match(small, /print\(13\)/);
});

test('regression: -0.0 is not zero when skipping stores into fresh memory', () => {
  // the fuzzer's second find (seed 6548): the optimizer skips storing zeros into a new array,
  // and tested for zero with ===, which says -0 === 0; the array held 0.0 instead of -0.0
  const r = differential('fn main() {\n  let a = [-0.0, 1.0];\n  let b = [-0.0; 2];\n  print(a[0], b[1]);\n}');
  assert.ok(r.ok, r.why);
  assert.equal(r.ref.output, '-0.0 -0.0\n');
});

test('regression: an empty string has the same address as the next string', () => {
  // the fuzzer's first find: the host cached strings by address only, so "x" printed as ""
  assert.ok(differential('fn main() {\n  print("", "x");\n  print("x", "");\n}').ok);
});
