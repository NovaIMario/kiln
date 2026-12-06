# kiln

[![Test, fuzz and deploy](https://github.com/NovaIMario/kiln/actions/workflows/pages.yml/badge.svg)](https://github.com/NovaIMario/kiln/actions/workflows/pages.yml)

A small statically typed language and a compiler from it to WebAssembly, written from scratch in plain JavaScript: lexer, parser, type checker, code generator and binary encoder, with no dependencies and no build step. It runs in the browser, in a playground that recompiles as you type and shows which WebAssembly instructions each line of the source became.

**[Open the playground](https://novaimario.github.io/kiln/)**

![The playground: Fibonacci compiled to WebAssembly and timed against the reference interpreter](docs/hero.png)

```rust
fn fib(n: int) -> int {
  if n < 2 {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}

fn main() {
  print("fib(30) =", fib(30));
}
```

## How it works

| Stage | File | What it does |
|---|---|---|
| Lexer | [`js/lexer.js`](js/lexer.js) | Text to tokens. Every token keeps its line, column and offset, so any later error can point at the exact characters. |
| Parser | [`js/parser.js`](js/parser.js) | Recursive descent for statements, precedence climbing (Pratt) for operators. |
| Type checker | [`js/check.js`](js/check.js) | Resolves every name to a numbered local, types every expression, and explains mistakes in plain English, suggesting the name you probably meant (by optimal string alignment distance). |
| Code generator | [`js/codegen.js`](js/codegen.js) | The tree to stack-machine instructions with structured control flow (`block`, `loop`, `if`, `br`, `br_if`), and an optional optimizer. |
| Assembler | [`js/wasm.js`](js/wasm.js) | Encodes the module byte by byte: LEB128 integers, the type, import, function, memory, global, export, code and data sections, and a custom `name` section so stack traces and debuggers show Kiln's own names. |
| Text printer | [`js/wat.js`](js/wat.js) | The same module in the WebAssembly text format, every line tagged with the source position it came from. |
| Interpreter | [`js/interp.js`](js/interp.js) | A tree-walking reference implementation that aims to be obviously right rather than fast. |
| Runtime | [`js/runtime.js`](js/runtime.js) | What the two share: wrapping int arithmetic, float formatting, the heap layout, and run-time errors and their messages. |
| Fuzzer | [`js/fuzz.js`](js/fuzz.js) | Random well-typed programs, a three-way differential check, and a reducer. |
| Playground | [`index.html`](index.html), [`js/app.js`](js/app.js), [`js/editor.js`](js/editor.js), [`js/worker.js`](js/worker.js) | A dependency-free editor with highlighting, and a Web Worker that runs the programs, so an endless loop can always be stopped. |

The compiler, interpreter and runtime together are about 2,400 lines.

**Run-time errors point at the source.** Every operation that can fail is checked explicitly: int division, array indexes, array allocation and `putc`. Each check passes a site number to a `trap` import, and the host maps it back to a line and column. So a WebAssembly trap becomes "Index 5 is out of bounds for an array of length 3, at line 12, column 9", and the editor underlines the expression.

![The WebAssembly tab: the cursor is on line 11, and the 32 lines of WebAssembly it became are highlighted, including the division-by-zero check](docs/wat.png)

**The optimizer** (untick *Optimize* in the playground to compare):

- Folds constant expressions, using the same arithmetic as the interpreter. A division that would fail is left for run time, where it has to fail.
- Drops the division checks when the divisor is a constant other than 0 (and, for `/`, other than -1).
- Drops the bounds check on `a[i]` inside `for i in k..len(a)` when `k` is a constant of at least 0 and the loop never assigns to `a`. Arrays never change length, and a loop variable can't be assigned.
- Skips zero-filling new arrays: the heap only grows, so fresh memory is already zero.
- Removes statements after a `return`, `break` or `continue`.

On the Quicksort example, that takes the module from 1,617 bytes and 608 instructions down to 1,436 bytes and 520.

## Tested against itself

Kiln's meaning is written down twice: once in the compiler, and once in the interpreter. The fuzzer writes random well-typed programs and runs each one three ways: interpreted, compiled, and compiled with optimizations. The programs have nested loops, arrays of arrays, function calls, shadowed names, integer overflow, division by zero, out-of-bounds indexes and running out of memory. All three runs must print the same characters, and a run-time error must be the same error at the same position. The interpreter even mirrors the heap byte for byte, so running out of memory happens at the same allocation. A failing program is cut down, by deleting lines and blocks, to a small one that still fails.

- **Every push** runs the 30 tests. Among them are 300 fuzz programs, and every example run three ways and checked against known answers: 78,498 primes below a million, 724 ways to place 10 queens, and the n-body benchmark's published energies to nine places.
- **Every night**, CI runs 20,000 programs that no earlier run has tried, and a failure's summary shows the smallest program that still fails.

What it caught:

1. **An empty string hid the next one.** `""` has length zero, so it starts at the same address as the next string literal, and the host cached decoded strings by address alone. After printing `""`, the next string at that address printed as nothing too. Found on the fuzzer's first run.
2. **`-0.0` came out as `0.0`.** The optimizer skips storing zeros into a fresh array, and tested for zero with `===`. But in JavaScript `-0 === 0`, and the bits of `-0.0` are not all zero. Found at seed 6,548, the first time it ran 20,000 programs.
3. **The fuzzer itself.** The generator sometimes shadowed a loop variable with a `let` of another type and kept using it as an index, producing programs the checker rightly rejected. A test now checks that the first 5,000 generated programs all type-check.

Both compiler bugs are now regression tests.

## Speed

Running `main()` only, not counting compilation (`node scripts/bench.mjs 7`, Node 26 on a Windows laptop). Your numbers will differ: the playground's *Compare* button measures them in your browser.

| Example | WebAssembly | Interpreter | Speed-up |
|---|---:|---:|---:|
| Fibonacci (2.7 million calls) | 10.8 ms | 615 ms | 57× |
| Prime sieve to a million | 6.5 ms | 547 ms | 84× |
| Mandelbrot | 1.5 ms | 159 ms | 105× |
| N queens, n = 1 to 10 | 5.2 ms | 208 ms | 40× |
| Quicksort, 200,000 ints | 35.0 ms | 1,267 ms | 36× |
| Collatz below 10,000 | 3.5 ms | 402 ms | 114× |
| N-body, 50,000 steps | 7.5 ms | 1,322 ms | 176× |

## Running it

```sh
npm test                              # node --test: 30 tests, about 7 seconds
node scripts/fuzz.mjs --seeds 20000   # differential fuzzing; --today picks fresh seeds
node scripts/bench.mjs                # the table above
```

It needs Node 24 or later. The playground is static files, but module workers don't load from `file://`, so serve the folder: `python -m http.server`, then open <http://localhost:8000>.

## The language

- `int` is 32-bit two's complement, and arithmetic wraps around. `float` is a 64-bit IEEE double, and the two never mix silently: convert with `as`. `bool` is `true` or `false`.
- `[T]` is an array of `T`, with a fixed length, every index checked, passed by reference. Write `[1, 2, 3]` or `[v; n]`, which evaluates `v` once per element.
- `let` (or `let mut`), `if` / `else`, `while`, `for i in a..b`, `break`, `continue`, `return`, and functions with typed parameters.
- Built-ins: `print`, `putc`, `len`, `sqrt`, `abs`, `min`, `max`.

The playground has the full reference.

**What it leaves out**, on purpose: strings are only literals inside `print`, and there are no structs, closures or generics. Arrays are never freed: a bump allocator hands out a heap of at most 256 MiB, and running out is a run-time error like any other.

## References

- [WebAssembly Core Specification](https://webassembly.github.io/spec/core/)
- Vaughan Pratt, "Top Down Operator Precedence", POPL 1973
- William McKeeman, "Differential Testing for Software", *Digital Technical Journal*, 1998
- Xuejun Yang, Yang Chen, Eric Eide and John Regehr, "Finding and Understanding Bugs in C Compilers" (Csmith), PLDI 2011
- Andreas Zeller and Ralf Hildebrandt, "Simplifying and Isolating Failure-Inducing Input", *IEEE Transactions on Software Engineering*, 2002
- [The Computer Language Benchmarks Game: n-body](https://benchmarksgame-team.pages.debian.net/benchmarksgame/description/nbody.html)
