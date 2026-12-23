# kiln: notes for Claude

A small typed language, compiled to WebAssembly by a compiler written from scratch in JavaScript. Live: https://novaimario.github.io/kiln/

## Commands
| Do | Command |
|---|---|
| test | `npm test` |
| random programs against the interpreter | `node scripts/fuzz.mjs --seeds 20000` |
| speed table | `node scripts/bench.mjs` |
| run it locally | `python -m http.server 8000` |

## Where to start reading
- `README.md`, "How it works" and "The language".

## Going live
Push to `main`: GitHub Actions runs the tests, then publishes the site to GitHub Pages. Each night it also fuzzes 20,000 new programs.

## Watch out
- Plain ES modules with no build step and no dependencies. They don't load from `file://`: use a local server, and
  reload without the cache (Ctrl+Shift+R) after an edit.
- Needs Node 24 or newer.
- Example programs changed? Update the known answers in `test/run.test.js`.
- A fuzz failure is a real bug in the compiler or the interpreter.
- Keep the numbers in `README.md` true: measure again when you change what they describe.
- Never commit keys, passwords or `.env` files.
