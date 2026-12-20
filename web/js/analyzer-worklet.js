// Runs on the audio thread (AudioWorklet). Every hop (hopMs of audio, exact
// to the sample -- no timer jitter, not throttled when the tab is hidden) it
// posts one analysis frame for the most recent `fftSize` samples:
//
//   { mag: Float32Array(fftSize / 2), rms: number, octaves: Float32Array(9) }
//
// mag[k] is the amplitude at k * sampleRate / fftSize Hz (Blackman window,
// scaled so a full-scale sine reads ~1.0). rms is over the same samples.
//
// octaves[j] is the amplitude in the octave 31.25 * 2^j .. 31.25 * 2^(j+1) Hz
// (j = 0..8, i.e. 31 Hz .. 16 kHz), from a filter bank in the time domain,
// not from the FFT: each band is a 4th-order bandpass (two biquads) followed
// by an envelope whose time constant fits the band's width. So the 31-62 Hz
// band is really one octave wide (the FFT has ~2 blurred bins there) and
// reacts in ~30 ms, while the top bands react within ~1 ms. Scaled like mag:
// a full-scale sine in the middle of a band reads ~1.0.
//
// Self-contained on purpose: worklet modules can't share the page's imports.

class HopAnalyzer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { hopMs = 10, fftSize = 2048 } = (options && options.processorOptions) || {};
    if (fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) throw new Error("fftSize must be a power of two");
    const n = fftSize;
    this.n = n;
    this.hop = Math.max(1, Math.round(sampleRate * hopMs / 1000));
    this.untilHop = this.hop;
    this.ring = new Float32Array(n); // last n samples; `pos` = oldest = next write
    this.pos = 0;
    this.re = new Float32Array(n);
    this.im = new Float32Array(n);

    this.window = new Float32Array(n);
    let windowSum = 0;
    for (let i = 0; i < n; i++) {
      const x = (2 * Math.PI * i) / n;
      this.window[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
      windowSum += this.window[i];
    }
    this.scale = 2 / windowSum;

    // FFT tables: bit-reversal permutation + twiddle factors e^(-2*pi*i*t/n).
    const bits = Math.log2(n);
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.initOctaves();

    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (let t = 0; t < n / 2; t++) {
      this.cos[t] = Math.cos((2 * Math.PI * t) / n);
      this.sin[t] = -Math.sin((2 * Math.PI * t) / n);
    }
  }

  // RBJ band-pass biquads (constant 0 dB peak), two in series per octave.
  initOctaves() {
    const N = 9, LO = 31.25;
    const nyq = sampleRate / 2;
    this.nOct = N;
    this.coef = new Float64Array(N * 5);   // b0 b2 a1 a2 (b1 = 0), + envelope coefficient
    this.state = new Float64Array(N * 8);  // x1 x2 y1 y2 for stage 1 and stage 2
    this.env = new Float64Array(N);        // smoothed mean square
    this.octaves = new Float32Array(N);
    for (let j = 0; j < N; j++) {
      const lo = LO * 2 ** j, hi = Math.min(LO * 2 ** (j + 1), nyq * 0.95);
      const f0 = Math.sqrt(lo * hi);
      // Two identical 2nd-order stages: each a bit wider than an octave, so the
      // cascade's -3 dB points land near the octave edges.
      const bwOct = Math.log2(hi / lo) * 1.55;
      const w0 = (2 * Math.PI * f0) / sampleRate;
      const alpha = Math.sin(w0) * Math.sinh((Math.LN2 / 2) * bwOct * (w0 / Math.sin(w0)));
      const a0 = 1 + alpha;
      this.coef[j * 5 + 0] = alpha / a0;               // b0 (b2 = -b0)
      this.coef[j * 5 + 1] = (-2 * Math.cos(w0)) / a0;  // a1
      this.coef[j * 5 + 2] = (1 - alpha) / a0;          // a2
      // Envelope: one-pole on the squared output, time constant ~1.5 periods
      // of the band's width (shorter is just ripple), at least 1 ms.
      const tau = Math.max(1.5 / (hi - lo), 0.001);
      this.coef[j * 5 + 3] = Math.exp(-1 / (tau * sampleRate));
    }
  }

  filterSample(x) {
    const { coef, state, env, nOct } = this;
    for (let j = 0; j < nOct; j++) {
      const c = j * 5, b0 = coef[c], a1 = coef[c + 1], a2 = coef[c + 2], k = coef[c + 3];
      const st = j * 8;
      // stage 1
      let y = b0 * (x - state[st + 1]) - a1 * state[st + 2] - a2 * state[st + 3];
      state[st + 1] = state[st]; state[st] = x;
      state[st + 3] = state[st + 2]; state[st + 2] = y;
      // stage 2
      const x2 = y;
      y = b0 * (x2 - state[st + 5]) - a1 * state[st + 6] - a2 * state[st + 7];
      state[st + 5] = state[st + 4]; state[st + 4] = x2;
      state[st + 7] = state[st + 6]; state[st + 6] = y;
      env[j] = y * y + (env[j] - y * y) * k;
    }
  }

  process(inputs) {
    const channels = inputs[0];
    const nCh = channels ? channels.length : 0; // 0 while the source is silent/disconnected
    const len = nCh ? channels[0].length : 128;
    const ring = this.ring;
    const mask = this.n - 1;
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (let c = 0; c < nCh; c++) s += channels[c][i];
      const x = nCh > 1 ? s / nCh : s;
      ring[this.pos] = x;
      this.filterSample(x);
      this.pos = (this.pos + 1) & mask;
      if (--this.untilHop === 0) {
        this.untilHop = this.hop;
        this.analyze();
      }
    }
    return true;
  }

  analyze() {
    const { n, ring, re, im, window, rev, cos, sin, pos } = this;
    const mask = n - 1;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const s = ring[(pos + i) & mask];
      sumSq += s * s;
      re[rev[i]] = s * window[i];
    }
    im.fill(0);

    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0, t = 0; j < half; j++, t += step) {
          const a = start + j;
          const b = a + half;
          const xr = re[b] * cos[t] - im[b] * sin[t];
          const xi = re[b] * sin[t] + im[b] * cos[t];
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }

    const mag = new Float32Array(n / 2);
    const scale = this.scale;
    for (let k = 0; k < mag.length; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
    const octaves = new Float32Array(this.nOct);
    for (let j = 0; j < this.nOct; j++) octaves[j] = Math.sqrt(2 * this.env[j]); // rms -> sine amplitude
    this.port.postMessage({ mag, rms: Math.sqrt(sumSq / n), octaves }, [mag.buffer, octaves.buffer]);
  }
}

registerProcessor("hop-analyzer", HopAnalyzer);

// Raw stereo tap for the laser (XY): posts { l, r } Float32Array blocks of
// `block` frames, left and right exactly as they arrived. A mono source
// gives l === r (a diagonal line). Output is silence.
class XyTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { block = 256 } = (options && options.processorOptions) || {};
    this.block = block;
    this.l = new Float32Array(block);
    this.r = new Float32Array(block);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const L = input[0];
    const R = input.length > 1 ? input[1] : input[0];
    for (let i = 0; i < L.length; i++) {
      this.l[this.n] = L[i];
      this.r[this.n] = R[i];
      if (++this.n === this.block) {
        this.port.postMessage({ l: this.l, r: this.r }, [this.l.buffer, this.r.buffer]);
        this.l = new Float32Array(this.block);
        this.r = new Float32Array(this.block);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor("xy-tap", XyTap);
