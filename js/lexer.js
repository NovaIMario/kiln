// The lexer: source text to tokens. Every token keeps where it came from (offset, line, column),
// so every later error can point at the exact characters it is about.

export class KilnError extends Error {
  /**
   * @param {string} message what went wrong, in plain words
   * @param {{line: number, col: number, offset: number, len: number}} at where, in the source
   * @param {'syntax' | 'type'} kind which stage found it
   */
  constructor(message, at, kind = 'syntax') {
    super(message);
    this.at = at;
    this.kind = kind;
  }
}

export const KEYWORDS = new Set([
  'fn', 'let', 'mut', 'if', 'else', 'while', 'for', 'in', 'return', 'break', 'continue', 'true', 'false', 'as',
]);

// longest first, so '<<=' is never read as '<' then '<='
const PUNCT = [
  '<<=', '>>=', '..', '->', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '~', '&', '|', '^',
  '(', ')', '{', '}', '[', ']', ',', ';', ':',
];

const isDigit = c => c >= '0' && c <= '9';
const isIdStart = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isId = c => isIdStart(c) || isDigit(c);
const isHex = c => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');

/**
 * @returns {{type: string, value: *, text: string, line: number, col: number, offset: number, len: number}[]}
 *   type is 'int', 'float', 'string', 'ident', 'keyword', 'punct' or 'eof'
 */
export function lex(src) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const at = (start, len = 1) => ({ line, col: start - lineStart + 1, offset: start, len });
  const fail = (msg, start, len = 1) => {
    throw new KilnError(msg, at(start, len));
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const start = i;
      const startLine = line;
      const startCol = i - lineStart + 1;
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      if (i >= src.length) throw new KilnError('This comment is never closed: add */', { line: startLine, col: startCol, offset: start, len: 2 });
      i += 2;
      continue;
    }
    const start = i;
    const tok = (type, value, text = src.slice(start, i)) => tokens.push({ type, value, text, ...at(start, i - start) });

    if (isDigit(c)) {
      if (c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2;
        while (i < src.length && (isHex(src[i]) || src[i] === '_')) i++;
        const digits = src.slice(start + 2, i).replace(/_/g, '');
        if (!digits) fail('A hex number needs digits after 0x', start, i - start);
        const v = BigInt(`0x${digits}`);
        if (v > 0xffffffffn) fail('This number does not fit in an int (32 bits)', start, i - start);
        if (isId(src[i] ?? '')) fail(`Unexpected '${src[i]}' in a number`, i);
        tok('int', Number(BigInt.asIntN(32, v))); // hex literals give the bit pattern: 0xffffffff is -1
        continue;
      }
      while (i < src.length && (isDigit(src[i]) || src[i] === '_')) i++;
      let isFloat = false;
      if (src[i] === '.' && isDigit(src[i + 1] ?? '')) {
        isFloat = true;
        i++;
        while (i < src.length && (isDigit(src[i]) || src[i] === '_')) i++;
      }
      if (src[i] === 'e' || src[i] === 'E') {
        const save = i;
        i++;
        if (src[i] === '+' || src[i] === '-') i++;
        if (isDigit(src[i] ?? '')) {
          isFloat = true;
          while (i < src.length && isDigit(src[i])) i++;
        } else {
          i = save;
        }
      }
      if (isIdStart(src[i] ?? '')) fail(`Unexpected '${src[i]}' in a number`, i);
      const text = src.slice(start, i).replace(/_/g, '');
      if (isFloat) {
        tok('float', Number(text));
      } else {
        const v = BigInt(text);
        // 2147483648 is allowed so that -2147483648 can be written; the checker rejects it otherwise
        if (v > 2147483648n) fail('This number does not fit in an int (32 bits)', start, i - start);
        tok('int', Number(v));
      }
      continue;
    }

    if (isIdStart(c)) {
      while (i < src.length && isId(src[i])) i++;
      const word = src.slice(start, i);
      tok(KEYWORDS.has(word) ? 'keyword' : 'ident', word);
      continue;
    }

    if (c === '"') {
      i++;
      let s = '';
      for (;;) {
        if (i >= src.length || src[i] === '\n') fail('This string is never closed: add "', start, i - start);
        const d = src[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d === '\\') {
          const e = src[i + 1];
          const map = { n: '\n', t: '\t', '"': '"', '\\': '\\', 0: '\0' };
          if (!(e in map)) fail(`Unknown escape '\\${e ?? ''}' (use \\n, \\t, \\", \\\\ or \\0)`, i, 2);
          s += map[e];
          i += 2;
          continue;
        }
        if (d.charCodeAt(0) > 0x7e || d.charCodeAt(0) < 0x20) fail('Strings may only hold printable ASCII characters', i);
        s += d;
        i++;
      }
      tok('string', s);
      continue;
    }

    const p = PUNCT.find(op => src.startsWith(op, i));
    if (p) {
      i += p.length;
      tok('punct', p);
      continue;
    }
    fail(`Unexpected character '${c}'`, i);
  }
  tokens.push({ type: 'eof', value: null, text: '', ...at(i, 0) });
  return tokens;
}
