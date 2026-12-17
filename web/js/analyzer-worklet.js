// Runs on the audio thread (AudioWorklet). Every hop (hopMs of audio, exact
// to the sample -- no timer jitter, not throttled when the tab is hidden) it
// posts one analysis frame for the most recent `fftSize` samples:
//
//   { mag: Float32Array(fftSize / 2), rms: number }
//
// mag[k] is the amplitude at k * sampleRate / fftSize Hz (Blackman window,
// scaled so a full-scale sine reads ~1.0). rms is over the same samples.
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
    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (let t = 0; t < n / 2; t++) {
      this.cos[t] = Math.cos((2 * Math.PI * t) / n);
      this.sin[t] = -Math.sin((2 * Math.PI * t) / n);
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
      ring[this.pos] = nCh > 1 ? s / nCh : s;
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
    this.port.postMessage({ mag, rms: Math.sqrt(sumSq / n) }, [mag.buffer]);
  }
}

registerProcessor("hop-analyzer", HopAnalyzer);
