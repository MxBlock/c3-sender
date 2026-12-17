// The earlier approach of flash-adaptive-decay, kept as its own calculation:
// intensity comes from the track's overall character (tempo, treble,
// loudness), not from the position within the track (breakdown vs. drop).
//
// Flash on every onset. The flash's shape slides continuously along one
// axis, "intensity" (0..1), which follows the music. There are no genres or
// categories, every value in between is its own blend:
//
//   intensity 0: hits ease in and float out, never fully on or off, and a
//                soft glow breathes underneath.
//   intensity 1: instant attack and a fast fade, like flash-decay. Each
//                flash is as bright as its onset is strong.
//   no music (speech): fades towards a nearly constant dim light.
//
// Intensity is the average of three smooth measures, each plotted:
// - tempo: BPM from the autocorrelation of the bass onsets (~5 s). It counts
//   only as much as the beat is regular ("beat", 0 = no beat at all).
// - treble: how much high-frequency content there is.
// - loud: how loud the signal is.
// Above the middle, intensity only rises as far as "kick" allows: the share
// of onset energy below 150 Hz. Fast treble without a boom stays moderate.
// Each one goes through a soft S-curve (no hard edges), so intensity never
// jumps. "music" = a regular beat or real bass (below 120 Hz). Speech has
// neither.

// Flash shape at intensity 0 -> 1 (everything in between is interpolated).
const ATTACK_MS = [120, 10];    // ease-in time of a hit
const RELEASE_MS = [700, 35];   // half-life of the fade
const PEAK = [0.65, 1];         // how high a hit goes
const RELEASE_CURVE = 1.6;      // >1: the shortest fades are kept for the very top of the intensity
const DRIFT_S = 7;              // period of the floating glow's slow breathing

// BPM estimation.
const BPM_MIN = 60, BPM_MAX = 200;
const BPM_PRIOR = 120;          // octave errors (70 vs 140) are settled towards this
const BPM_WINDOW = 512;         // frames of bass onsets looked at (~5 s)
const BPM_EVERY = 25;           // frames between estimates (~4 per second)

// S-curves: each measure is ~5% at the first value, 50% halfway and ~95% at the second.
const BPM_RANGE = [85, 140];
const BRIGHT_RANGE = [-1.7, -0.8];  // log10(treble / rest)
const LOUD_RANGE = [-24, -10];      // dBFS (RMS)
const BEAT_RANGE = [0.1, 0.3];      // beat regularity (autocorrelation peak)
const BASS_RANGE = [-0.3, 0.4];     // log10(bass / mids)
const KICK_RANGE = [0.05, 0.3];     // share of all onset energy that happens below 150 Hz
const FOLLOW_MS = 2500;             // how slowly the measures follow the music

export const params = {
  auto: {
    label: "Follow the music", value: true,
    hint: "On: intensity follows tempo, treble and loudness. Off: the Intensity slider sets it by hand.",
  },
  character: {
    label: "Intensity", value: 0.75, min: 0, max: 1, step: 0.05,
    hint: "0 = floating, 1 = sharp and flashy. With \"Follow the music\" on, it shifts what the music gives: 0.5 = unchanged, lower = floatier, higher = harsher.",
  },
  strength: {
    label: "Spread", value: 3, min: 0, max: 5, step: 0.1,
    hint: "With \"Follow the music\": how strongly the music moves intensity away from the middle. The three measures rarely all agree, so their average stays near 0.5; spread stretches it so calm music really reaches 0 and hard music really reaches 1. 0 = always the middle, 1 = unstretched, higher = reaches the ends sooner.",
  },
  float: {
    label: "Floating glow", value: 0.3, min: 0, max: 0.6, step: 0.05,
    hint: "Slowly breathing base light at low intensity, so the light is never fully off. Fades out as intensity rises.",
  },
  speech: {
    label: "Speech → dim light", value: true,
    hint: "Without a beat and without bass (speech, podcasts), hold a constant dim light instead of flashing. Experimental.",
  },
  speechLevel: {
    label: "Speech light level", value: 0.15, min: 0, max: 0.5, step: 0.01,
  },
  limit: {
    label: "Energy limiting", value: true,
    hint: "On: quiet passages are pushed down by the gamma below. Off: no limiting.",
  },
  energyAvg: {
    label: "Energy averaging", value: 10, min: 0, max: 180, step: 1, unit: "s",
    hint: "How slowly the loudness for the energy limiting follows the music. ~10-20 s = it compares whole sections (verse vs. drop), not single hits. The loudest part is remembered about twice as long.",
  },
  gamma: {
    label: "Gamma (quiet passages)", value: 3.2, min: 1, max: 5, step: 0.1,
    hint: "Used when energy limiting is on. light ^ gamma, sliding from 1 (loud) up to this value (quiet).",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib, hopMs }) {
  const { clamp01, lerp } = lib;
  // Logistic S-curve: smooth everywhere, never flat-clipped.
  const soft = ([lo, hi], x) => 1 / (1 + Math.exp(-6 * ((x - (lo + hi) / 2) / (hi - lo))));
  const between = ([a, b], t) => lerp(a, b, t);
  const betweenLog = ([a, b], t) => Math.exp(lerp(Math.log(a), Math.log(b), t));

  const onset = lib.onset();
  const kickFlux = lib.flux(0, 150);   // bass onsets, for the BPM and the kick share
  const allFlux = lib.flux();
  const loudness = lib.normalizer();   // rms relative to its recent peak
  const loudAvg = lib.smoother();
  // For the limiting: the reference peak fades slower than the averaging, or
  // a long quiet section would count as "loud" again after a few seconds.
  const sectionLoudness = lib.normalizer();
  const glowLevel = lib.smoother(400);  // what the floating glow breathes with

  const brightAvg = lib.smoother(FOLLOW_MS, BRIGHT_RANGE[0]);
  const rmsAvg = lib.smoother(FOLLOW_MS);
  const bassAvg = lib.smoother(FOLLOW_MS, BASS_RANGE[1]);
  const beatAvg = lib.smoother(FOLLOW_MS);
  const kickAvg = lib.smoother(FOLLOW_MS);
  const allAvg = lib.smoother(FOLLOW_MS);
  const logBpmAvg = lib.smoother(FOLLOW_MS, Math.log(BPM_PRIOR)); // log scale: a 70 <-> 140 flip glides
  const intensityAvg = lib.smoother(1500, 0.5);
  const musicAvg = lib.smoother(1500, 1);

  // -- BPM: autocorrelation of the bass onset curve -------------------------
  const ring = new Float32Array(BPM_WINDOW);
  const centered = new Float32Array(BPM_WINDOW);
  let ringPos = 0, frames = 0, bpm = BPM_PRIOR, beat = 0;
  const lagMin = Math.round(60000 / BPM_MAX / hopMs);
  const lagMax = Math.round(60000 / BPM_MIN / hopMs);
  const estimateBpm = () => {
    let mean = 0;
    for (let i = 0; i < BPM_WINDOW; i++) mean += ring[i];
    mean /= BPM_WINDOW;
    for (let i = 0; i < BPM_WINDOW; i++) centered[i] = ring[(ringPos + i) % BPM_WINDOW] - mean;
    const corr = (lag) => {
      let s = 0;
      for (let i = lag; i < BPM_WINDOW; i++) s += centered[i] * centered[i - lag];
      return s / (BPM_WINDOW - lag);
    };
    const zero = corr(0);
    if (zero <= 1e-12) { beat = 0; return; }
    let best = -Infinity, bestLag = 0, bestR = 0;
    for (let lag = lagMin; lag <= lagMax; lag++) {
      const r = corr(lag) / zero;
      const octaves = Math.log2(60000 / (lag * hopMs) / BPM_PRIOR);
      const score = r * Math.exp(-0.5 * (octaves / 0.7) ** 2);
      if (score > best) { best = score; bestLag = lag; bestR = r; }
    }
    beat = clamp01(bestR);
    if (beat > BEAT_RANGE[0]) bpm = 60000 / (bestLag * hopMs);
  };

  let held = 0, env = 0;

  return (frame, p) => {
    const hit = onset(frame.mag);
    const level = loudness(frame.rms);

    const kf = kickFlux(frame.mag);
    const kick = soft(KICK_RANGE, kickAvg(kf) / (allAvg(allFlux(frame.mag)) + 1e-12));
    ring[ringPos] = kf;
    ringPos = (ringPos + 1) % BPM_WINDOW;
    if (++frames % BPM_EVERY === 0 && frames >= BPM_WINDOW / 2) estimateBpm();

    // -- intensity, 0..1 --------------------------------------------------
    const beatF = soft(BEAT_RANGE, beatAvg(beat));
    const smoothBpm = Math.exp(logBpmAvg(Math.log(bpm)));
    const tempo = lerp(0.5, soft(BPM_RANGE, smoothBpm), beatF);  // weak beat: tempo counts less
    const treble = frame.band(4000, 12000) / (frame.band(40, 4000) + 1e-9);
    const bright = soft(BRIGHT_RANGE, brightAvg(Math.log10(treble + 1e-9)));
    const loud = soft(LOUD_RANGE, 20 * Math.log10(rmsAvg(frame.rms) + 1e-9));
    const bassRatio = frame.band(30, 120) / (frame.band(120, 4000) + 1e-9);
    const bass = soft(BASS_RANGE, bassAvg(Math.log10(bassRatio + 1e-9)));
    // Above the middle only as far as there is a kick to carry it: fast hats
    // without a "boom" stay moderate. Below the middle, the kick doesn't matter.
    const mix = (tempo + bright + loud) / 3 - 0.5;
    const followed = intensityAvg(0.5 + (mix > 0 ? mix * kick : mix));
    const c = p.auto ? clamp01(0.5 + (followed - 0.5) * p.strength + (p.character - 0.5)) : p.character;

    // -- music or speech? --------------------------------------------------
    const music = musicAvg(Math.max(beatF, bass));

    // -- envelope with this style ----------------------------------------
    held = Math.max(hit * between(PEAK, c), held * lib.decay(betweenLog(RELEASE_MS, c ** RELEASE_CURVE)));
    // The attack eases the rise in (and rounds off the fall) at low intensity
    // and shrinks to ATTACK_MS[1] at full intensity.
    env = held + (env - held) * lib.decay(lerp(ATTACK_MS[1], ATTACK_MS[0], (1 - c) * (1 - c)));

    // -- floating glow underneath -----------------------------------------
    const breathe = 0.75 + 0.25 * Math.sin((2 * Math.PI * frame.time) / DRIFT_S);
    const floor = p.float * (1 - c) * breathe * clamp01(glowLevel(level) * 1.5);
    let light = floor + (1 - floor) * env;

    const sectionLevel = loudAvg(sectionLoudness(frame.rms, Math.max(5000, 2000 * p.energyAvg)), 1000 * p.energyAvg);
    if (p.limit) light = Math.pow(light, lerp(p.gamma, 1, sectionLevel));

    // Speech: a constant dim light (only while there is sound at all).
    if (p.speech) light = lerp(p.speechLevel * (frame.rms > 1e-4 ? 1 : 0), light, music);

    return {
      light,
      hue: p.hue,
      plots: { onset: hit, intensity: c, "bpm / 200": smoothBpm / 200, beat, music, treble: bright, loud, kick },
    };
  };
}
