import test from 'node:test';
import assert from 'node:assert/strict';
import { lex } from '../js/lexer.js';
import { parse } from '../js/parser.js';
import { frontEnd, KilnError } from '../js/compile.js';

const wrap = body => `fn main() {\n${body}\n}`;

/** The error a program fails with: message, line and column. */
function error(src) {
  try {
    frontEnd(src);
  } catch (e) {
    if (!(e instanceof KilnError)) throw e;
    return { message: e.message, line: e.at.line, col: e.at.col, len: e.at.len, kind: e.kind };
  }
  return null;
}

test('the lexer reads numbers, names and operators, with positions', () => {
  const toks = lex('let x = 0xff + 1_000 * 2.5e3;\nx <<= 1..3');
  assert.deepEqual(toks.map(t => [t.type, t.value]), [
    ['keyword', 'let'], ['ident', 'x'], ['punct', '='], ['int', 255], ['punct', '+'], ['int', 1000],
    ['punct', '*'], ['float', 2500], ['punct', ';'], ['ident', 'x'], ['punct', '<<='], ['int', 1],
    ['punct', '..'], ['int', 3], ['eof', null],
  ]);
  const shift = toks[10];
  assert.deepEqual([shift.line, shift.col, shift.len], [2, 3, 3]);
  assert.equal(lex('0xffffffff')[0].value, -1); // hex gives the bit pattern
  assert.equal(lex('0x80000000')[0].value, -2147483648);
  assert.equal(lex('2e-3')[0].value, 0.002);
  assert.equal(lex('/* a\ncomment */ 5')[0].line, 2);
});

test('the lexer explains what is wrong, and where', () => {
  assert.deepEqual(error('fn main() { print("hi); }'), { message: 'This string is never closed: add "', line: 1, col: 19, len: 7, kind: 'syntax' });
  assert.match(error(wrap('print("\\q");')).message, /Unknown escape '\\q'/);
  assert.match(error(wrap('let x = 3 # 4;')).message, /Unexpected character '#'/);
  assert.match(error(wrap('let x = 4294967296;')).message, /does not fit in an int/);
  assert.match(error(wrap('let x = 12abc;')).message, /Unexpected 'a' in a number/);
  assert.match(error('/* never closed').message, /never closed/);
});

test('operators bind by precedence, and all are left-associative', () => {
  const p = parse(wrap('let x = 1 + 2 * 3 - 4 << 1 == 6 && !y || z;'));
  const e = p.fns[0].body.stmts[0].init;
  const show = n => {
    switch (n.kind) {
      case 'Binary': return `(${show(n.left)} ${n.op} ${show(n.right)})`;
      case 'Unary': return `${n.op}${show(n.expr)}`;
      case 'Int': return String(n.value);
      case 'Var': return n.name;
      case 'Cast': return `(${show(n.expr)} as ${n.to.name})`;
      default: return n.kind;
    }
  };
  assert.equal(show(e), '(((((1 + (2 * 3)) - 4) << 1) == 6) && !y) || z)'.replace(/^/, '('));
  const cast = parse(wrap('let y = -x as float * 2.0;')).fns[0].body.stmts[0].init;
  assert.equal(cast.kind, 'Binary');
  assert.equal(show(cast.left), '(-x as float)');
});

test('-2147483648 can be written; 2147483648 alone cannot', () => {
  assert.equal(error(wrap('let x = -2147483648; print(x);')), null);
  assert.match(error(wrap('let x = 2147483648;')).message, /too big for an int/);
  assert.match(error(wrap('let x = -(2147483648);')).message, /too big for an int/);
});

test('a missing semicolon is reported at the end of its line', () => {
  assert.deepEqual(error('fn main() {\n  let x = 5\n  print(x);\n}'), { message: "Expected ';' after '5'", line: 2, col: 12, len: 1, kind: 'syntax' });
  assert.match(error(wrap('let x = if y { 1 } else { 2 };')).message, /'if' is a statement/);
  assert.match(error(wrap('let a = [];')).message, /\[0; 0\]/);
  assert.match(error('fn main() {\n  print(1);\n').message, /never closed/);
});

test('the type checker explains mistakes in plain words', () => {
  const cases = [
    ['let x = 1 + 2.0;', /Can't add an int and a float: convert one with as float/],
    ['let x = 5; x = 6;', /x can't be changed: declare it with let mut x/],
    ['let count = 1; print(cuont);', /There is no variable called cuont. Did you mean count\?/],
    ['let x = 1; if x { }', /must be a bool, not an int: compare it, as in x != 0/],
    ['break;', /break only works inside a loop/],
    ['let a = [1, 2.0];', /same type/],
    ['let a = [1, 2]; let b = a == a;', /Arrays can't be compared/],
    ['let x: float = 1;', /x is declared as float, but its value is an int/],
    ['print(sqrt(2));', /sqrt takes sqrt\(float\), not sqrt\(int\)/],
    ['let x = 1 % 2.0;', /% doesn't work on an int and a float|Can't take the remainder of an int and a float/],
    ['5 == 5;', /Did you mean = \?/],
    ['let s = "text";', /Strings can only be printed/],
    ['let x = 1.5; x += 1;', /x can't be changed/],
    ['let mut x = 1.5; x += 1;', /Can't add a float and an int/],
    ['let mut x = 1; x /= 2.0;', /Can't divide an int and a float/],
    ['let x = true as float;', /Can't convert a bool to a float/],
  ];
  for (const [body, re] of cases) assert.match(error(wrap(body))?.message ?? 'no error', re, body);
});

test('functions are checked: arity, argument types, returns', () => {
  assert.match(error('fn f(a: int) -> int { return a; }\nfn main() { f(1, 2); }').message, /f takes 1 argument, but this call passes 2/);
  assert.match(error('fn f(a: int) -> int { return a; }\nfn main() { f(1.0); }').message, /Argument a of f is an int, not a float/);
  assert.match(error('fn f(a: int) -> int { if a > 0 { return 1; } }\nfn main() { }').message, /can reach its end without a return/);
  assert.equal(error('fn f(a: int) -> int { if a > 0 { return 1; } else { return 2; } }\nfn main() { print(f(1)); }'), null);
  assert.equal(error('fn f() -> int { while true { return 1; } }\nfn main() { print(f()); }'), null);
  assert.match(error('fn f() -> int { while true { break; } }\nfn main() { }').message, /without a return/);
  assert.match(error('fn f() { }\nfn main() { let x = f(); }').message, /f returns nothing/);
  assert.match(error('fn main() { }\nfn main() { }').message, /already a function called main, on line 1/);
  assert.match(error('fn helper() { }').message, /needs a main function/);
  assert.match(error('fn main() { fbi(3); }\nfn fib(n: int) -> int { return n; }').message, /no function called fbi. Did you mean fib\?/);
  assert.match(error('fn print() { }\nfn main() { }').message, /built-in/);
});

test('scopes: blocks end lets, and a let may shadow an outer name', () => {
  assert.equal(error(wrap('let x = 1; { let x = 2.5; print(x); } print(x + 1);')), null);
  assert.match(error(wrap('{ let y = 1; } print(y);')).message, /no variable called y/);
  assert.equal(error(wrap('let x = 1; let x = x + 1; print(x);')), null);
  assert.match(error(wrap('for i in 0..3 { i = 2; }')).message, /i can't be changed/);
});
