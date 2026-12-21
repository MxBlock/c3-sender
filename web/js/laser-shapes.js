// Laser display modes besides plain XY: one frame at a time is built from the
// latest audio (unit coordinates -1..1) and then drawn point by point.
// Every frame is a closed path (open curves are drawn there and back), so the
// scanners never jump between the end of one frame and the start of the next.

export const LASER_MODES = [
  ["xy", "Oszilloskop XY (L = X, R = Y)"],
  ["wave", "Wellenform (Linie)"],
  ["waveCircle", "Wellenform als Kreis"],
  ["specLine", "Spektrum als Linie"],
  ["specCircle", "Spektrum als Kreis"],
  ["star", "Puls-Stern (Bass)"],
  ["lissajous", "Lissajous (tanzt zur Musik)"],
  ["spiral", "Spirale (Pegel)"],
];

const FFT_N = 1024;
const HIST = 4096;

// In-place radix-2 FFT, re/im of length n (power of two).
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const p = i + k, q = p + len / 2;
        const tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti;
        re[p] += tr; im[p] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

// Points along a polyline (closed: back to the first vertex) at equal spacing.
export function resample(vx, vy, closed, n, out) {
  const m = vx.length;
  const segs = closed ? m : m - 1;
  const cum = new Float64Array(segs + 1);
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % m;
    cum[i + 1] = cum[i] + Math.hypot(vx[j] - vx[i], vy[j] - vy[i]);
  }
  const total = cum[segs];
  let s = 0;
  for (let k = 0; k < n; k++) {
    const d = total > 1e-9 ? (closed ? k / n : k / Math.max(1, n - 1)) * total : 0;
    while (s < segs - 1 && cum[s + 1] < d) s++;
    const len = cum[s + 1] - cum[s];
    const f = len > 1e-12 ? (d - cum[s]) / len : 0;
    const j = (s + 1) % m;
    out[2 * k] = vx[s] + (vx[j] - vx[s]) * f;
    out[2 * k + 1] = vy[s] + (vy[j] - vy[s]) * f;
  }
  return out;
}

// Open curve -> closed there-and-back path (no jump at the frame seam).
function pingPong(vx, vy) {
  const m = vx.length;
  const x = new Float32Array(2 * m - 2), y = new Float32Array(2 * m - 2);
  for (let i = 0; i < m; i++) { x[i] = vx[i]; y[i] = vy[i]; }
  for (let i = 1; i < m - 1; i++) { x[m - 1 + i] = vx[m - 1 - i]; y[m - 1 + i] = vy[m - 1 - i]; }
  return [x, y];
}

const clamp1 = (v) => (v < -1 ? -1 : v > 1 ? 1 : v);

export class ShapeEngine {
  constructor() {
    this.hist = new Float32Array(HIST);   // mono history (ring)
    this.at = 0;
    this.bands = new Float32Array(32);    // smoothed 0..1
    this.re = new Float32Array(FFT_N);
    this.im = new Float32Array(FFT_N);
    this.win = Float32Array.from({ length: FFT_N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_N - 1)));
    this.sampleRate = 48000;
    this.time = 0;
    this.rot = 0;
    this.bass = 0;
    this.level = 0;
    this.env = 0;
  }

  feed(l, r, sampleRate) {
    this.sampleRate = sampleRate;
    const h = this.hist;
    let at = this.at, peak = 0;
    for (let i = 0; i < l.length; i++) {
      const v = 0.5 * (l[i] + r[i]);
      h[at] = v; at = (at + 1) & (HIST - 1);
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      if (a > peak) peak = a;
    }
    this.at = at;
    this.peak = peak;
    this.env = peak > this.env ? peak : this.env * Math.exp(-l.length / sampleRate / 3);
    this.level += (peak - this.level) * 0.3;
  }

  // Last n mono samples, oldest first.
  recent(n, out = new Float32Array(n)) {
    const h = this.hist;
    let p = (this.at - n + HIST) & (HIST - 1);
    for (let i = 0; i < n; i++) { out[i] = h[p]; p = (p + 1) & (HIST - 1); }
    return out;
  }

  analyse(dt) {
    const x = this.recent(FFT_N, this.re);
    for (let i = 0; i < FFT_N; i++) x[i] *= this.win[i];
    this.im.fill(0);
    fft(this.re, this.im);
    const nb = this.bands.length, sr = this.sampleRate;
    const f0 = 40, f1 = Math.min(16000, sr / 2);
    const binHz = sr / FFT_N;
    let bass = 0;
    for (let b = 0; b < nb; b++) {
      const lo = f0 * Math.pow(f1 / f0, b / nb), hi = f0 * Math.pow(f1 / f0, (b + 1) / nb);
      const i0 = Math.max(1, Math.floor(lo / binHz)), i1 = Math.max(i0 + 1, Math.ceil(hi / binHz));
      let m = 0;
      for (let i = i0; i < i1 && i < FFT_N / 2; i++) m = Math.max(m, Math.hypot(this.re[i], this.im[i]));
      const db = 20 * Math.log10(m / (FFT_N / 4) + 1e-9);
      const v = Math.max(0, Math.min(1, (db + 60) / 54));
      const cur = this.bands[b];
      // fast attack, slower fall: looks like a VU meter
      this.bands[b] = v > cur ? cur + (v - cur) * 0.7 : cur + (v - cur) * Math.min(1, dt * 6);
      if (b < 4) bass += this.bands[b] / 4;
    }
    this.bass = bass;
  }

  // One frame of n points (unit coordinates) for `mode`; dt = frame length in s.
  frame(mode, n, dt, out = new Float32Array(2 * n)) {
    this.time += dt;
    this.analyse(dt);
    const norm = 1 / Math.max(this.env, 0.02);
    const t = this.time;
    let vx, vy, closed = true;

    switch (mode) {
      case "wave": {
        // rising zero crossing as trigger, so the picture stands still
        const w = this.recent(2048);
        let start = 0;
        for (let i = 1023; i > 1; i--) if (w[i - 1] < 0 && w[i] >= 0) { start = i; break; }
        const K = 128, span = 1024;
        const ax = new Float32Array(K), ay = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          ax[k] = -1 + 2 * k / (K - 1);
          // average over the samples behind each vertex: a low-pass, so high
          // tones do not turn into full-height zigzags the scanners cannot draw
          const i0 = start + Math.floor(k * span / K), step = span / K;
          let sum = 0;
          for (let i = 0; i < step; i++) sum += w[Math.min(2047, i0 + i)];
          ay[k] = clamp1(0.9 * norm * sum / step);
        }
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      case "waveCircle": {
        const K = 160, w = this.recent(1024);
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * 0.3;
        for (let k = 0; k < K; k++) {
          // fade towards the seam so the circle closes without a step
          const edge = Math.min(1, Math.min(k, K - k) / 12);
          const r = 0.55 + 0.42 * edge * clamp1(norm * w[Math.floor(k * 1024 / K)]);
          const a = this.rot + 2 * Math.PI * k / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "specLine": {
        const nb = this.bands.length;
        const ax = new Float32Array(nb), ay = new Float32Array(nb);
        for (let b = 0; b < nb; b++) { ax[b] = -1 + 2 * b / (nb - 1); ay[b] = -0.9 + 1.8 * this.bands[b]; }
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      case "specCircle": {
        // bands around the circle, mirrored so low meets low at the seam
        const nb = this.bands.length, K = 2 * nb;
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * (0.2 + 1.5 * this.bass);
        for (let k = 0; k < K; k++) {
          const b = k < nb ? k : K - 1 - k;
          const r = 0.35 + 0.62 * this.bands[b];
          const a = this.rot + 2 * Math.PI * (k + 0.5) / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "star": {
        const P = 5, K = 2 * P;
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * (0.4 + 4 * this.bass * this.bass);
        const outer = 0.35 + 0.62 * Math.min(1, this.bass * 1.3);
        for (let k = 0; k < K; k++) {
          const r = k & 1 ? outer * 0.42 : outer;
          const a = this.rot + Math.PI * k / P;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "lissajous": {
        const ratios = [[1, 2], [2, 3], [3, 4], [3, 5], [5, 4]];
        const [fa, fb] = ratios[Math.floor(t / 8) % ratios.length];
        const K = 240, ph = t * (0.4 + 2 * this.bass);
        const s = 0.25 + 0.72 * Math.min(1, this.level * norm);
        vx = new Float32Array(K); vy = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          const u = 2 * Math.PI * k / K;
          vx[k] = s * Math.sin(fa * u + ph); vy[k] = s * Math.sin(fb * u);
        }
        break;
      }
      case "spiral": {
        // spiral out and back in, turns and width follow the level
        const K = 200, turns = 3;
        const a0 = 0.15, a1 = 0.3 + 0.67 * Math.min(1, this.level * norm);
        this.rot += dt * (0.5 + 3 * this.bass);
        const ax = new Float32Array(K), ay = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          const f = k / (K - 1), r = a0 + (a1 - a0) * f, a = this.rot + 2 * Math.PI * turns * f;
          ax[k] = r * Math.cos(a); ay[k] = r * Math.sin(a);
        }
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      default:
        vx = Float32Array.of(0); vy = Float32Array.of(0);
    }
    return resample(vx, vy, closed, n, out);
  }
}

export function hsvRgb(h, s, v) {
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), u = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, u, p], [q, v, p], [p, v, u], [p, q, v], [u, p, v], [v, p, q]][((i % 6) + 6) % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}
