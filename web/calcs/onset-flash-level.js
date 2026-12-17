// Flash on every onset, then fade out. The fade speed follows the averaged
// loudness of the passage: loud passages fade faster, quiet ones slower.
// Quiet passages are also pushed down by a gamma curve, so weak onsets vanish
// instead of flickering. The fade runs after the gamma curve, so "Decay" is
// the half-life you actually see.
//
// The averaged loudness (not the momentary one) drives the fade: momentary
// loudness drops to ~0 between beats in loud and quiet passages alike, so it
// cannot tell them apart.

export const params = {
  decay: {
    label: "Decay", value: 200, min: 0, max: 1000, step: 10, unit: "ms",
    hint: "Visible half-life of the fade at medium averaged loudness. Loud passages fade up to 2x faster, quiet ones hold up to 2x longer.",
  },
  energyAvg: {
    label: "Energy averaging", value: 4000, min: 0, max: 8000, step: 250, unit: "ms",
    hint: "How slowly the loudness average (which drives fade speed and gamma) follows the music. Larger = steadier, a single loud hit barely moves it.",
  },
  gamma: {
    label: "Gamma (quiet passages)", value: 3.4, min: 1, max: 5, step: 0.1,
    hint: "flash ^ gamma. Slides from 1 (loud: linear, full spread) up to this value (quiet: weak onsets crushed).",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib }) {
  const onset = lib.onset();         // 0..1, spikes when the spectrum suddenly grows
  const loudness = lib.normalizer(); // rms relative to its own recent peak, 0..1
  const average = lib.smoother();
  let light = 0;                     // already gamma-corrected (output space)

  return (frame, p) => {
    const hit = onset(frame.mag);
    const energy = loudness(frame.rms);

    // Slow loudness average drives both gamma and fade speed.
    const level = average(energy, Math.max(p.energyAvg, 1));
    const gamma = lib.lerp(p.gamma, 1, level);

    // Half-life factor 2x .. 1x .. 0.5x for level 0 .. 0.5 .. 1.
    // Clamp to 1 ms so Decay = 0 means "instant off" instead of 0/0.
    const halfLife = Math.max(p.decay * Math.pow(2, 1 - 2 * level), 1);

    light = Math.max(Math.pow(hit, gamma), light * lib.decay(halfLife));

    return {
      light,
      hue: p.hue,
      plots: { onset: hit, energy, "energy avg": level },
    };
  };
}
