// log-mic: the simple main path. Behaves like a microphone-driven light,
// but the audio comes in digitally (no microphone involved).
//
// The 9 octaves of the filter bank (31 Hz .. 16 kHz, frame.octaves) are
// taken in dB, each against its own slowly falling peak (automatic gain per
// octave, like a mic's AGC), and then averaged: every octave counts the same,
// like the ear and a balanced mix do, so the bass does not dominate as in a
// linear sum. Same core as log-bands-v1 ("works ridiculously well"), on the
// filter bank, without extras.
//
//   L_j   = 20 log10(A_j)                      dB of octave j
//   P_j   = max(L_j, P_j - fall)               own peak, falls "Peak fall" dB/s
//   x_j   = clip((L_j - P_j + R) / R)          0 dB below peak -> 1, R dB below -> 0
//   s     = (1/9) sum_j x_j                    log sum
//   y     = follower(s, attack, release)       envelope
//   light = y ^ punch
//
// Silence: below -70 dBFS an octave counts as 0, so the light goes dark.

export const params = {
  range: {
    label: "Range", value: 15, min: 6, max: 40, step: 1, unit: "dB",
    hint: "How many dB below the peak count as dark. Smaller = more contrast.",
  },
  attack: { label: "Attack", value: 0, min: 0, max: 300, step: 5, unit: "ms" },
  release: { label: "Release", value: 150, min: 10, max: 1000, step: 10, unit: "ms" },
  punch: {
    label: "Punch", value: 1.6, min: 1, max: 4, step: 0.1,
    hint: "Exponent on the result. >1: peaks stand out, in-between darker. (The LED gamma is set per device.)",
  },
  peakFall: {
    label: "Peak fall", value: 2, min: 0.2, max: 10, step: 0.1, unit: "dB/s",
    hint: "How fast each octave's automatic gain follows a quieter passage.",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

const BAND_LO = 31.25, N = 9, SILENCE_DB = -70;

export function create({ lib, hopMs }) {
  const env = lib.follower();
  const peak = new Float32Array(N).fill(-120);

  return (frame, p) => {
    const fall = p.peakFall * hopMs / 1000;
    let s = 0;
    for (let j = 0; j < N; j++) {
      const a = frame.octaves ? frame.octaves[j] : frame.band(BAND_LO * 2 ** j, BAND_LO * 2 ** (j + 1));
      const L = 20 * Math.log10(a + 1e-9);
      peak[j] = Math.max(L, peak[j] - fall);
      if (L > SILENCE_DB) s += lib.clamp01((L - peak[j] + p.range) / p.range);
    }
    s /= N;
    const y = env(s, p.release, p.attack);
    return { light: Math.pow(y, p.punch), hue: p.hue, plots: { "log sum": s, envelope: y } };
  };
}
