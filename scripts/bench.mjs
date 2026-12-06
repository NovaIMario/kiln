// Times every example compiled to WebAssembly and in the reference interpreter.
//
//   node scripts/bench.mjs        median of 5 runs each
//   node scripts/bench.mjs 11     median of 11
//
// Only running main() is timed: compiling and instantiating the module are not counted, and the
// interpreter gets its checked syntax tree ready-made. Each run also checks the two outputs match.

import { EXAMPLES } from '../js/examples.js';
import { compile, runWasm, runInterp } from '../js/compile.js';

const runs = Number(process.argv[2] ?? 5);
const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const ms = x => `${x < 10 ? x.toFixed(2) : x < 100 ? x.toFixed(1) : Math.round(x).toLocaleString('en-GB')} ms`;

console.log(`Node ${process.version}, median of ${runs} runs\n`);
console.log('| Example | WebAssembly | Interpreter | Speed-up |');
console.log('|---|---:|---:|---:|');
for (const ex of EXAMPLES) {
  const c = compile(ex.source);
  const wasm = [];
  const interp = [];
  for (let i = 0; i < runs; i++) {
    const w = runWasm(c.bytes, c.sites);
    const r = runInterp(c.program);
    if (w.output !== r.output || w.trap?.code !== r.trap?.code) throw new Error(`${ex.id}: the two runs differ`);
    wasm.push(w.ms);
    interp.push(r.ms);
  }
  const a = median(wasm);
  const b = median(interp);
  // under a few milliseconds the ratio is mostly noise
  const ratio = b < 20 ? 'too quick to tell' : `${Math.round(b / a)}×`;
  console.log(`| ${ex.title} | ${ms(a)} | ${ms(b)} | ${ratio} |`);
}
