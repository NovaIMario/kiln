// The parser: tokens to a syntax tree. Statements are parsed by recursive descent and expressions by
// precedence climbing (Pratt 1973): each binary operator has a binding power, and an operand
// keeps absorbing operators that bind tighter than the one that started it.

import { lex, KilnError } from './lexer.js';

/** Binding power of each binary operator; higher binds tighter. All are left-associative. */
export const PREC = {
  '||': 1,
  '&&': 2,
  '==': 3, '!=': 3,
  '<': 4, '<=': 4, '>': 4, '>=': 4,
  '|': 5,
  '^': 6,
  '&': 7,
  '<<': 8, '>>': 8,
  '+': 9, '-': 9,
  '*': 10, '/': 10, '%': 10,
  as: 11, // x as float; unary operators bind tighter still: -x as float is (-x) as float
};

const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const TYPE_NAMES = new Set(['int', 'float', 'bool']);

/** The span from the start of a to the end of b. */
export function span(a, b) {
  return { line: a.line, col: a.col, offset: a.offset, len: b.offset + b.len - a.offset };
}

export function parse(src) {
  const toks = lex(src);
  let pos = 0;
  const peek = (k = 0) => toks[Math.min(pos + k, toks.length - 1)];
  const next = () => toks[pos++];
  const is = (value, k = 0) => {
    const t = peek(k);
    return (t.type === 'punct' || t.type === 'keyword') && t.value === value;
  };
  const describe = t => (t.type === 'eof' ? 'the end of the file' : t.type === 'string' ? 'a string' : `'${t.text}'`);
  const fail = (msg, at) => {
    throw new KilnError(msg, at);
  };
  /** Consume the expected token, or explain what was expected and where. */
  const expect = (value, what = `'${value}'`) => {
    if (is(value)) return next();
    const t = peek();
    const prev = toks[pos - 1];
    // a missing ';' at the end of a line is best reported at the end of that line
    if (prev && t.line > prev.line) fail(`Expected ${what} after ${describe(prev)}`, { line: prev.line, col: prev.col + prev.len, offset: prev.offset + prev.len, len: 1 });
    return fail(`Expected ${what}, found ${describe(t)}`, t);
  };
  const ident = what => {
    const t = peek();
    if (t.type !== 'ident') fail(`Expected ${what}, found ${describe(t)}`, t);
    return next();
  };

  // ---------- types ----------

  function parseType() {
    const t = peek();
    if (is('[')) {
      next();
      const elem = parseType();
      const close = expect(']', "']' to close the array type");
      return { kind: 'Type', name: 'array', elem, at: span(t, close) };
    }
    if (t.type === 'ident' && TYPE_NAMES.has(t.value)) {
      next();
      return { kind: 'Type', name: t.value, at: t };
    }
    return fail(`Expected a type (int, float, bool or [type]), found ${describe(t)}`, t);
  }

  // ---------- expressions ----------

  function parseExpr(minPrec = 0) {
    let left = parseUnary();
    for (;;) {
      const t = peek();
      const op = (t.type === 'punct' || t.type === 'keyword') ? t.value : null;
      const prec = op !== null ? PREC[op] : undefined;
      if (prec === undefined || prec <= minPrec) return left;
      next();
      if (op === 'as') {
        const to = parseType();
        left = { kind: 'Cast', expr: left, to, at: span(left.at, to.at) };
        continue;
      }
      const right = parseExpr(prec);
      left = { kind: 'Binary', op, left, right, opAt: t, at: span(left.at, right.at) };
    }
  }

  function parseUnary() {
    const t = peek();
    if (is('-') || is('!') || is('~')) {
      next();
      // fold -<literal> so that -2147483648, the smallest int, can be written
      const lit = peek();
      if (t.value === '-' && (lit.type === 'int' || lit.type === 'float') && !(is('[', 1) || is('(', 1))) {
        next();
        const at = span(t, lit);
        if (lit.type === 'int') return { kind: 'Int', value: -lit.value | 0, at, big: false };
        return { kind: 'Float', value: -lit.value, at };
      }
      const expr = parseUnary();
      return { kind: 'Unary', op: t.value, expr, at: span(t, expr.at) };
    }
    return parsePostfix(parsePrimary());
  }

  function parsePostfix(e) {
    for (;;) {
      if (is('(')) {
        if (e.kind !== 'Var') fail('Only a function name can be called', e.at);
        next();
        const args = [];
        while (!is(')')) {
          args.push(parseExpr());
          if (!is(')')) expect(',', "',' or ')' in the argument list");
        }
        const close = next();
        e = { kind: 'Call', name: e.name, nameAt: e.at, args, at: span(e.at, close) };
      } else if (is('[')) {
        next();
        const index = parseExpr();
        const close = expect(']', "']' to close the index");
        e = { kind: 'Index', array: e, index, at: span(e.at, close) };
      } else {
        return e;
      }
    }
  }

  function parsePrimary() {
    const t = peek();
    switch (t.type) {
      case 'int':
        next();
        return { kind: 'Int', value: t.value | 0, at: t, big: t.value === 2147483648 };
      case 'float':
        next();
        return { kind: 'Float', value: t.value, at: t };
      case 'string':
        next();
        return { kind: 'Str', value: t.value, at: t };
      case 'ident':
        next();
        return { kind: 'Var', name: t.value, at: t };
      default:
        break;
    }
    if (is('true') || is('false')) {
      next();
      return { kind: 'Bool', value: t.value === 'true', at: t };
    }
    if (is('(')) {
      next();
      const e = parseExpr();
      expect(')', "')' to close the parenthesis");
      return e;
    }
    if (is('[')) {
      next();
      if (is(']')) fail('An empty array needs a length and a value: write [0; 0]', span(t, peek()));
      const first = parseExpr();
      if (is(';')) {
        next();
        const count = parseExpr();
        const close = expect(']', "']' to close the array");
        return { kind: 'ArrayRep', value: first, count, at: span(t, close) };
      }
      const elems = [first];
      while (is(',')) {
        next();
        if (is(']')) break; // a trailing comma
        elems.push(parseExpr());
      }
      const close = expect(']', "',' or ']' in the array");
      return { kind: 'ArrayLit', elems, at: span(t, close) };
    }
    if (is('if')) fail("'if' is a statement in Kiln, not an expression", t);
    return fail(`Expected an expression, found ${describe(t)}`, t);
  }

  // ---------- statements ----------

  function parseBlock() {
    const open = expect('{', "'{' to start a block");
    const stmts = [];
    while (!is('}')) {
      if (peek().type === 'eof') fail("This block is never closed: add '}'", open);
      stmts.push(parseStmt());
    }
    const close = next();
    return { kind: 'Block', stmts, at: span(open, close), close };
  }

  function parseIf() {
    const t = next();
    const cond = parseExpr();
    const then = parseBlock();
    let otherwise = null;
    if (is('else')) {
      next();
      otherwise = is('if') ? parseIf() : parseBlock();
    }
    return { kind: 'If', cond, then, else: otherwise, at: span(t, (otherwise ?? then).at) };
  }

  function parseStmt() {
    const t = peek();
    if (is('let')) {
      next();
      const mut = is('mut');
      if (mut) next();
      const name = ident('a variable name');
      let type = null;
      if (is(':')) {
        next();
        type = parseType();
      }
      expect('=', `'=' and a value for ${name.value}`);
      const init = parseExpr();
      const end = expect(';');
      return { kind: 'Let', name: name.value, nameAt: name, mut, type, init, at: span(t, end) };
    }
    if (is('if')) return parseIf();
    if (is('while')) {
      next();
      const cond = parseExpr();
      const body = parseBlock();
      return { kind: 'While', cond, body, at: span(t, body.at) };
    }
    if (is('for')) {
      next();
      const name = ident('a loop variable');
      expect('in', "'in'");
      const from = parseExpr();
      expect('..', "'..' between the start and the end of the range");
      const to = parseExpr();
      const body = parseBlock();
      return { kind: 'For', name: name.value, nameAt: name, from, to, body, at: span(t, body.at) };
    }
    if (is('break') || is('continue')) {
      next();
      const end = expect(';');
      return { kind: t.value === 'break' ? 'Break' : 'Continue', at: span(t, end) };
    }
    if (is('return')) {
      next();
      const value = is(';') ? null : parseExpr();
      const end = expect(';');
      return { kind: 'Return', value, at: span(t, end) };
    }
    if (is('{')) return parseBlock();
    if (is('fn')) fail('Functions can only be declared at the top level', t);

    const expr = parseExpr();
    const op = peek();
    if (op.type === 'punct' && ASSIGN.has(op.value)) {
      if (expr.kind !== 'Var' && expr.kind !== 'Index') fail('Only a variable or an array element can be assigned to', expr.at);
      next();
      const value = parseExpr();
      const end = expect(';');
      return { kind: 'Assign', target: expr, op: op.value, opAt: op, value, at: span(expr.at, end) };
    }
    const end = expect(';');
    return { kind: 'ExprStmt', expr, at: span(expr.at, end) };
  }

  function parseFn() {
    const t = expect('fn', "'fn' to start a function");
    const name = ident('a function name');
    expect('(', "'(' to start the parameters");
    const params = [];
    while (!is(')')) {
      const p = ident('a parameter name');
      expect(':', `':' and a type for parameter ${p.value}`);
      const type = parseType();
      params.push({ name: p.value, type, at: span(p, type.at) });
      if (!is(')')) expect(',', "',' or ')' in the parameter list");
    }
    next();
    let ret = null;
    if (is('->')) {
      next();
      ret = parseType();
    }
    const body = parseBlock();
    return { kind: 'Fn', name: name.value, nameAt: name, params, ret, body, at: span(t, body.at) };
  }

  const fns = [];
  while (peek().type !== 'eof') fns.push(parseFn());
  return { kind: 'Program', fns };
}
