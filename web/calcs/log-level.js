// log-level: log-bands-oct (body) + onset-flash-level (flashes), combined.
//
//   body  = log sum of the 9 filter-bank octaves -> contrast -> punch -> S-rise
//           (follows the whole spectrum, smooth, tempo-timed)
//   flash = flash on every onset, fade speed and gamma follow the averaged
//           loudness (loud: fast + linear, quiet: slow + weak onsets crushed)
//   light = body + flash - body*flash       ("screen": both add up, never > 1)
//           with flash scaled by "Flash amount", body by "Body amount"
//
// Hardness scales the body's attack/release AND the flash decay together.

const BAND_LO = 31.25, N_BANDS = 9;   // 31.25 * 2^9 = 16 kHz
const BPM_MIN = 60, BPM_MAX = 200;
const ACF_N = 400;
const ACF_EVERY = 25;

export const params = {
  bodyAmt: {
    label: "Body amount", value: 1, min: 0, max: 1, step: 0.05,
    hint: "Share of the log-bands body (whole spectrum, smooth).",
  },
  flashAmt: {
    label: "Flash amount", value: 0.6, min: 0, max: 1, step: 0.05,
    hint: "Share of the level flashes (onsets). Added on top of the body (screen blend, never above 1).",
  },
  flashDecay: {
    label: "Flash decay", value: 200, min: 0, max: 1000, step: 10, unit: "ms",
    hint: "Level: visible half-life at medium averaged loudness (loud up to 2x faster, quiet up to 2x longer). Scaled by Hardness.",
  },
  energyAvg: {
    label: "Flash energy averaging", value: 4000, min: 0, max: 8000, step: 250, unit: "ms",
    hint: "Level: how slowly the loudness average (fade speed + gamma) follows the music.",
  },
  flashGamma: {
    label: "Flash gamma (quiet)", value: 3.4, min: 1, max: 5, step: 0.1,
    hint: "Level: flash ^ gamma, from 1 (loud) up to this value (quiet).",
  },
  hardness: {
    label: "Hardness", value: 0, min: -1, max: 1, step: 0.05,
    hint: "One knob for soft <-> hard. Scales attack and release together (-1 = 4x slower, +1 = 4x faster) and a little punch. 0 = the values below unchanged.",
  },
  range: {
    label: "Range", value: 15, min: 5, max: 60, step: 1, unit: "dB",
    hint: "How many dB below a band's own peak count as 0. Smaller = more contrast.",
  },
  contrast: {
    label: "Contrast (busy parts)", value: 0.8, min: 0, max: 1, step: 0.05,
    hint: "Stretches the log sum between its own recent low and high. Helps when a lot is going on and every band sits near its peak (otherwise the light just stays up).",
  },
  window: {
    label: "Contrast window", value: 1500, min: 300, max: 5000, step: 100, unit: "ms",
    hint: "How quickly the low/high reference follows. Shorter = more punch, but quieter parts get stretched up too.",
  },
  punch: {
    label: "Punch", value: 1.8, min: 1, max: 4, step: 0.1,
    hint: "Exponent on the result. Not the LED gamma (that comes after, in the output): this one shapes the music response. >1 = peaks stand out, in-between darker.",
  },
  auto: {
    label: "Auto timing (tempo)", value: true,
    hint: "On: attack and release follow the beat period. Off: the fixed ms values below.",
  },
  attackShare: {
    label: "Attack (auto, of beat)", value: 0.12, min: 0, max: 0.5, step: 0.01,
    hint: "Rise time (0 -> ~90 %) as a share of one beat. 120 BPM: 0.12 = 60 ms, 70 BPM: 100 ms.",
  },
  releaseShare: {
    label: "Release (auto, of beat)", value: 0.25, min: 0.05, max: 1.5, step: 0.05,
    hint: "Fall half-life as a share of one beat.",
  },
  attack: { label: "Attack (fixed, rise time)", value: 40, min: 0, max: 300, step: 5, unit: "ms" },
  release: { label: "Release (fixed)", value: 150, min: 0, max: 1000, step: 10, unit: "ms" },
  peakHold: {
    label: "Peak memory", value: 10, min: 1, max: 60, step: 1, unit: "s",
    hint: "Half-life of each band's peak (the 0 dB reference).",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib, hopMs }) {
  const { clamp01, decay, lerp } = lib;
  const edges = [];
  for (let i = 0; i <= N_BANDS; i++) edges.push(BAND_LO * 2 ** i);
  const peak = new Float32Array(N_BANDS).fill(-120);

  let lo = 0, hi = 1;
  // level part
  const onset = lib.onset();
  const loudness = lib.normalizer();
  const average = lib.smoother();
  let flash = 0;
  let y1 = 0, y2 = 0;

  // --- beat period from the rises of s ---------------------------------------
  const ring = new Float32Array(ACF_N), cen = new Float32Array(ACF_N);
  let pos = 0, frames = 0, prevS = 0, beatMs = 500;
  const beatAvg = lib.smoother(3000, 500);
  const lagMin = Math.round(60000 / BPM_MAX / hopMs), lagMax = Math.round(60000 / BPM_MIN / hopMs);
  const estimate = () => {
    let mean = 0;
    for (let i = 0; i < ACF_N; i++) mean += ring[i];
    mean /= ACF_N;
    let zero = 0;
    for (let i = 0; i < ACF_N; i++) { cen[i] = ring[(pos + i) % ACF_N] - mean; zero += cen[i] * cen[i]; }
    if (zero <= 1e-12) return;
    let best = -Infinity, bestLag = 0;
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let r = 0;
      for (let i = lag; i < ACF_N; i++) r += cen[i] * cen[i - lag];
      r /= zero;
      // mild preference for ~120 BPM against octave errors
      const score = r * Math.exp(-0.5 * (Math.log2(60000 / (lag * hopMs) / 120) / 0.8) ** 2);
      if (score > best) { best = score; bestLag = lag; }
    }
    if (best > 0.05) beatMs = bestLag * hopMs;
  };

  return (frame, p) => {
    // --- log sum ---------------------------------------------------------------
    const kPeak = decay(p.peakHold * 1000);
    const useOct = frame.octaves && frame.octaves.length >= N_BANDS;
    let s = 0;
    for (let j = 0; j < N_BANDS; j++) {
      const amp = useOct ? frame.octaves[j] : frame.band(edges[j], edges[j + 1]);
      const L = 20 * Math.log10(amp + 1e-9);
      peak[j] = L > peak[j] ? L : L + (peak[j] - L) * kPeak;
      s += clamp01((L - peak[j] + p.range) / p.range);
    }
    s /= N_BANDS;

    // --- tempo ------------------------------------------------------------------
    ring[pos] = Math.max(0, s - prevS); prevS = s;
    pos = (pos + 1) % ACF_N;
    if (++frames % ACF_EVERY === 0 && frames >= ACF_N) estimate();
    const beat = beatAvg(beatMs);

    // --- contrast: stretch s between its own recent low and high -------------
    const kW = decay(p.window);
    lo = s < lo ? s : s + (lo - s) * kW;                 // jumps down, creeps up
    hi = s > hi ? s : s + (hi - s) * kW;                 // jumps up, creeps down
    const span = Math.max(hi - lo, 0.08);                // floor: silence/noise is not stretched
    const c = clamp01((s - lo) / span);
    const v = Math.pow(lerp(s, c, p.contrast), p.punch * Math.pow(1.4, p.hardness)); // hardness also adds/removes a bit of punch

    // --- S-shaped rise, exponential fall --------------------------------------
    // attack = rise time to ~90 %; the 2-stage rise needs ~5.6 half-lives for that
    const speed = Math.pow(4, -p.hardness);              // hardness +1 -> times / 4, -1 -> times x 4
    const att = (p.auto ? p.attackShare * beat : p.attack) * speed / 5.6;
    const rel = (p.auto ? p.releaseShare * beat : p.release) * speed;
    y1 = v > y1 ? v + (y1 - v) * decay(att) : v + (y1 - v) * decay(rel);
    y2 = y1 > y2 ? y1 + (y2 - y1) * decay(att) : y1;     // 2nd stage only on the rise -> S-curve
    const body = y2 * p.bodyAmt;

    // --- level flash ------------------------------------------------------------
    const hit = onset(frame.mag);
    const level = average(loudness(frame.rms), Math.max(p.energyAvg, 1));
    const fGamma = lerp(p.flashGamma, 1, level);
    const fHalf = Math.max(p.flashDecay * speed * Math.pow(2, 1 - 2 * level), 1);
    flash = Math.max(Math.pow(hit, fGamma), flash * decay(fHalf));
    const f = flash * p.flashAmt;

    const light = body + f - body * f;

    return { light, hue: p.hue, plots: { body, flash: f, "log sum": s, onset: hit, "energy avg": level, "bpm / 200": 60000 / beat / 200, "filter bank": useOct ? 1 : 0 } };
  };
}
