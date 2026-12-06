import test from 'node:test';
import assert from 'node:assert/strict';
import { uleb, sleb, encodeInstr } from '../js/wasm.js';
import { compile } from '../js/compile.js';
import { EXAMPLES } from '../js/examples.js';
import { toWat } from '../js/wat.js';

test('LEB128 encodings match the specification', () => {
  assert.deepEqual(uleb(0), [0x00]);
  assert.deepEqual(uleb(127), [0x7f]);
  assert.deepEqual(uleb(128), [0x80, 0x01]);
  assert.deepEqual(uleb(624485), [0xe5, 0x8e, 0x26]); // the example from Wikipedia
  assert.deepEqual(uleb(2 ** 32 - 1), [0xff, 0xff, 0xff, 0xff, 0x0f]);
  assert.deepEqual(sleb(0), [0x00]);
  assert.deepEqual(sleb(-1), [0x7f]);
  assert.deepEqual(sleb(63), [0x3f]);
  assert.deepEqual(sleb(64), [0xc0, 0x00]); // 64 needs a second byte, or it would read as negative
  assert.deepEqual(sleb(-64), [0x40]);
  assert.deepEqual(sleb(-65), [0xbf, 0x7f]);
  assert.deepEqual(sleb(-123456), [0xc0, 0xbb, 0x78]);
  assert.deepEqual(sleb(2147483647), [0xff, 0xff, 0xff, 0xff, 0x07]);
  assert.deepEqual(sleb(-2147483648), [0x80, 0x80, 0x80, 0x80, 0x78]);
});

test('signed LEB128 round-trips through a decoder for many values', () => {
  const decode = bytes => {
    let result = 0;
    let shift = 0;
    let b;
    let i = 0;
    do {
      b = bytes[i++];
      result |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    if (shift < 32 && b & 0x40) result |= -1 << shift;
    return { value: result | 0, length: i };
  };
  for (let k = 0; k < 20000; k++) {
    const n = k < 64 ? [0, 1, -1, 63, 64, -64, -65, 8191, 8192, -8192, -8193][k % 11] : (Math.random() * 2 ** 32) | 0;
    const bytes = sleb(n);
    const d = decode(bytes);
    assert.equal(d.value, n);
    assert.equal(d.length, bytes.length);
    assert.ok(bytes.length <= 5);
  }
});

test('instructions encode their immediates', () => {
  assert.deepEqual(encodeInstr(['i32.const', -1]), [0x41, 0x7f]);
  assert.deepEqual(encodeInstr(['f64.const', 1]), [0x44, 0, 0, 0, 0, 0, 0, 0xf0, 0x3f]);
  assert.deepEqual(encodeInstr(['f64.load', 3, 16]), [0x2b, 0x03, 0x10]);
  assert.deepEqual(encodeInstr(['block', null]), [0x02, 0x40]);
  assert.deepEqual(encodeInstr(['if', 'i32']), [0x04, 0x7f]);
  assert.deepEqual(encodeInstr(['br_if', 1]), [0x0d, 0x01]);
  assert.deepEqual(encodeInstr(['i32.trunc_sat_f64_s']), [0xfc, 0x02]);
  assert.deepEqual(encodeInstr(['memory.grow']), [0x40, 0x00]);
  assert.throws(() => encodeInstr(['i64.add']), /unknown instruction/);
});

test('every example compiles to a valid module with names for debuggers', () => {
  for (const ex of EXAMPLES) {
    for (const optimize of [false, true]) {
      const { bytes, sections } = compile(ex.source, { optimize });
      assert.ok(WebAssembly.validate(bytes), ex.id);
      assert.deepEqual([...bytes.slice(0, 8)], [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
      const ids = sections.map(s => s.id);
      assert.deepEqual(ids.filter(id => id !== 0), [...ids.filter(id => id !== 0)].sort((a, b) => a - b), 'sections in order');
      assert.equal(sections.reduce((n, s) => n + s.size, 8), bytes.length);
      const mod = new WebAssembly.Module(bytes);
      assert.equal(WebAssembly.Module.customSections(mod, 'name').length, 1);
      assert.deepEqual(WebAssembly.Module.exports(mod).map(e => e.name).sort(), ['main', 'memory']);
    }
  }
});

test('function names reach stack traces', () => {
  const { bytes, sites } = compile('fn inner(n: int) -> int { return 10 / n; }\nfn outer() -> int { return inner(0); }\nfn main() { print(outer()); }');
  const imports = { env: {
    putc() {}, print_i32() {}, print_f64() {}, print_bool() {}, print_str() {},
    trap() {
      throw new Error('trapped');
    },
  } };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
  assert.throws(() => instance.exports.main(), e => /inner/.test(e.stack) && /outer/.test(e.stack));
  assert.equal(sites.length > 0, true);
});

test('the text format names locals, labels and traps', () => {
  const src = 'fn main() {\n  let mut total = 0;\n  for i in 0..10 {\n    if i == 5 { continue; }\n    total += 100 / (i - 3);\n  }\n  print("total", total);\n}';
  const { text, lines } = toWat(compile(src, { optimize: true }).module);
  assert.match(text, /\(local \$total i32\)/);
  assert.match(text, /br_if \$exit1/);
  assert.match(text, /br \$next1/); // continue jumps to the end of the body block, then the increment
  assert.match(text, /trap: division by zero/);
  assert.match(text, /\(data \(i32\.const 16\) "total"\)/);
  // each instruction line knows its source line
  const forLines = lines.filter(l => l.at?.line === 3).map(l => l.text.trim());
  assert.ok(forLines.includes('i32.ge_s'));
  const divLines = lines.filter(l => l.at?.line === 5).map(l => l.text.trim());
  assert.ok(divLines.includes('i32.div_s'));
});
