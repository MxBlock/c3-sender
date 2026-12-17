// Building blocks handed to every calculation as `ctx.lib`.
//
// Everything time-based takes milliseconds and is already tied to the hop
// rate, so a calculation never has to think in "per frame" units. The
// factories (smoother, follower, normalizer, flux, onset, boxcar) return a
// small stateful function -- create them once inside `create(ctx)`, call
// them once per frame inside the returned step function.

export const clamp01 = (x) => (x > 0 ? (x < 1 ? x : 1) : 0); // NaN -> 0

// Writes r, g, b (0..1) into `out`. h in degrees, s and v in 0..1.
export function hsvToRgb(h, s, v, out) {
  h = (((h % 360) + 360) % 360) / 60;
  const i = Math.floor(h);
  const f = h - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0: out.r = v; out.g = t; out.b = p; break;
    case 1: out.r = q; out.g = v; out.b = p; break;
    case 2: out.r = p; out.g = v; out.b = t; break;
    case 3: out.r = p; out.g = q; out.b = v; break;
    case 4: out.r = t; out.g = p; out.b = v; break;
    default: out.r = v; out.g = p; out.b = q;
  }
  return out;
}

export function makeLib({ hopMs, binHz, nBins }) {
  // Per-frame multiplier for an exponential decay with this half-life.
  // 0 ms = instant (multiplier 0).
  const decay = (halfLifeMs) => (halfLifeMs > 0 ? Math.pow(0.5, hopMs / halfLifeMs) : 0);

  // One-pole low-pass (symmetric moving average). The half-life can be
  // overridden per call, so it can follow a slider: avg(x, p.smoothing).
  const smoother = (halfLifeMs = 100, initial = 0) => {
    let y = initial;
    return (x, ms = halfLifeMs) => (y = x + (y - x) * decay(ms));
  };

  // Envelope follower: rises with `attackMs`, falls with `releaseMs`.
  // follower(300) = instant attack, 300 ms release (a classic flash + decay).
  const follower = (releaseMs = 200, attackMs = 0) => {
    let y = 0;
    return (x, release = releaseMs, attack = attackMs) =>
      (y = x + (y - x) * decay(x > y ? attack : release));
  };

  // Automatic gain: x divided by its own slowly-decaying peak -> 0..1
  // whatever the input level is.
  const normalizer = (halfLifeMs = 5000, floor = 1e-9) => {
    let peak = 0;
    return (x, ms = halfLifeMs) => {
      peak = Math.max(x, peak * decay(ms));
      return peak > floor ? clamp01(x / peak) : 0;
    };
  };

  // Mean of the last n values.
  const boxcar = (n = 3) => {
    const buf = new Float32Array(Math.max(1, n | 0));
    let i = 0, count = 0, sum = 0;
    return (x) => {
      sum += x - buf[i];
      buf[i] = x;
      i = (i + 1) % buf.length;
      if (count < buf.length) count++;
      return sum / count;
    };
  };

  const bin = (hz) => Math.max(0, Math.min(nBins, Math.round(hz / binHz)));
  const range = (loHz, hiHz) => {
    const lo = Math.min(bin(loHz), nBins - 1);
    return [lo, Math.max(lo + 1, bin(hiHz))];
  };

  // Mean spectrum amplitude between two frequencies.
  const band = (mag, loHz, hiHz) => {
    const [lo, hi] = range(loHz, hiHz);
    let sum = 0;
    for (let k = lo; k < hi; k++) sum += mag[k];
    return sum / (hi - lo);
  };

  // Spectral flux: how much the spectrum (optionally just one band) grew
  // since the previous frame. Raw, unnormalized -- see onset().
  const flux = (loHz = 0, hiHz = Infinity) => {
    const [lo, hi] = range(loHz, hiHz);
    const prev = new Float32Array(hi - lo);
    let primed = false;
    return (mag) => {
      let sum = 0;
      if (primed) {
        for (let k = lo; k < hi; k++) {
          const d = mag[k] - prev[k - lo];
          if (d > 0) sum += d;
        }
      }
      prev.set(mag.subarray(lo, hi));
      primed = true;
      return sum;
    };
  };

  // Ready-made onset detector, 0..1: spectral flux -> short smoothing ->
  // automatic gain. Pass a band to react to only part of the spectrum,
  // e.g. onset({ hiHz: 150 }) for kicks.
  const onset = ({ loHz = 0, hiHz = Infinity, smooth = 3, normMs = 5000 } = {}) => {
    const rise = flux(loHz, hiHz);
    const avg = boxcar(smooth);
    const norm = normalizer(normMs);
    return (mag) => norm(avg(rise(mag)));
  };

  const lerp = (a, b, t) => a + (b - a) * t;

  // [r, g, b] in 0..1, for returning { rgb: lib.hsv(...) }.
  const hsv = (h, s, v) => {
    const c = hsvToRgb(h, s, v, {});
    return [c.r, c.g, c.b];
  };

  return { hopMs, binHz, nBins, clamp01, lerp, decay, smoother, follower, normalizer, boxcar, band, flux, onset, hsv };
}
