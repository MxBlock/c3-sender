// Laser display modes besides plain XY: one frame at a time is built from the
// latest audio (unit coordinates -1..1) and then drawn point by point.
// Every frame is a closed path (open curves are drawn there and back), so the
// scanners never jump between the end of one frame and the start of the next.

export const LASER_MODES = [
  ["xy", "Oszilloskop XY (L = X, R = Y)"],
  ["specLine", "Spektrum als Linie"],
  ["specCircle", "Spektrum als Kreis"],
  ["hex", "Puls-Hexagon (Licht-Output)"],
  ["lissajous", "Lissajous (tanzt zum Licht-Output)"],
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
    // reference = loudest band: follows a rise at once, falls 10 dB/s
    this.refDb = Math.max(loudest, this.refDb - 10 * dt, -70);
    for (let b = 0; b < nb; b++) {
      // 42 dB below the loudest band = 0, the loudest = 1 (logarithmic)
      const v = Math.max(0, Math.min(1, (dbs[b] - this.refDb + 42) / 42));
      const cur = this.bands[b];
      // near-instant rise, quick fall (~60 ms): lively, not smeared
      this.bands[b] = v > cur ? v : cur + (v - cur) * Math.min(1, dt * 16);
      if (b < 4) bass += v / 4;
    }
    // Bass punch: how far the bass is above its own slow average. Jumps up
    // on a kick, falls back within ~150 ms.
    this.bassAvg = (this.bassAvg ?? bass) + (bass - (this.bassAvg ?? bass)) * Math.min(1, dt * 2);
    const punch = Math.max(0, Math.min(1, (bass - this.bassAvg) * 6));
    this.pulse = punch > (this.pulse ?? 0) ? punch : (this.pulse ?? 0) * Math.exp(-dt * 7);
    this.bass = bass;
  }

  // One frame of n points (unit coordinates) for `mode`; dt = frame length in s.
  // light: the app's light output right now (0..1, what the LEDs get), or
  // null without a calculation: then the shapes use the bass punch instead.
  frame(mode, n, dt, out = new Float32Array(2 * n), intensity = 0.5, light = null) {
    const I = Math.max(0, Math.min(1, intensity));

    this.time += dt;
    this.analyse(dt);
    const drive = Number.isFinite(light) ? light : this.pulse;
    // a flash: the light jumps up from low
    const flash = drive - (this.prevDrive ?? 0) > 0.4 && drive > 0.6;
    this.prevDrive = drive;
    const norm = 1 / Math.max(this.env, 0.02);
    const t = this.time;
    let vx, vy;

    switch (mode) {
      case "specLine": {
        const nb = this.bands.length;
        const ax = new Float32Array(nb), ay = new Float32Array(nb);
        for (let b = 0; b < nb; b++) { ax[b] = -1 + 2 * b / (nb - 1); ay[b] = -0.9 + 1.8 * (0.3 + 0.7 * I) * this.bands[b]; }
        [vx, vy] = pingPong(ax, ay);
        break;
      }
      case "specCircle": {
        // bands around the circle, mirrored so low meets low at the seam
        const nb = this.bands.length, K = 2 * nb;
        vx = new Float32Array(K); vy = new Float32Array(K);
        this.rot += dt * (0.3 + 3 * I * this.pulse);
        for (let k = 0; k < K; k++) {
          const b = k < nb ? k : K - 1 - k;
          const r = 0.35 + 0.62 * (0.3 + 0.7 * I) * this.bands[b];
          const a = this.rot + 2 * Math.PI * (k + 0.5) / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "hex": {
        // hexagon whose size is the light output (same as the LEDs):
        // small when dark, full size at full light
        const K = 6;
        const rest = 0.45 - 0.3 * I;                      // more intensity = smaller when dark
        const r = rest + (1 - rest) * Math.min(1, drive * (0.6 + 0.8 * I));
        vx = new Float32Array(K); vy = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          const a = Math.PI / 2 + 2 * Math.PI * k / K;
          vx[k] = r * Math.cos(a); vy[k] = r * Math.sin(a);
        }
        break;
      }
      case "lissajous": {
        const ratios = [[1, 2], [2, 3], [3, 4], [3, 5], [5, 4], [1, 3], [4, 5]];
        // new figure every 8 s, or on a hard kick (at most every 1.5 s)
        this.lisIdx ??= 0; this.lisAt ??= 0;
        if (t - this.lisAt > 8 || (flash && t - this.lisAt > 0.5)) { this.lisIdx++; this.lisAt = t; }
        const [fa, fb] = ratios[this.lisIdx % ratios.length];
        const K = 240;
        // dances with the light output: size and speed follow it, a flash
        // switches the figure
        this.lisPh = (this.lisPh ?? 0) + dt * (0.5 + 8 * I * drive);
        const ph = this.lisPh;
        const rest = 0.4 - 0.25 * I;
        const s = Math.min(1, rest + (1 - rest) * drive);
        vx = new Float32Array(K); vy = new Float32Array(K);
        for (let k = 0; k < K; k++) {
          const u = 2 * Math.PI * k / K;
          vx[k] = s * Math.sin(fa * u + ph); vy[k] = s * Math.sin(fb * u);
        }
        break;
      }
      default:
        vx = Float32Array.of(0); vy = Float32Array.of(0);
    }
    return resample(vx, vy, true, n, out);
  }
}

export function hsvRgb(h, s, v) {
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), u = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, u, p], [q, v, p], [p, v, u], [p, q, v], [u, p, v], [v, p, q]][((i % 6) + 6) % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}
