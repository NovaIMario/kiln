// Runs programs off the main thread, so a long or endless loop never freezes the page: the page
// can always stop it by ending this worker. Output streams back as it is printed.

import { compile, runWasm, runInterp } from './compile.js';

const trapInfo = t => t && { code: t.code, message: t.message, at: t.at && { line: t.at.line, col: t.at.col, offset: t.at.offset, len: t.at.len } };

self.onmessage = ({ data }) => {
  const { id, source, optimize, mode, limit } = data;
  const send = (type, rest = {}) => self.postMessage({ id, type, ...rest });
  const t0 = performance.now();
  let c;
  try {
    c = compile(source, { optimize });
  } catch (e) {
    send('error', { message: e.message, at: e.at ?? null });
    return;
  }
  const compileMs = performance.now() - t0;
  try {
    const wasm = runWasm(c.bytes, c.sites, { limit, onFlush: text => send('out', { text }), flushEvery: 2048, flushMs: 40 });
    const result = { compileMs, wasm: { ms: wasm.ms, trap: trapInfo(wasm.trap) } };
    if (mode === 'compare') {
      send('progress', { stage: 'interpreter' });
      const ref = runInterp(c.program, { limit });
      result.interp = {
        ms: ref.ms,
        trap: trapInfo(ref.trap),
        same: ref.output === wasm.output && ref.trap?.code === wasm.trap?.code && ref.trap?.at?.offset === wasm.trap?.at?.offset,
      };
    }
    send('done', result);
  } catch (e) {
    send('error', { message: `Internal error: ${e.message}`, at: null });
  }
};
