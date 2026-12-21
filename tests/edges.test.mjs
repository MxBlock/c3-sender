// Contour mode (web/js/laser-edges.js): picture -> lines -> laser frame.
//   node tests/edges.test.mjs
import assert from "node:assert/strict";
import { traceContours, buildPath, otsu } from "../web/js/laser-edges.js";
import { LaserOut } from "../web/js/laser.js";

const W = 192, H = 144;
// grey picture from a predicate: inside -> fg, outside -> bg
function picture(inside, fg = 1, bg = 0) {
  const g = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = inside(x, y) ? fg : bg;
  return g;
}
const disk = (cx, cy, r) => (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
const k = 2 / (W - 1);   // pixel -> unit

// a white disk on black: one closed line, round, where the disk is
{
  const lines = traceContours(picture(disk(96, 72, 40)), W, H);
  assert.equal(lines.length, 1);
  const l = lines[0];
  assert.ok(l.closed);
  const p = l.pts;
  assert.equal(p[0], p.at(-2)); assert.equal(p[1], p.at(-1));
  let rmin = Infinity, rmax = 0;
  for (let i = 0; i < p.length; i += 2) { const r = Math.hypot(p[i] - (96 - 95.5) * k, p[i + 1] + (72 - 71.5) * k) / k; rmin = Math.min(rmin, r); rmax = Math.max(rmax, r); }
  assert.ok(rmin > 38 && rmax < 42, `radius ${rmin.toFixed(1)}..${rmax.toFixed(1)}`);
  assert.ok(Math.abs(l.len / k - 2 * Math.PI * 40) < 12, "length ~ circumference");
  assert.ok(p.length / 2 < 120, "simplified: " + p.length / 2 + " points");
}

// Bad Apple style: a black figure on white, and a white one on black give the same outline
{
  const figure = (x, y) => disk(70, 60, 25)(x, y) || (x > 60 && x < 80 && y > 80 && y < 130) || disk(140, 90, 18)(x, y);
  const a = traceContours(picture(figure, 0, 1), W, H), b = traceContours(picture(figure, 1, 0), W, H);
  assert.equal(a.length, 2, "two separate figures");
  assert.equal(b.length, 2);
  assert.ok(Math.abs(a[0].len - b[0].len) < 0.01 * a[0].len, "same outline (within 1 %)");
}

// flat picture, a soft fade: nothing to draw; specks are dropped
{
  assert.equal(traceContours(new Float32Array(W * H).fill(0.5), W, H).length, 0);
  // the threshold follows the frame before gently
  const t1 = traceContours(picture(disk(96, 72, 40), 0.8, 0.1), W, H).threshold;
  const t2 = traceContours(picture(disk(96, 72, 40), 0.85, 0.18), W, H, { prev: t1 }).threshold;
  const t2raw = traceContours(picture(disk(96, 72, 40), 0.85, 0.18), W, H).threshold;
  assert.ok(Math.abs(t2 - t1) < Math.abs(t2raw - t1) * 0.5, "smoothed threshold");
  assert.equal(otsu(new Float32Array(1000).fill(0.2)), null);
  const specks = traceContours(picture((x, y) => (x % 37 === 0 && y % 29 === 0) || disk(96, 72, 30)(x, y)), W, H);
  assert.equal(specks.length, 1, "single-pixel specks are noise");
}

// a figure cut by the picture edge: an open line
{
  const lines = traceContours(picture(disk(0, 72, 40)), W, H);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].closed, false);
}

// buildPath: one cycle, played in a loop: every line reached dark, small lit
// steps, also across the wrap (end -> start)
function check(path, label) {
  const N = path.n;
  assert.equal(path.xy.length, 2 * N); assert.equal(path.lit.length, N);
  let maxLit = 0, maxDark = 0, lit = 0;
  for (let j = 1; j <= N; j++) {
    const i = j % N, h = j - 1;
    const d = Math.hypot(path.xy[2 * i] - path.xy[2 * h], path.xy[2 * i + 1] - path.xy[2 * h + 1]);
    if (path.lit[i] && path.lit[h]) maxLit = Math.max(maxLit, d); else maxDark = Math.max(maxDark, d);
    lit += path.lit[i];
  }
  // board jump guard: a lit step of 4096 DAC units (0.125 at full size) gets blanked
  assert.ok(maxLit < 0.06, `${label}: max lit step ${maxLit.toFixed(3)}`);
  assert.ok(maxDark <= 0.1 + 1e-6, `${label}: max dark step ${maxDark.toFixed(3)}`);
  return { lit, maxLit };
}
{
  const figure = (x, y) => disk(50, 50, 30)(x, y) || disk(150, 100, 25)(x, y) || (x > 90 && x < 110 && y > 20 && y < 60);
  const lines = traceContours(picture(figure), W, H);
  assert.equal(lines.length, 3);
  const path = buildPath(lines, 1000, -1, -1);
  assert.equal(path.lines, 3);
  assert.ok(path.n < 1000, "a simple picture is a short cycle: " + path.n);
  const { lit, maxLit } = check(path, "3 figures");
  assert.ok(lit > 0.8 * path.n, "mostly lit: " + lit);
  assert.ok(maxLit < 0.021, "fixed spacing " + maxLit.toFixed(3));
  // the line nearest to (-1, -1) comes first; entry is where its settle begins
  assert.ok(path.x < -0.4 && path.y < 0.2, "starts at the left disk, near (-1, -1): " + path.x.toFixed(2) + "," + path.y.toFixed(2));
  assert.equal(path.lit[path.entry], 0);
  assert.equal(path.xy[2 * path.entry], path.x);
  // the same lines from its own start again: the same picture (steady)
  const again = buildPath(lines, 1000, path.x, path.y);
  assert.deepEqual(Array.from(again.xy), Array.from(path.xy));

  // one closed outline: a loop without any blanking
  const ring = buildPath(traceContours(picture(disk(96, 72, 40)), W, H), 2000, 0, 0);
  assert.ok(ring.lit.every((v) => v === 1), "a single closed line is never blanked");
  check(ring, "ring");

  // many lines, few points: spacing stretched, the small ones go
  const many = traceContours(picture((x, y) => ((Math.floor(x / 12) + Math.floor(y / 12)) % 2 === 0) && x % 12 > 1 && y % 12 > 1), W, H);
  assert.ok(many.length >= 60, "lots of squares: " + many.length);
  const tight = buildPath(many, 600, 0, 0);
  assert.ok(tight.lines < many.length && tight.lines > 0, `dropped to ${tight.lines}`);
  assert.equal(tight.n, 600);
  check(tight, "tight");

  // nothing: dark, standing still
  const none = buildPath([], 500, 0.3, -0.2);
  assert.ok(none.lit.every((v) => v === 0));
  assert.ok(none.xy.every((v, i) => v === Math.fround(i % 2 ? -0.2 : 0.3)));
}

// LaserOut in the contour mode: one second of audio -> pps points, the picture
// lit, no lit step the board would blank, within the size
{
  const sent = [];
  const lines = traceContours(picture((x, y) => disk(60, 72, 35)(x, y) || disk(140, 60, 25)(x, y)), W, H);
  const laser = new LaserOut({ send: (p) => { sent.push(p); return true; }, storage: { get: (k, f) => f, set() {} }, edges: () => lines });
  Object.assign(laser.cfg, { mode: "edges", pps: 30000, size: 1, leadMs: 0, color: "#ff0000", bright: 1 });
  laser.start();
  const sr = 48000, block = 128;
  for (let n = 0; n < sr; n += block) laser.push(new Float32Array(block), new Float32Array(block), sr);  // silence: the picture stays
  laser.stop();
  const pts = [];
  for (const p of sent) if (p[1] === 2) for (let i = 0; i < p[2]; i++) {
    const dv = new DataView(p.buffer, p.byteOffset + 3 + 7 * i);
    pts.push({ x: dv.getInt16(0, true), y: dv.getInt16(2, true), lit: p[3 + 7 * i + 4] > 0 });
  }
  assert.ok(Math.abs(pts.length - 30000) <= 1, "points " + pts.length);
  let maxLit = 0, lit = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].lit) lit++;
    if (pts[i].lit && pts[i - 1].lit) maxLit = Math.max(maxLit, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  console.log("edges mode:", { points: pts.length, lit, maxLitStep: Math.round(maxLit) });
  // the same picture again and again, at well over 40 Hz, unchanged
  const N = laser.path.n;
  console.log("  cycle", N, "points =", (30000 / N).toFixed(0), "Hz, cycles", laser.cycles);
  assert.ok(N < 30000 / 40 && laser.cycles > 40);
  for (let i = 5000; i < 5000 + N; i++) assert.deepEqual(pts[i], pts[i + N], "steady at " + i);
  assert.ok(lit > 25000, "lit even in silence: " + lit);
  assert.ok(maxLit < 4096 * 0.5, "max lit step " + maxLit);
  assert.ok(pts.every((q) => Math.abs(q.x) <= 32767 && Math.abs(q.y) <= 32767));
}

// speed: a busy picture is traced in a few ms
{
  const busy = picture((x, y) => Math.sin(x / 7) * Math.cos(y / 5) + Math.sin((x + y) / 11) > 0.3);
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) traceContours(busy, W, H);
  const ms = (performance.now() - t0) / 20;
  const t1 = performance.now();
  const lines = traceContours(busy, W, H);
  for (let i = 0; i < 20; i++) buildPath(lines, 1000, 0, 0);
  const msPath = (performance.now() - t1) / 20;
  console.log(`trace ${ms.toFixed(1)} ms, path ${msPath.toFixed(1)} ms per frame (${lines.length} lines)`);
  assert.ok(ms < 15 && msPath < 10);
}
console.log("edges tests ok");
