// Brightness follows one frequency band (the kick drum by default):
// instant attack, adjustable release, with a threshold so only real hits
// get through. Hover the Spectrum chart to find band edges.

export const params = {
  lowHz:     { label: "Band from", value: 40, min: 20, max: 500, step: 5, unit: "Hz" },
  highHz:    { label: "Band to", value: 150, min: 40, max: 2000, step: 10, unit: "Hz" },
  threshold: { label: "Threshold", value: 0.3, min: 0, max: 0.95, step: 0.01, hint: "Band level below this stays dark." },
  release:   { label: "Release", value: 150, min: 0, max: 1000, step: 10, unit: "ms" },
  hue:       { label: "Hue", value: 20, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib }) {
  const gain = lib.normalizer(8000); // band level relative to its recent peak
  const envelope = lib.follower();

  return (frame, p) => {
    const band = gain(frame.band(p.lowHz, p.highHz));
    const gated = lib.clamp01((band - p.threshold) / (1 - p.threshold));
    const light = envelope(gated, p.release);
    return { light, hue: p.hue, plots: { band, gated } };
  };
}
