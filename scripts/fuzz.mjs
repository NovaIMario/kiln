// Differential fuzzing from the command line.
//
//   node scripts/fuzz.mjs                    2,000 programs from seed 1
//   node scripts/fuzz.mjs --seeds 20000      more of them
//   node scripts/fuzz.mjs --today            seeds no earlier run has used (one block per day), for CI
//   node scripts/fuzz.mjs --from 123 --seeds 1
//
// Exits 1 if any program runs differently interpreted and compiled, after printing the smallest
// version of it that still does.

import fs from 'node:fs';
import { generateProgram, differential, reduce, features } from '../js/fuzz.js';
import { frontEnd } from '../js/compile.js';
import { TRAP } from '../js/runtime.js';

const ENDINGS = {
  0: 'finished normally',
  [TRAP.divZero]: 'division by zero',
  [TRAP.overflow]: 'integer overflow (-2147483648 / -1)',
  [TRAP.bounds]: 'index out of bounds',
  [TRAP.negLen]: 'negative array length',
  [TRAP.oom]: 'out of memory',
  [TRAP.notChar]: 'putc of something that is not a character',
  [TRAP.stack]: 'stack overflow',
  [TRAP.outputLimit]: 'printed past the output limit',
};

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const count = arg('--seeds', 2000);
const from = process.argv.includes('--today') ? Math.floor(Date.now() / 86400000) * 100000 : arg('--from', 1);

// a run that throws (a crash inside the compiler, say) counts as a failure too
const check = src => {
  try {
    return differential(src);
  } catch (e) {
    return { ok: false, why: `threw: ${e.stack}` };
  }
};

const t0 = Date.now();
const seen = new Set();
const traps = new Map();
let lines = 0;
const failures = [];
for (let seed = from; seed < from + count; seed++) {
  const src = generateProgram(seed);
  lines += src.split('\n').length;
  const r = check(src);
  if (!r.ok) {
    failures.push({ seed, src, why: r.why });
    continue;
  }
  features(frontEnd(src), r.ref, seen);
  const code = r.ref.trap?.code ?? 0;
  traps.set(code, (traps.get(code) ?? 0) + 1);
  if ((seed - from + 1) % 1000 === 0) process.stdout.write(`  ${seed - from + 1} programs\n`);
}
const seconds = (Date.now() - t0) / 1000;

const summary = [
  `${count.toLocaleString('en-GB')} programs (seeds ${from} to ${from + count - 1}), ${lines.toLocaleString('en-GB')} lines, in ${seconds.toFixed(1)} s`,
  `${failures.length} disagreements between the interpreter and the compiled code`,
  `${seen.size} language features exercised`,
  'how the programs ended:',
  ...[...traps].sort((a, b) => b[1] - a[1]).map(([code, n]) => `  ${String(n).padStart(6)}  ${ENDINGS[code]}`),
];
console.log(summary.join('\n'));

let report = `## Differential fuzzing\n\n${summary.slice(0, 3).map(s => `- ${s}`).join('\n')}\n`;
if (failures.length) {
  const f = failures[0];
  console.log(`\nSeed ${f.seed} disagrees: ${f.why}\nCutting it down...`);
  const small = reduce(f.src, s => !check(s).ok);
  const why = check(small).why;
  console.log(`\nSmallest program that still disagrees:\n\n${small}\n\n${why}`);
  report += `\n### Seed ${f.seed} disagrees\n\n\`\`\`\n${small}\n\`\`\`\n\n\`\`\`\n${why}\n\`\`\`\n`;
}
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
process.exitCode = failures.length ? 1 : 0;
