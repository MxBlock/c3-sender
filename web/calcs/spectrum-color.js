// Color from the spectrum: bass drives red, mids drive green, treble drives
// blue. Shows how to return a direct { rgb } instead of brightness + hue.

export const params = {
  lowMid:   { label: "Bass / mid split", value: 250, min: 60, max: 1000, step: 10, unit: "Hz" },
  midHigh:  { label: "Mid / treble split", value: 2500, min: 500, max: 8000, step: 50, unit: "Hz" },
  release:  { label: "Release", value: 120, min: 0, max: 1000, step: 10, unit: "ms" },
  contrast: { label: "Contrast", value: 2, min: 0.5, max: 4, step: 0.1, hint: "Exponent on each channel: higher = only the peaks light up." },
};

export function create({ lib }) {
  const channels = [0, 1, 2].map(() => ({ gain: lib.normalizer(8000), envelope: lib.follower() }));

  return (frame, p) => {
    const edges = [30, p.lowMid, p.midHigh, 12000];
    const rgb = channels.map((c, i) => {
      const level = c.gain(frame.band(edges[i], edges[i + 1]));
      return Math.pow(c.envelope(level, p.release), p.contrast);
    });
    return { rgb, plots: { bass: rgb[0], mid: rgb[1], treble: rgb[2] } };
  };
}
