// Simple: the spectrum split into octave bands, each band in dB, the dB
// values added up (= averaged) -> brightness. Every octave counts the same,
// like the ear roughly does, instead of the bass dominating the linear sum.
//
//   L_j   = 20 log10(band_j)                  dB per octave band
//   x_j   = clip((L_j - P_j + range) / range) 0..1, P_j = own slowly decaying peak
//   s     = sum_j w_j x_j / sum_j w_j         log sum, tilt sets w_j
//   light = follower(s ^ gamma)               fast attack, release

const BAND_LO = 31.25, N_BANDS = 9;  // 31 Hz .. 16 kHz

export const params = {
  range: {
    label: "Range", value: 15, min: 10, max: 60, step: 1, unit: "dB",
    hint: "How many dB below a band's own peak count as 0. Smaller = more contrast.",
  },
  tilt: {
    label: "Tilt", value: 0, min: -1, max: 1, step: 0.05,
    hint: "-1 = bass weighted, 0 = all octaves equal, +1 = treble weighted.",
  },
  attack: { label: "Attack", value: 0, min: 0, max: 200, step: 5, unit: "ms" },
  release: { label: "Release", value: 150, min: 0, max: 1000, step: 10, unit: "ms" },
  gamma: { label: "Gamma", value: 1.5, min: 0.5, max: 4, step: 0.1 },
  peakHold: {
    label: "Peak memory", value: 10, min: 1, max: 60, step: 1, unit: "s",
    hint: "Half-life of each band's peak (the reference for 0 dB).",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib }) {
  const { clamp01, decay } = lib;
  const edges = [];
  for (let i = 0; i <= N_BANDS; i++) edges.push(BAND_LO * 2 ** i);
  const peak = new Float32Array(N_BANDS).fill(-120);
  const out = lib.follower();

  return (frame, p) => {
    const k = decay(p.peakHold * 1000);
    let sum = 0, wsum = 0, low = 0, high = 0;
    for (let j = 0; j < N_BANDS; j++) {
      const L = 20 * Math.log10(frame.band(edges[j], edges[j + 1]) + 1e-9);
      // peak falls in dB per frame, so the reference glides down logarithmically
      peak[j] = Math.max(L, peak[j] + (1 - k) * (L - peak[j]) * (L < peak[j] ? 1 : 0));
      const x = clamp01((L - peak[j] + p.range) / p.range);
      const pos = j / (N_BANDS - 1) * 2 - 1;      // -1 bass .. +1 treble
      const w = Math.max(0, 1 + p.tilt * pos);
      sum += w * x; wsum += w;
      if (j < 3) low += x / 3; else if (j > 5) high += x / 3;
    }
    const s = wsum > 0 ? sum / wsum : 0;
    const light = out(Math.pow(s, p.gamma), p.release, p.attack);
    return { light, hue: p.hue, plots: { "log sum": s, low, high } };
  };
}
