// The WebAssembly binary format, written by hand: LEB128 integers, sections, and the encoding of
// each instruction the code generator uses. See the WebAssembly Core Specification, chapter 5.

export const VALTYPE = { i32: 0x7f, f64: 0x7c };
const BLOCKTYPE = { null: 0x40, i32: 0x7f, f64: 0x7c };

/** opcode bytes; the immediates each instruction takes are encoded in encodeInstr */
export const OPCODES = {
  unreachable: [0x00], nop: [0x01], block: [0x02], loop: [0x03], if: [0x04], else: [0x05], end: [0x0b],
  br: [0x0c], br_if: [0x0d], return: [0x0f], call: [0x10], drop: [0x1a], select: [0x1b],
  'local.get': [0x20], 'local.set': [0x21], 'local.tee': [0x22], 'global.get': [0x23], 'global.set': [0x24],
  'i32.load': [0x28], 'f64.load': [0x2b], 'i32.store': [0x36], 'f64.store': [0x39],
  'memory.size': [0x3f, 0x00], 'memory.grow': [0x40, 0x00],
  'i32.const': [0x41], 'f64.const': [0x44],
  'i32.eqz': [0x45], 'i32.eq': [0x46], 'i32.ne': [0x47], 'i32.lt_s': [0x48], 'i32.lt_u': [0x49],
  'i32.gt_s': [0x4a], 'i32.gt_u': [0x4b], 'i32.le_s': [0x4c], 'i32.le_u': [0x4d], 'i32.ge_s': [0x4e], 'i32.ge_u': [0x4f],
  'f64.eq': [0x61], 'f64.ne': [0x62], 'f64.lt': [0x63], 'f64.gt': [0x64], 'f64.le': [0x65], 'f64.ge': [0x66],
  'i32.add': [0x6a], 'i32.sub': [0x6b], 'i32.mul': [0x6c], 'i32.div_s': [0x6d], 'i32.rem_s': [0x6f],
  'i32.and': [0x71], 'i32.or': [0x72], 'i32.xor': [0x73], 'i32.shl': [0x74], 'i32.shr_s': [0x75], 'i32.shr_u': [0x76],
  'f64.abs': [0x99], 'f64.neg': [0x9a], 'f64.sqrt': [0x9f], 'f64.add': [0xa0], 'f64.sub': [0xa1],
  'f64.mul': [0xa2], 'f64.div': [0xa3], 'f64.min': [0xa4], 'f64.max': [0xa5],
  'f64.convert_i32_s': [0xb7],
  'i32.trunc_sat_f64_s': [0xfc, 0x02],
};

/** Unsigned LEB128: 7 bits per byte, low bits first, the top bit set on all but the last byte. */
export function uleb(n, out = []) {
  if (n < 0 || !Number.isInteger(n)) throw new Error(`uleb of ${n}`);
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}

/** Signed LEB128 of a 32-bit int: stop once the remaining bits are all copies of the sign bit. */
export function sleb(n, out = []) {
  n |= 0;
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

const f64Bytes = x => {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, x, true);
  return [...new Uint8Array(v.buffer)];
};

const utf8 = s => [...new TextEncoder().encode(s)];
const name = s => {
  const b = utf8(s);
  return [...uleb(b.length), ...b];
};
const vec = items => [...uleb(items.length), ...items.flat()];
const section = (id, bytes) => [id, ...uleb(bytes.length), ...bytes];

/** One instruction [op, ...immediates] to bytes. */
export function encodeInstr(ins, out = []) {
  const [op, a, b] = ins;
  const code = OPCODES[op];
  if (!code) throw new Error(`unknown instruction ${op}`);
  out.push(...code);
  switch (op) {
    case 'block': case 'loop': case 'if':
      out.push(BLOCKTYPE[a ?? null]);
      break;
    case 'br': case 'br_if': case 'call': case 'local.get': case 'local.set': case 'local.tee':
    case 'global.get': case 'global.set':
      uleb(a, out);
      break;
    case 'i32.load': case 'f64.load': case 'i32.store': case 'f64.store':
      uleb(a, out); // alignment, as a power of two
      uleb(b, out); // offset
      break;
    case 'i32.const':
      sleb(a, out);
      break;
    case 'f64.const':
      out.push(...f64Bytes(a));
      break;
    default:
      break;
  }
  return out;
}

const sigKey = (params, results) => `${params.join(',')}->${results.join(',')}`;

/**
 * Assemble a module description into bytes.
 * @param {{imports: {module: string, name: string, params: string[], results: string[]}[],
 *   funcs: {name: string, params: {name: string, type: string}[], results: string[], locals: {name: string, type: string}[], body: any[][]}[],
 *   memory: {min: number, max: number}, globals: {name: string, type: string, init: number}[],
 *   exports: {name: string, kind: 'func' | 'memory', index: number}[], data: {offset: number, bytes: Uint8Array}[]}} mod
 * @returns {{bytes: Uint8Array, sections: {id: number, name: string, start: number, size: number}[]}}
 */
export function assemble(mod) {
  const types = [];
  const typeIndex = new Map();
  const typeOf = (params, results) => {
    const k = sigKey(params, results);
    if (!typeIndex.has(k)) {
      typeIndex.set(k, types.length);
      types.push([0x60, ...vec(params.map(t => [VALTYPE[t]])), ...vec(results.map(t => [VALTYPE[t]]))]);
    }
    return typeIndex.get(k);
  };
  const importEntries = mod.imports.map(im => [...name(im.module), ...name(im.name), 0x00, ...uleb(typeOf(im.params, im.results))]);
  const funcTypes = mod.funcs.map(f => uleb(typeOf(f.params.map(p => p.type), f.results)));

  const codes = mod.funcs.map(f => {
    // locals are declared as runs of the same type
    const runs = [];
    for (const l of f.locals) {
      const last = runs[runs.length - 1];
      if (last && last.type === l.type) last.count++;
      else runs.push({ type: l.type, count: 1 });
    }
    const body = vec(runs.map(r => [...uleb(r.count), VALTYPE[r.type]]));
    for (const ins of f.body) encodeInstr(ins, body);
    body.push(0x0b);
    return [...uleb(body.length), ...body];
  });

  const parts = [];
  const add = (id, label, bytes) => parts.push({ id, label, bytes: section(id, bytes) });
  add(1, 'type', vec(types));
  add(2, 'import', vec(importEntries));
  add(3, 'function', vec(funcTypes));
  add(5, 'memory', vec([[0x01, ...uleb(mod.memory.min), ...uleb(mod.memory.max)]]));
  add(6, 'global', vec(mod.globals.map(g => [VALTYPE[g.type], 0x01, 0x41, ...sleb(g.init), 0x0b])));
  add(7, 'export', vec(mod.exports.map(e => [...name(e.name), e.kind === 'func' ? 0x00 : 0x02, ...uleb(e.index)])));
  add(10, 'code', vec(codes));
  if (mod.data.length) add(11, 'data', vec(mod.data.map(d => [0x00, 0x41, ...sleb(d.offset), 0x0b, ...vec([...d.bytes].map(b => [b]))])));

  // the "name" custom section, so engines and debuggers show Kiln's function and variable names
  const nImports = mod.imports.length;
  const fnNames = [...mod.imports.map(im => im.name), ...mod.funcs.map(f => f.name)];
  const sub = (id, bytes) => [id, ...uleb(bytes.length), ...bytes];
  const names = [
    ...name('name'),
    ...sub(0, name('kiln')),
    ...sub(1, vec(fnNames.map((n, i) => [...uleb(i), ...name(n)]))),
    ...sub(2, vec(mod.funcs.map((f, i) => [...uleb(nImports + i), ...vec([...f.params, ...f.locals].map((l, j) => [...uleb(j), ...name(l.name)]))]))),
    ...sub(7, vec(mod.globals.map((g, i) => [...uleb(i), ...name(g.name)]))),
  ];
  parts.push({ id: 0, label: 'name (custom)', bytes: section(0, names) });

  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sections = [];
  let at = header.length;
  for (const p of parts) {
    sections.push({ id: p.id, name: p.label, start: at, size: p.bytes.length });
    at += p.bytes.length;
  }
  const bytes = new Uint8Array(at);
  bytes.set(header, 0);
  for (let i = 0; i < parts.length; i++) bytes.set(parts[i].bytes, sections[i].start);
  return { bytes, sections };
}
