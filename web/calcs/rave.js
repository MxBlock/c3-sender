// Flash on every onset, then fade out. The fade speed follows the averaged
// loudness of the passage: loud passages fade faster, quiet ones slower.
// Quiet passages are also pushed down by a gamma curve, so weak onsets vanish
// instead of flickering. The fade runs after the gamma curve, so "Decay" is
// the half-life you actually see.
//
// Rave version (hardtechno, hardstyle, hardcore): while a kick/bass is
// running, the flash follows the kick instead of all onsets, so off-beat
// hi-hats, claps and leads do not flash in between. In breakdowns without
// bass it falls back to all onsets (melody, vocals, risers).
// In this music "bass is there" and "the mix is dense" go together, so the
// bass presence alone decides; no separate density measure needed.
//
// v2: the kick only GATES the onsets, it no longer replaces them. The flash
// height still comes from the onset (which peaks at every kick anyway); the
// kick only decides whether an onset may pass. v1 used the kick height itself,
// which a first kick after silence (bass rising from 0) normalised to 1, so
// every later kick showed as ~0.5 and was crushed further by gamma.

const BASS_LO = 30, BASS_HI = 150; // Hz, kick + bassline
const BASS_ATTACK_MS = 150;        // bass hit = bass rising above its last ~150 ms
const BASS_LEVEL_MS = 1000;        // smoothing for "is there bass at all"
const PROFILE_MS = 60000;          // half-life of the bass "loud-part level" (peak hold)
const GATE_HOLD_MS = 40;           // gate stays open this long after a kick (onset/kick timing jitter)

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
  bassFocus: {
    label: "Kick focus", value: 0.8, min: 0, max: 1, step: 0.05,
    hint: "How hard onsets between kicks are suppressed while bass is running. 0 = all onsets (original), 1 = only onsets on a kick.",
  },
  gateThr: {
    label: "Kick threshold", value: 0.3, min: 0.05, max: 0.9, step: 0.05,
    hint: "Kick value (see plot) above which the gate opens fully. Lower = more onsets pass.",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib }) {
  const clamp01 = x => Math.min(1, Math.max(0, x));

  const onset = lib.onset();         // 0..1, spikes when the spectrum suddenly grows
  const loudness = lib.normalizer(); // rms relative to its own recent peak, 0..1
  const average = lib.smoother();
  const bassAvg = lib.smoother();
  const bassHitNorm = lib.normalizer();
  let light = 0;                     // already gamma-corrected (output space)
  const gateHold = lib.follower(GATE_HOLD_MS);
  let bassLvl = 0, bassPeak = 0;     // own smoothing from 0: a first transient cannot set the peak

  return (frame, p) => {
    const hit = onset(frame.mag);
    const energy = loudness(frame.rms);

    // Slow loudness average drives both gamma and fade speed.
    const level = average(energy, Math.max(p.energyAvg, 1));
    const gamma = lib.lerp(p.gamma, 1, level);

    // Half-life factor 2x .. 1x .. 0.5x for level 0 .. 0.5 .. 1.
    // Clamp to 1 ms so Decay = 0 means "instant off" instead of 0/0.
    const halfLife = Math.max(p.decay * Math.pow(2, 1 - 2 * level), 1);

    // -- kick: bass rising above its recent level -----------------------------
    const bass = frame.band(BASS_LO, BASS_HI);
    const kick = bassHitNorm(Math.max(0, bass - bassAvg(bass, BASS_ATTACK_MS)));

    // -- is bass running? level relative to its loud-part level ---------------
    bassLvl = bass + (bassLvl - bass) * lib.decay(BASS_LEVEL_MS);
    bassPeak = Math.max(bassLvl, bassPeak * lib.decay(PROFILE_MS));
    const bassThere = bassPeak > 0 ? clamp01((bassLvl / bassPeak - 0.15) / 0.35) : 0; // 0 below -16 dB, 1 from -6 dB

    // -- gate: onsets pass on a kick, are damped between kicks ---------------
    const gate = gateHold(clamp01(kick / Math.max(p.gateThr, 1e-3)));
    const kickWeight = p.bassFocus * bassThere;
    const trigger = hit * lib.lerp(1, gate, kickWeight);

    light = Math.max(Math.pow(trigger, gamma), light * lib.decay(halfLife));

    return {
      light,
      hue: p.hue,
      plots: { onset: hit, kick, gate, "bass there": bassThere, "energy avg": level, trigger },
    };
  };
}
