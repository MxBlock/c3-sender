// flash-decay with an attack that rounds every flash into a soft hill:
// rise, top and fall all curve smoothly, with no kink at the peak (the
// same shape as flash-adaptive-decay at low intensity).
//
// How: the flash itself works as in flash-decay (jumps to the hit, fades out
// with "Decay"). That curve is then smoothed with "Attack" as the half-life,
// so it rises gently, rounds off at the top and eases into the fade. The
// longer the attack compared with the decay, the rounder and lower the
// hills; with attack 0 it is exactly flash-decay.
// Loud passages fade out faster and use the full brightness range; quiet
// passages fade out slower and are pushed down by a gamma curve.

export const params = {
  attack: {
    label: "Attack", value: 60, min: 0, max: 1000, step: 5, unit: "ms",
    hint: "How gently a flash rises and how round its top is (half-life of the smoothing). 0 = instant, like flash-decay. Longer = softer hills that also peak a little lower.",
  },
  decay: {
    label: "Decay", value: 150, min: 0, max: 2000, step: 10, unit: "ms",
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
  let flash = 0;  // the flash-decay curve
  let light = 0;  // that curve, smoothed by the attack

  return (frame, p) => {
    const hit = onset(frame.mag);
    const energy = loudness(frame.rms);

    flash = Math.max(hit, flash * lib.decay(p.decay * lib.lerp(2, 0.5, energy)));
    light = flash + (light - flash) * lib.decay(p.attack);

    const level = average(energy, 1000 * p.energyAvg);
    const gamma = lib.lerp(p.gamma, 1, level);

    return {
      light: Math.pow(light, gamma),
      hue: p.hue,
      plots: { onset: hit, envelope: light, energy, "energy avg": level },
    };
  };
}
