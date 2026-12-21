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
// Logarithmic compression of -1..1: quiet parts stay visible, loud parts
// cannot blow the picture up.
const LOG_K = 6, LOG_D = Math.log1p(LOG_K);
const comp = (v) => (v < 0 ? -1 : 1) * Math.log1p(LOG_K * Math.min(1, Math.abs(v))) / LOG_D;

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
    this.refDb = -30;                     // loudest band, falls slowly: spectrum is relative to it
    this.smooth = new Map();              // per mode: modulation values of the last frame
  }

  // Low-pass from frame to frame (alpha 1 = no smoothing): the structure stays
  // readable instead of flickering with every beat.
  smoothed(key, arr, alpha = 0.35) {
    const prev = this.smooth.get(key);
    if (prev && prev.length === arr.length) {
      for (let i = 0; i < arr.length; i++) arr[i] = prev[i] += (arr[i] - prev[i]) * alpha;
    } else this.smooth.set(key, Float32Array.from(arr));
    return arr;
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
    let bass = 0, loudest = -120;
    const dbs = new Float32Array(nb);
    for (let b = 0; b < nb; b++) {
      const lo = f0 * Math.pow(f1 / f0, b / nb), hi = f0 * Math.pow(f1 / f0, (b + 1) / nb);
      const i0 = Math.max(1, Math.floor(lo / binHz)), i1 = Math.max(i0 + 1, Math.ceil(hi / binHz));
      let m = 0;
      for (let i = i0; i < i1 && i < FFT_N / 2; i++) m = Math.max(m, Math.hypot(this.re[i], this.im[i]));
      dbs[b] = 20 * Math.log10(m / (FFT_N / 4) + 1e-9);
      if (dbs[b] > loudest) loudest = dbs[b];
    }
    // reference = loudest band, follows a rise at once, falls 6 dB/s
    this.refDb = Math.max(loudest, this.refDb - 6 * dt, -70);
    for (let b = 0; b < nb; b++) {
      // 48 dB below the loudest band = 0, the loudest = 1 (already logarithmic)
      const v = Math.max(0, Math.min(1, (dbs[b] - this.refDb + 48) / 48));
      const cur = this.bands[b];
      // moderate attack, slower fall: looks like a VU meter
      this.bands[b] = v > cur ? cur + (v - cur) * 0.4 : cur + (v - cur) * Math.min(1, dt * 4);
      if (b < 4) bass += this.bands[b] / 4;
    }
    // bass as punch: how far above its own slow average
    this.bassAvg = (this.bassAvg ?? bass) + (bass - (this.bassAvg ?? bass)) * Math.min(1, dt * 1.5);
    this.bass = Math.max(0, Math.min(1, (bass - this.bassAvg) * 3 + 0.3 * bass));
  }

  // One frame of n points (unit coordinates) for `mode`; dt = frame length in s.
  frame(mode, n, dt, out = new Float32Array(2 * n), intensity = 0.5) {
    const I = Math.max(0, Math.min(1, intensity));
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
          ay[k] = 0.9 * I * comp(norm * sum / step);
        }
        this.smoothed("wave", ay, 0.5);
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      case "waveCircle": {
        const K = 160, w = this.recent(1024);
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * 0.3;
        const rad = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          // fade towards the seam so the circle closes without a step
          const edge = Math.min(1, Math.min(k, K - k) / 12);
          rad[k] = 0.4 * I * edge * comp(norm * w[Math.floor(k * 1024 / K)]);
        }
        this.smoothed("waveCircle", rad, 0.5);
        for (let k = 0; k < K; k++) {
          const r = 0.58 + rad[k];
          const a = this.rot + 2 * Math.PI * k / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "specLine": {
        const nb = this.bands.length;
        const ax = new Float32Array(nb), ay = new Float32Array(nb);
        for (let b = 0; b < nb; b++) { ax[b] = -1 + 2 * b / (nb - 1); ay[b] = -0.9 + 1.8 * I * this.bands[b]; }
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      case "specCircle": {
        // bands around the circle, mirrored so low meets low at the seam
        const nb = this.bands.length, K = 2 * nb;
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * (0.2 + 0.8 * I * this.bass);
        for (let k = 0; k < K; k++) {
          const b = k < nb ? k : K - 1 - k;
          const r = 0.45 + 0.5 * I * this.bands[b];
          const a = this.rot + 2 * Math.PI * (k + 0.5) / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "star": {
        const P = 5, K = 2 * P;
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * (0.4 + 2 * I * this.bass);
        this.starR = (this.starR ?? 0) + (this.bass - (this.starR ?? 0)) * 0.4;
        const outer = 0.5 + 0.47 * I * comp(this.starR);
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
        const K = 240;
        this.lisPh = (this.lisPh ?? 0) + dt * (0.3 + 1.2 * I * this.bass);
        const ph = this.lisPh;
        this.lisS = (this.lisS ?? 0) + (comp(this.level * norm) - (this.lisS ?? 0)) * 0.2;
        const s = 0.45 + 0.5 * I * this.lisS;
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
        this.spS = (this.spS ?? 0) + (comp(this.level * norm) - (this.spS ?? 0)) * 0.2;
        const a0 = 0.15, a1 = 0.45 + 0.5 * I * this.spS;
        this.rot += dt * (0.4 + 1.5 * I * this.bass);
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
