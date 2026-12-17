// live-system: everything from today that held up, in one calculation.
//
// What made it in, and why (Max' verdicts in brackets):
//   body     log-bands-oct: log sum of the 9 filter-bank octaves, contrast,
//            punch, S-shaped rise, tempo-timed release   ["works ridiculously well"]
//   flash    onset-flash-level: flash on onsets, fade + gamma follow the
//            averaged loudness                            [liked, part of log-level]
//   gate     rave v2: while bass runs and the music is hard, only onsets on a
//            kick pass (the kick GATES, it does not set the height)
//   hardness one knob that scales all timing together     [asked for]
//   auto     the music sets hardness itself: tempo, bass punch, bass weight,
//            loudness. Stabilised by a session memory, so a quiet passage in a
//            hard set does not flip the look           [old systems re-guessed
//            the genre every 10 s -> wild output]
//   headroom normal ceiling 0.9, 1.0 only for accents, soft knee [asked for]
//
// Left out on purpose: flow-morph's float/breathing layer and melody
// detection ["not it", fragile], fixed genre modes.
//
//   h_auto  = 2 * (0.3 tempo + 0.25 pulse + 0.25 bass + 0.2 loud) - 1        in -1..1
//   h_sess  = slow memory of h_auto; h_auto may deviate only +-hold from it
//   h       = clip(Hardness + Auto * (1.9 h_stable - 0.6))  lofi ~-0.5, rock ~0, hard techno ~+0.5
//   response runs on 2h (t = h + 0.5), so the knob has room beyond the music
//   body    = Srise( lerp(s, contrast(s), k(t)) ^ (punch * 1.4^h) )
//   flash   = level flash of (onset gated by kick), decay * 4^-h
//   light   = limit( wb(t) body  (+)  wf(t) flash )      (+) = screen: a + b - ab

const BAND_LO = 31.25, N_BANDS = 9;
const BPM_MIN = 60, BPM_MAX = 200;
const ACF_N = 400, ACF_EVERY = 25;
// Hardness axis: the knob range -1..1, with the typical music at -0.5 (lofi),
// 0 (rock / AC/DC), +0.5 (hard techno), so there is room both ways. Fitted to
// Max' second test (auto 1.0: knob lofi -1.0, AC/DC -0.2, hard techno +0.75
// on the previous scale). The response runs on 2*h, i.e. h = +-0.5 is what
// +-1 was before, and +-1 goes beyond (extrapolated, with safety limits).
const AUTO_SPREAD = 1.9, AUTO_BIAS = -0.6;

export const params = {
  hardness: {
    label: "Hardness", value: 0, min: -1, max: 1, step: 0.05,
    hint: "Your offset on top of the automatic hardness. Typical music lands at -0.5 (lofi), 0 (rock), +0.5 (hard techno); the rest is room.",
  },
  auto: {
    label: "Auto (music)", value: 1, min: 0, max: 1, step: 0.05,
    hint: "How much the music itself sets hardness (tempo, density, bass, loudness). 0 = only the knob above.",
  },
  sessionHold: {
    label: "Session hold", value: 0.35, min: 0.05, max: 1, step: 0.05,
    hint: "How far a single passage may move hardness away from what the session has been like. Small = stable look, 1 = follows every passage.",
  },
  sessionMem: {
    label: "Session memory", value: 3, min: 0.5, max: 20, step: 0.5, unit: "min",
    hint: "Half-life of the session memory. A really different song (tempo change) is adopted ~10x faster.",
  },
  balance: {
    label: "Body ↔ flash", value: 0, min: -1, max: 1, step: 0.05,
    hint: "Shift between smooth body (whole spectrum) and onset flashes. 0 = chosen by hardness.",
  },
  kickFocus: {
    label: "Kick focus", value: 0.8, min: 0, max: 1, step: 0.05,
    hint: "In hard music with bass: how strongly flashes between kicks are suppressed.",
  },
  ceiling: {
    label: "Ceiling", value: 0.9, min: 0.5, max: 1, step: 0.01,
    hint: "Normal maximum. Up to 1.0 only for accents (headroom refills in ~8 s).",
  },
  range: {
    label: "Range", value: 15, min: 5, max: 40, step: 1, unit: "dB",
    hint: "Body: dB below each octave's own peak that count as 0. Smaller = more contrast.",
  },
  hue: { label: "Hue", value: 280, min: 0, max: 360, step: 1, unit: "°" },
};

export function create({ lib, hopMs }) {
  const { clamp01, decay, lerp } = lib;
  const soft = (lo, hi, x) => 1 / (1 + Math.exp(-6 * ((x - (lo + hi) / 2) / (hi - lo))));
  const smoothstep = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };

  const edges = [];
  for (let i = 0; i <= N_BANDS; i++) edges.push(BAND_LO * 2 ** i);
  const peak = new Float32Array(N_BANDS).fill(-120);
  const x = new Float32Array(N_BANDS);

  // --- tempo from the rises of the bass octaves (kick); the log sum's rises
  //     also catch off-beat hats and lock onto 2/3 or 3/2 of the tempo ------
  const ring = new Float32Array(ACF_N), cen = new Float32Array(ACF_N);
  let pos = 0, frames = 0, prevS = 0, beatMs = 500, beatConf = 0;
  const lagMin = Math.round(60000 / BPM_MAX / hopMs), lagMax = Math.round(60000 / BPM_MIN / hopMs);
  const estimate = () => {
    let mean = 0;
    for (let i = 0; i < ACF_N; i++) mean += ring[i];
    mean /= ACF_N;
    let zero = 0;
    for (let i = 0; i < ACF_N; i++) { cen[i] = ring[(pos + i) % ACF_N] - mean; zero += cen[i] * cen[i]; }
    if (zero <= 1e-12) { beatConf = 0; return; }
    let best = -Infinity, bestLag = 0, bestR = 0;
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let r = 0;
      for (let i = lag; i < ACF_N; i++) r += cen[i] * cen[i - lag];
      r /= zero;
      const score = r * Math.exp(-0.5 * (Math.log2(60000 / (lag * hopMs) / 135) / 1.0) ** 2);
      if (score > best) { best = score; bestLag = lag; bestR = r; }
    }
    beatConf = clamp01(bestR);
    if (best > 0.05) beatMs = bestLag * hopMs;
  };
  const beatAvg = lib.smoother(3000, 500);
  const confAvg = lib.smoother(3000, 0);

  // --- character features ------------------------------------------------------
  const densAvg = lib.smoother(3000, 0.5);
  const bassAvg = lib.smoother(3000, 0);
  const rmsAvg = lib.smoother(3000, 0);
  const hAutoAvg = lib.smoother(2000, 0);
  const bpmLong = lib.smoother(20000, Math.log(128));
  let hSess = 0, seconds = 0, novelSm = 0;

  // --- body ----------------------------------------------------------------------
  let lo = 0, hi = 1, y1 = 0, y2 = 0;

  // --- flash -------------------------------------------------------------------
  const onset = lib.onset();
  const loudness = lib.normalizer();
  const loudAvg = lib.smoother();
  let flash = 0, flashSm = 0, gate = 0, riseRef = 6, sinceKick = 1e9;
  let bassLvl = 0, bassPeak = 0;

  // --- headroom ------------------------------------------------------------------
  const lightAvg = lib.smoother(1000);
  let reserve = 1, hitRef = 0.6;
  const silence = lib.smoother(500, 0);

  return (frame, p) => {
    const useOct = frame.octaves && frame.octaves.length >= N_BANDS;

    const oct = (j) => (useOct ? frame.octaves[j] : frame.band(edges[j], edges[j + 1]));

    // ===== analysis: octaves -> log sum ========================================
    const kPeak = decay(10000);
    let s = 0, active = 0;
    for (let j = 0; j < N_BANDS; j++) {
      const amp = useOct ? frame.octaves[j] : frame.band(edges[j], edges[j + 1]);
      const L = 20 * Math.log10(amp + 1e-9);
      peak[j] = L > peak[j] ? L : L + (peak[j] - L) * kPeak;
      x[j] = clamp01((L - peak[j] + p.range) / p.range);
      s += x[j];
      active += soft(0.3, 0.7, x[j]);
    }
    s /= N_BANDS;

    const lowDb = 20 * Math.log10(oct(0) + oct(1) + oct(2) + 1e-9);
    const rise = Math.max(0, lowDb - prevS); prevS = lowDb;
    ring[pos] = rise;
    pos = (pos + 1) % ACF_N;
    if (++frames % ACF_EVERY === 0 && frames >= ACF_N) estimate();
    const beat = beatAvg(beatMs);
    const conf = confAvg(beatConf);
    const bpm = 60000 / beat;

    // ===== character: how hard is this music? =================================
    const low = oct(0) + oct(1) + oct(2), mid = oct(4) + oct(5) + oct(6);
    const tempoF = lerp(0.5, soft(90, 150, bpm), soft(0.1, 0.35, conf));  // weak beat: tempo counts less
    // pulse: how hard the bass punches (mean dB rise per second), calm music ~0
    // (only rises > 3 dB per hop count: noise wobbles, kicks jump)
    const pulse = soft(3, 25, densAvg(Math.max(0, rise - 3) * 1000 / hopMs));
    const bassW = soft(-0.6, 0.3, Math.log10((bassAvg(low) + 1e-9) / (mid + 1e-9)));
    const loudAbs = soft(-32, -14, 20 * Math.log10(rmsAvg(frame.rms) + 1e-9));
    const hAuto = hAutoAvg(2 * (0.3 * tempoF + 0.25 * pulse + 0.25 * bassW + 0.2 * loudAbs) - 1);

    // session: slow memory; a passage may deviate only +-hold, unless the tempo
    // really changed for a while (new song style) -> adopt quickly
    const audible = frame.rms > 1e-4;
    if (audible) seconds += hopMs / 1000;
    const warm = 1 - Math.exp(-seconds / 60);
    const bpmDiff = Math.abs(Math.log(bpm) - bpmLong(Math.log(bpm))) / Math.log(1.2);
    novelSm = lerp(clamp01(bpmDiff * conf * 2 - 0.5), novelSm, decay(20000));
    const hold = lerp(1, p.sessionHold, warm * (1 - novelSm));
    const hStable = hSess + Math.max(-hold, Math.min(hold, hAuto - hSess));
    if (audible) {
      const k = decay(60000 * p.sessionMem * lerp(0.05, 1, warm * warm) / (1 + 9 * novelSm));
      hSess = hAuto + (hSess - hAuto) * k;
    }
    // Calibration from Max' first test (knob needed: lofi -0.65, AC/DC -0.45,
    // hard techno +0.3): auto was too hard on average and too narrow -> shift
    // down and stretch.
    const h = Math.max(-1, Math.min(1, p.hardness + p.auto * (AUTO_SPREAD * hStable + AUTO_BIAS)));
    const hr = 2 * h;                                        // response hardness, -2..2
    const tr = h + 0.5;                                      // -0.5..1.5 (extrapolates)
    const t = clamp01(tr);                                   // for weights and blends
    const speed = Math.pow(4, -hr);                          // flash decay

    // ===== body: log-bands ==================================================
    const kW = decay(1500);                                  // fixed: a faster window made hard music jittery
    lo = s < lo ? s : s + (lo - s) * kW;
    hi = s > hi ? s : s + (hi - s) * kW;
    const c = clamp01((s - lo) / Math.max(hi - lo, 0.08));
    const v = Math.pow(lerp(s, c, lerp(0.6, 1, t)), 1.8 * Math.pow(1.4, hr));
    // rise/fall as shares of a beat; soft end much slower than before
    // ("lofi: attack too fast" even at -0.65)
    const att = beat * Math.exp(lerp(Math.log(0.6), Math.log(0.06), tr)) / 5.6;
    const rel = Math.max(30, beat * Math.exp(lerp(Math.log(0.7), Math.log(0.18), tr)));
    y1 = v > y1 ? v + (y1 - v) * decay(att) : v + (y1 - v) * decay(rel);
    y2 = y1 > y2 ? y1 + (y2 - y1) * decay(att) : y1;

    // ===== flash: level, gated by the kick in hard music ======================
    const hit = onset(frame.mag);
    bassLvl = low + (bassLvl - low) * decay(800);
    bassPeak = Math.max(bassLvl, bassPeak * decay(60000));
    const bassThere = bassPeak > 0 ? clamp01((bassLvl / bassPeak - 0.15) / 0.35) : 0;
    // Kick = a jump of the bass octaves (dB per hop) that is large compared
    // with the recent jumps, and not sooner than 0.45 beat after the last
    // one. The refractory time locks the flashes to the beat grid; rumble and
    // off-beat bass wobble cannot fire in between ("hard techno just goes
    // crazy without any connection").
    riseRef = Math.max(rise, riseRef * decay(2000));
    sinceKick += hopMs;
    let kick = 0;
    if (rise > 2.5 && rise > 0.45 * riseRef && sinceKick > 0.45 * beat) {
      kick = clamp01(rise / riseRef);
      sinceKick = 0;
    }
    gate = Math.max(kick ? 1 : 0, gate * decay(40));
    const wGate = p.kickFocus * bassThere * smoothstep((t - 0.45) / 0.4);
    // hard + bass: the kick itself triggers (height from the kick, at least
    // 0.8, so every beat is a clear hit); otherwise onsets, gated
    const kickHit = kick ? Math.max(0.8, kick) : 0;
    const trig = lerp(hit * lerp(1, gate, wGate), kickHit, wGate);
    const level = loudAvg(loudness(frame.rms), 4000);
    const fGamma = lerp(3.4, 1, level);
    const fHalf = Math.max(200 * speed * Math.pow(2, 1 - 2 * level), 25);
    flash = Math.max(Math.pow(trig, fGamma), flash * decay(fHalf));
    // below the hard end the flash is rounded (attack), so it reads as a
    // pulse, not a strobe ("AC/DC: flashes too much, strobe-like")
    flashSm = flash > flashSm ? flash + (flashSm - flash) * decay(lerp(70, 0, smoothstep((t - 0.4) / 0.5))) : flash;

    // ===== mix: soft = body, hard = flash ====================================
    const mixT = clamp01(t + 0.5 * p.balance);
    // flashes only take over in the upper half (mid = mostly body, little flash)
    const wb = lerp(1, 0.55, mixT), wf = lerp(0.12, 1, smoothstep((mixT - 0.25) / 0.65));
    const b = y2 * wb, f = flashSm * wf;
    let light = b + f - b * f;

    // ===== headroom: 0.9, 1.0 only for accents ==============================
    const accent = clamp01((hit / hitRef - 1.15) / 0.3) * smoothstep((level - 0.6) / 0.3);
    if (hit > 0.3) hitRef = hit + (hitRef - hit) * decay(4000);
    const plateau = smoothstep((lightAvg(light) - 0.6) / 0.25);
    const ceil0 = p.ceiling * (1 - 0.1 * plateau);
    const spend = Math.min(accent, reserve) * smoothstep((light - 0.75 * ceil0) / (0.25 * ceil0));
    reserve = clamp01(reserve - spend * hopMs / 300 + hopMs / 8000);
    const ceil = ceil0 + (1 - ceil0) * spend;
    const knee = 0.75 * ceil;
    if (light > knee) light = knee + (ceil - knee) * Math.tanh((light - knee) / (ceil - knee));
    light *= silence(frame.rms > 1e-4 ? 1 : 0);

    return {
      light,
      hue: p.hue,
      plots: {
        body: b,
        flash: f,
        hardness: (h + 1) / 2,
        "auto (now)": (hAuto + 1) / 2,
        session: (hSess + 1) / 2,
        "bpm / 200": bpm / 200,
        "kick gate": gate * wGate,
        headroom: reserve,
      },
    };
  };
}
