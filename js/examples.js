// The playground's example programs. The tests run every one of them compiled (with and without
// optimizations) and interpreted, and check the outputs against known answers.

export const EXAMPLES = [
  {
    id: 'hello',
    title: 'Hello',
    source: `// Kiln is a small typed language that compiles to WebAssembly,
// right here in your browser. Press Run (or Ctrl+Enter). It recompiles
// as you type: open the WebAssembly tab and move the cursor around.

fn main() {
  print("Hello from WebAssembly!");

  let x = 7;          // an int: 32 bits, wraps around on overflow
  let y = 2.5;        // a float: 64-bit IEEE
  let ok = x > 5;     // a bool
  print("x =", x, "y =", y, "ok =", ok);

  // ints and floats never mix silently: convert with as
  print("x * y =", x as float * y);
  print("7 / 2 =", 7 / 2, "but 7.0 / 2.0 =", 7.0 / 2.0);

  // arrays have a fixed length, and every index is checked
  let squares = [0; 10];
  for i in 0..len(squares) {
    squares[i] = i * i;
  }
  print("squares[9] =", squares[9], "of", len(squares));

  // let mut makes a variable you can change
  let mut total = 0;
  for i in 1..101 {
    total += i;
  }
  print("1 + 2 + ... + 100 =", total);

  let biggest = 2147483647;
  print(biggest, "+ 1 =", biggest + 1);
}
`,
  },
  {
    id: 'fib',
    title: 'Fibonacci',
    source: `// Recursion, loops, and what an int does when it overflows.

fn fib(n: int) -> int {
  if n < 2 {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}

fn fib_loop(n: int) -> int {
  let mut a = 0;
  let mut b = 1;
  for i in 0..n {
    let next = a + b;
    a = b;
    b = next;
  }
  return a;
}

fn main() {
  // 2.7 million calls: press Compare to race WebAssembly
  // against the interpreter
  print("fib(30) =", fib(30));

  // fib(47) is 2971215073, more than an int can hold,
  // so it wraps around to a negative number
  for n in 44..49 {
    print("fib", n, "=", fib_loop(n));
  }
}
`,
  },
  {
    id: 'primes',
    title: 'Prime sieve',
    source: `// The sieve of Eratosthenes: cross out the multiples of every prime,
// up to a million.

fn main() {
  let n = 1000000;
  let composite = [false; n + 1];
  let mut count = 0;
  let mut largest = 0;
  for i in 2..n + 1 {
    if composite[i] {
      continue;
    }
    count += 1;
    largest = i;
    // start at i * i, but only if that fits in an int:
    // i * i overflows once i passes 46340
    if i <= n / i {
      let mut j = i * i;
      while j <= n {
        composite[j] = true;
        j += i;
      }
    }
  }
  print("There are", count, "primes up to", n);
  print("The largest is", largest);

  let mut shown = 0;
  let mut k = 2;
  while shown < 15 {
    if !composite[k] {
      print("  prime", shown + 1, "is", k);
      shown += 1;
    }
    k += 1;
  }
}
`,
  },
  {
    id: 'mandelbrot',
    title: 'Mandelbrot',
    source: `// The Mandelbrot set as text. Each character is one point c of the
// complex plane: repeat z = z * z + c from z = 0, and shade the point
// by how fast z escapes.

fn escape(cx: float, cy: float, limit: int) -> int {
  let mut x = 0.0;
  let mut y = 0.0;
  for i in 0..limit {
    let x2 = x * x;
    let y2 = y * y;
    if x2 + y2 > 4.0 {
      return i;
    }
    y = 2.0 * x * y + cy;
    x = x2 - y2 + cx;
  }
  return limit;
}

fn main() {
  let limit = 500;
  let steps = [2, 3, 4, 6, 9, 14, 25, 60, limit];
  let shades = [32, 46, 58, 45, 61, 43, 42, 35, 37, 64]; // " .:-=+*#%@"
  let width = 76;
  let height = 30;
  for row in 0..height {
    for col in 0..width {
      let cx = -2.15 + 2.75 * (col as float) / (width as float);
      let cy = -1.25 + 2.5 * (row as float) / (height as float);
      let n = escape(cx, cy, limit);
      let mut k = 0;
      while k < len(steps) && n >= steps[k] {
        k += 1;
      }
      putc(shades[k]);
    }
    putc(10);
  }
}
`,
  },
  {
    id: 'queens',
    title: 'N queens',
    source: `// How many ways can n queens share an n by n board without any two
// attacking each other? Backtracking, one row at a time, with arrays
// marking the columns and diagonals already in use.

fn place(row: int, n: int,
         cols: [bool], up: [bool], down: [bool]) -> int {
  if row == n {
    return 1;
  }
  let mut count = 0;
  for c in 0..n {
    let u = row + c;
    let d = row - c + n - 1;
    if !cols[c] && !up[u] && !down[d] {
      cols[c] = true;
      up[u] = true;
      down[d] = true;
      count += place(row + 1, n, cols, up, down);
      cols[c] = false;
      up[u] = false;
      down[d] = false;
    }
  }
  return count;
}

fn main() {
  for n in 1..11 {
    let diagonals = 2 * n - 1;
    let ways = place(0, n, [false; n], [false; diagonals],
                     [false; diagonals]);
    print(n, "queens:", ways);
  }
}
`,
  },
  {
    id: 'sort',
    title: 'Quicksort',
    source: `// Sort 200,000 pseudo-random ints with quicksort, then check the result.

fn sort(a: [int], lo: int, hi: int) {
  // sorts a[lo], ..., a[hi - 1]
  if hi - lo < 2 {
    return;
  }
  let pivot = a[lo + (hi - lo) / 2];
  let mut i = lo;
  let mut j = hi - 1;
  while i <= j {
    while a[i] < pivot {
      i += 1;
    }
    while a[j] > pivot {
      j -= 1;
    }
    if i <= j {
      let t = a[i];
      a[i] = a[j];
      a[j] = t;
      i += 1;
      j -= 1;
    }
  }
  sort(a, lo, j + 1);
  sort(a, i, hi);
}

fn main() {
  let n = 200000;
  let a = [0; n];
  // a linear congruential generator: the multiplication
  // wraps around, as intended
  let mut x = 12345;
  for i in 0..n {
    x = x * 1664525 + 1013904223;
    a[i] = x;
  }
  sort(a, 0, n);

  let mut sorted = true;
  for i in 1..n {
    if a[i - 1] > a[i] {
      sorted = false;
    }
  }
  print("sorted:", sorted);
  print("smallest:", a[0], "median:", a[n / 2], "largest:", a[n - 1]);
}
`,
  },
  {
    id: 'collatz',
    title: 'Collatz',
    source: `// Halve n if it is even, otherwise make it 3n + 1. Every start tried
// so far reaches 1. Which start below 10,000 takes the longest, and
// how high does it climb on the way?

fn main() {
  let limit = 10000;
  let mut best = 1;
  let mut best_steps = 0;
  let mut highest = 1;
  for start in 1..limit {
    let mut n = start;
    let mut steps = 0;
    while n != 1 {
      if n % 2 == 0 {
        n = n / 2;
      } else {
        if n > (2147483647 - 1) / 3 {
          print("3n + 1 would overflow an int at n =", n);
          return;
        }
        n = 3 * n + 1;
      }
      steps += 1;
      highest = max(highest, n);
    }
    if steps > best_steps {
      best = start;
      best_steps = steps;
    }
  }
  print("Longest below", limit, "is", best, "with", best_steps, "steps");
  print("The highest value reached on the way to 1:", highest);
}
`,
  },
  {
    id: 'life',
    title: 'Game of Life',
    source: `// Conway's Game of Life on a small torus: a glider crawls across.

fn step(g: [[bool]]) -> [[bool]] {
  let h = len(g);
  let w = len(g[0]);
  // [v; n] evaluates v once per row, so the rows are separate arrays
  let next = [[false; w]; h];
  for r in 0..h {
    for c in 0..w {
      let mut n = 0;
      for dr in -1..2 {
        for dc in -1..2 {
          let rr = (r + dr + h) % h;
          let cc = (c + dc + w) % w;
          if (dr != 0 || dc != 0) && g[rr][cc] {
            n += 1;
          }
        }
      }
      next[r][c] = n == 3 || (n == 2 && g[r][c]);
    }
  }
  return next;
}

fn show(g: [[bool]]) {
  for r in 0..len(g) {
    for c in 0..len(g[r]) {
      if g[r][c] {
        putc(35); // #
      } else {
        putc(46); // .
      }
    }
    putc(10);
  }
}

fn main() {
  let mut g = [[false; 16]; 8];
  g[0][1] = true;
  g[1][2] = true;
  g[2][0] = true;
  g[2][1] = true;
  g[2][2] = true;
  for gen in 0..5 {
    print("generation", gen);
    show(g);
    for k in 0..4 {
      g = step(g);
    }
  }
}
`,
  },
  {
    id: 'nbody',
    title: 'N-body',
    source: `// The n-body benchmark from the Computer Language Benchmarks Game:
// the Sun and the four gas giants, moved forward in time with a
// simple symplectic integrator. A test of float arithmetic: rounded
// to 9 places, the first two energies must be the benchmark's
// published -0.169075164 and -0.169087605.

fn energy(x: [float], y: [float], z: [float],
          vx: [float], vy: [float], vz: [float], m: [float]) -> float {
  let mut e = 0.0;
  for i in 0..len(m) {
    e += 0.5 * m[i] * (vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i]);
    for j in i + 1..len(m) {
      let dx = x[i] - x[j];
      let dy = y[i] - y[j];
      let dz = z[i] - z[j];
      e -= m[i] * m[j] / sqrt(dx * dx + dy * dy + dz * dz);
    }
  }
  return e;
}

fn advance(x: [float], y: [float], z: [float],
           vx: [float], vy: [float], vz: [float], m: [float],
           dt: float) {
  let n = len(m);
  for i in 0..n {
    for j in i + 1..n {
      let dx = x[i] - x[j];
      let dy = y[i] - y[j];
      let dz = z[i] - z[j];
      let d2 = dx * dx + dy * dy + dz * dz;
      let mag = dt / (d2 * sqrt(d2));
      vx[i] -= dx * m[j] * mag;
      vy[i] -= dy * m[j] * mag;
      vz[i] -= dz * m[j] * mag;
      vx[j] += dx * m[i] * mag;
      vy[j] += dy * m[i] * mag;
      vz[j] += dz * m[i] * mag;
    }
  }
  for i in 0..n {
    x[i] += dt * vx[i];
    y[i] += dt * vy[i];
    z[i] += dt * vz[i];
  }
}

fn main() {
  let pi = 3.141592653589793;
  let solar_mass = 4.0 * pi * pi;
  let year = 365.24;
  // each body: position in AU, velocity in AU per day, mass in Suns
  let bodies = [
    [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0],
    [4.84143144246472090e+00, -1.16032004402742839e+00,
     -1.03622044471123109e-01, 1.66007664274403694e-03,
     7.69901118419740425e-03, -6.90460016972063023e-05,
     9.54791938424326609e-04],
    [8.34336671824457987e+00, 4.12479856412430479e+00,
     -4.03523417114321381e-01, -2.76742510726862411e-03,
     4.99852801234917238e-03, 2.30417297573763929e-05,
     2.85885980666130812e-04],
    [1.28943695621391310e+01, -1.51111514016986312e+01,
     -2.23307578892655734e-01, 2.96460137564761618e-03,
     2.37847173959480950e-03, -2.96589568540237556e-05,
     4.36624404335156298e-05],
    [1.53796971148509165e+01, -2.59193146099879641e+01,
     1.79258772950371181e-01, 2.68067772490389322e-03,
     1.62824170038242295e-03, -9.51592254519715870e-05,
     5.15138902046611451e-05],
  ];
  let n = len(bodies);
  let x = [0.0; n];
  let y = [0.0; n];
  let z = [0.0; n];
  let vx = [0.0; n];
  let vy = [0.0; n];
  let vz = [0.0; n];
  let m = [0.0; n];
  for i in 0..n {
    let b = bodies[i];
    x[i] = b[0];
    y[i] = b[1];
    z[i] = b[2];
    vx[i] = b[3] * year;
    vy[i] = b[4] * year;
    vz[i] = b[5] * year;
    m[i] = b[6] * solar_mass;
  }

  // give the Sun the momentum that makes the system's total zero
  let mut px = 0.0;
  let mut py = 0.0;
  let mut pz = 0.0;
  for i in 0..n {
    px += vx[i] * m[i];
    py += vy[i] * m[i];
    pz += vz[i] * m[i];
  }
  vx[0] = -px / solar_mass;
  vy[0] = -py / solar_mass;
  vz[0] = -pz / solar_mass;

  print("energy at the start:", energy(x, y, z, vx, vy, vz, m));
  for step in 0..1000 {
    advance(x, y, z, vx, vy, vz, m, 0.01);
  }
  print("after 1,000 steps:", energy(x, y, z, vx, vy, vz, m));
  for step in 1000..50000 {
    advance(x, y, z, vx, vy, vz, m, 0.01);
  }
  print("after 50,000 steps:", energy(x, y, z, vx, vy, vz, m));
}
`,
  },
  {
    id: 'errors',
    title: 'Run-time errors',
    source: `// When something goes wrong at run time, the program stops with a
// message that points at the operation that failed. Every array
// index is checked, and so is every int division.

fn average(xs: [int]) -> int {
  let mut total = 0;
  for i in 0..len(xs) {
    total += xs[i];
  }
  // an empty array makes this divide by zero
  return total / len(xs);
}

fn main() {
  print("average of 3, 4, 8:", average([3, 4, 8]));
  print("average of nothing:", average([0; 0]));
  print("this line never runs");
}
`,
  },
];
