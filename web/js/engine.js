// The engine: a rolling window of analysis frames, the calculation running
// over it, and everything the calculation produced. No DOM, no audio APIs --
// frames are pushed in (push()), colors come out (onOutput).
//
// All per-frame storage is a ring of `size` slots sharing one index: the
// spectrum and rms that came in, and the r/g/b/light/plots the calculation
// made of them. `head` is the slot the next frame goes into, which is also
// the oldest one, so reading slots head, head+1, ... (mod size) walks the
// window oldest -> newest.
//
// Keeping the *inputs* is what makes live editing work: whenever the code
// or a slider changes, replay() runs the new calculation over the same last
// few seconds of audio, so the charts show immediately what it would have
// done -- and its internal state is warm when it takes over.

import { makeLib } from "./lib.js";
import { CalcRunner } from "./calc.js";

export const MAX_PLOTS = 8;
export const N_OCTAVES = 9; // frame.octaves: 31.25 * 2^j .. 31.25 * 2^(j+1) Hz, from the worklet's filter bank

export class Engine {
  constructor({ hopMs = 10, windowMs = 8000, fftSize = 2048, sampleRate = 48000 } = {}) {
    this.hopMs = hopMs;
    this.fftSize = fftSize;
    this.nBins = fftSize / 2;
    this.size = Math.round(windowMs / hopMs);
    this.sampleRate = sampleRate;

    this.mags = new Float32Array(this.size * this.nBins);
    this.rms = new Float32Array(this.size);
    this.octs = new Float32Array(this.size * N_OCTAVES);
    this.red = new Float32Array(this.size);
    this.green = new Float32Array(this.size);
    this.blue = new Float32Array(this.size);
    this.light = new Float32Array(this.size);
    this.plots = new Map(); // name -> Float32Array(size), filled by the calculation

    this.head = 0;
    this.hops = 0;        // frames received since start (drives frame.time)
    this.looping = false; // true: stop recording, cycle through the window instead
    this.loopPos = 0;     // frames since `head` while looping

    // Comparison: extra calculations that run on the same frames as the main
    // one, only for display (they never reach the devices). Each entry:
    // { def, values, runner, light, r, g, b } with per-slot Float32Arrays.
    this.compare = [];

    this.def = null;      // compiled calculation (see calc.js)
    this.values = {};
    this.runner = null;
    this.onOutput = null; // (r, g, b) each 0..1, once per hop
    this.version = 0;     // bumped whenever anything drawable changed

    const engine = this;
    this.frame = {
      mag: this.mags.subarray(0, this.nBins),
      rms: 0,
      time: 0,
      octaves: this.octs.subarray(0, N_OCTAVES),
      band(loHz, hiHz) { return engine.lib.band(this.mag, loHz, hiHz); },
    };
    this.setSampleRate(sampleRate);
  }

  get binHz() { return this.sampleRate / this.fftSize; }

  // The slot holding "now": the newest frame, or the loop position.
  get current() {
    const offset = this.looping ? this.loopPos : this.size - 1;
    return (this.head + offset) % this.size;
  }

  context() {
    return {
      hopMs: this.hopMs,
      sampleRate: this.sampleRate,
      fftSize: this.fftSize,
      nBins: this.nBins,
      binHz: this.binHz,
      lib: this.lib,
    };
  }

  // Bin frequencies depend on the audio device's rate; old frames are
  // meaningless at a new rate, so the window is cleared.
  setSampleRate(sampleRate) {
    const changed = sampleRate !== this.sampleRate;
    this.sampleRate = sampleRate;
    this.lib = makeLib({ hopMs: this.hopMs, binHz: this.binHz, nBins: this.nBins });
    if (changed) {
      this.mags.fill(0);
      this.rms.fill(0);
      this.octs.fill(0);
      this.replay();
      this.replayCompare();
    }
  }

  // Switches to a new compiled calculation. Returns null on success, or the
  // CalcError if it fails on the recorded window -- in which case the
  // previous calculation keeps running untouched.
  setCalc(def, values) {
    const previous = { def: this.def, values: this.values };
    this.def = def;
    this.values = values;
    const error = this.replay();
    if (error && previous.def) {
      this.def = previous.def;
      this.values = previous.values;
      this.replay();
    }
    return error;
  }

  setValues(values) {
    this.values = values;
    return this.replay();
  }

  // Replaces the comparison set: [{ def, values }] (null entries = empty slot).
  // Returns one error (or null) per entry, from running it over the window.
  setCompare(list) {
    this.compare = list.map((c) => c && {
      def: c.def, values: c.values, runner: null,
      light: new Float32Array(this.size), r: new Float32Array(this.size),
      g: new Float32Array(this.size), b: new Float32Array(this.size),
    });
    return this.replayCompare();
  }

  replayCompare() {
    const first = this.hops - this.size;
    const errors = this.compare.map((c) => {
      if (!c) return null;
      c.runner = new CalcRunner(c.def, this.context(), c.values);
      c.light.fill(0); c.r.fill(0); c.g.fill(0); c.b.fill(0);
      for (let k = 0; k < this.size; k++) this.runCompare(c, (this.head + k) % this.size, first + k);
      return c.runner.error;
    });
    this.version++;
    return errors;
  }

  runCompare(c, slot, hopIndex) {
    const frame = this.frame;
    frame.mag = this.mags.subarray(slot * this.nBins, (slot + 1) * this.nBins);
    frame.rms = this.rms[slot];
    frame.octaves = this.octs.subarray(slot * N_OCTAVES, (slot + 1) * N_OCTAVES);
    frame.time = (hopIndex * this.hopMs) / 1000;
    const out = c.runner.step(frame);
    c.light[slot] = out.light; c.r[slot] = out.r; c.g[slot] = out.g; c.b[slot] = out.b;
  }

  // Fresh instance of the calculation, run over the whole window.
  replay() {
    this.plots.clear();
    this.version++;
    if (!this.def) {
      this.runner = null;
      this.red.fill(0); this.green.fill(0); this.blue.fill(0); this.light.fill(0);
      return null;
    }
    const runner = new CalcRunner(this.def, this.context(), this.values);
    this.runner = runner;
    const first = this.hops - this.size;
    for (let k = 0; k < this.size; k++) this.run((this.head + k) % this.size, first + k);
    return runner.error;
  }

  // Runs the calculation on one slot and stores what it returned.
  run(slot, hopIndex) {
    const frame = this.frame;
    frame.mag = this.mags.subarray(slot * this.nBins, (slot + 1) * this.nBins);
    frame.rms = this.rms[slot];
    frame.octaves = this.octs.subarray(slot * N_OCTAVES, (slot + 1) * N_OCTAVES);
    frame.time = (hopIndex * this.hopMs) / 1000;
    const out = this.runner.step(frame);
    this.red[slot] = out.r;
    this.green[slot] = out.g;
    this.blue[slot] = out.b;
    this.light[slot] = out.light;
    for (const series of this.plots.values()) series[slot] = 0;
    const plots = out.plots;
    if (plots) {
      for (const name in plots) {
        let series = this.plots.get(name);
        if (!series) {
          if (this.plots.size >= MAX_PLOTS) continue;
          series = new Float32Array(this.size);
          this.plots.set(name, series);
        }
        const value = +plots[name];
        series[slot] = value === value ? value : 0; // NaN -> 0
      }
    }
  }

  // One analysis frame from the audio thread. This is the clock of the
  // whole app: calculation and light output both advance from here.
  push(mag, rms, octaves) {
    if (this.looping) {
      this.loopPos = (this.loopPos + 1) % this.size;
    } else {
      const slot = this.head;
      this.mags.set(mag, slot * this.nBins);
      this.rms[slot] = rms;
      if (octaves) this.octs.set(octaves, slot * N_OCTAVES);
      else this.octs.fill(0, slot * N_OCTAVES, (slot + 1) * N_OCTAVES);
      this.head = (slot + 1) % this.size;
      if (this.runner) this.run(slot, this.hops);
      for (const c of this.compare) if (c) this.runCompare(c, slot, this.hops);
      this.hops++;
    }
    this.version++;
    if (this.onOutput) {
      const now = this.current;
      this.onOutput(this.red[now], this.green[now], this.blue[now]);
    }
  }

  // Loop the recorded window instead of taking in new audio -- the same few
  // seconds over and over, for comparing settings against identical input.
  setLooping(looping) {
    if (looping === this.looping) return;
    this.looping = looping;
    this.loopPos = 0;
    this.version++;
  }

  get error() { return this.runner ? this.runner.error : null; }
}
