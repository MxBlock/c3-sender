// Flash on every onset, then fade out. Loud passages fade faster and use the
// full brightness range; quiet passages fade slower and are pushed down by
// a gamma curve, so they read as one calm glow instead of flickering.

export const params = {
  decay: {
    label: "Decay", value: 50, min: 0, max: 1000, step: 10, unit: "ms",
    hint: "Half-life of the fade after a flash, at medium loudness. Loud moments fade up to 2x faster, quiet ones hold up to 2x longer.",
  },
  energyAvg: {
    label: "Energy averaging", value: 10, min: 0, max: 180, step: 1, unit: "s",
    hint: "How slowly the loudness average (which drives gamma) follows the music. Larger = steadier, a single loud hit barely moves it.",
  },
  gamma: {
    label: "Gamma (quiet passages)", value: 3.2, min: 1, max: 5, step: 0.1,
    hint: "light ^ gamma. Slides from 1 (loud: linear, full spread) up to this value (quiet: low values crushed).",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib }) {
  const onset = lib.onset();         // 0..1, spikes when the spectrum suddenly grows
  const loudness = lib.normalizer(); // rms relative to its own recent peak, 0..1
  const average = lib.smoother();
  let light = 0;

  return (frame, p) => {
    const hit = onset(frame.mag);
    const energy = loudness(frame.rms);

    const halfLife = p.decay * lib.lerp(2, 0.5, energy);
    light = Math.max(hit, light * lib.decay(halfLife));

    const level = average(energy, 1000 * p.energyAvg); // slider is in seconds, smoother takes ms
    const gamma = lib.lerp(p.gamma, 1, level);

    return {
      light: Math.pow(light, gamma),
      hue: p.hue,
      plots: { onset: hit, energy, "energy avg": level },
    };
  };
}
