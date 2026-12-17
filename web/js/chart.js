// Canvas views: a rolling time-series chart, a spectrum and a spectrogram.
// Both are passive -- main.js calls draw() from its animation-frame loop
// whenever the engine has something new.

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Read once: getComputedStyle per series per frame is surprisingly expensive.
const THEME = {
  grid: cssVar("--gridline"),
  muted: cssVar("--muted"),
  playhead: cssVar("--text-secondary"),
  text: cssVar("--text"),
  series: ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5"].map(cssVar),
};
const FONT = "11px system-ui, sans-serif";
const DASHES = [[], [6, 4], [2, 3]];
const PAD = { left: 30, right: 10, top: 10, bottom: 20 }; // shared, so all charts line up

const dbOf = (amplitude) => 20 * Math.log10(amplitude + 1e-9);
const hzLabel = (hz) => (hz >= 1000 ? (hz / 1000).toFixed(hz >= 10000 ? 0 : 1).replace(".0", "") + "k" : String(Math.round(hz)));
const agoLabel = (seconds, digits) => (seconds ? "-" + seconds.toFixed(digits) + "s" : "now");

// "-8s ... now" under a chart whose window is `windowS` seconds wide.
function drawTimeAxis(ctx, size, windowS) {
  const plotW = size.w - PAD.left - PAD.right;
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  for (let t = 0; t <= 4; t++) {
    const secondsAgo = windowS * (1 - t / 4);
    ctx.fillText(agoLabel(secondsAgo, secondsAgo % 1 ? 1 : 0), PAD.left + (t / 4) * plotW, size.h - PAD.bottom + 5);
  }
}

// Vertical line across the plot area (playhead, hover).
function vLine(ctx, size, x, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x, PAD.top);
  ctx.lineTo(x, size.h - PAD.bottom);
  ctx.stroke();
}

// Color + dash for the i-th line of a chart: five validated colors, then
// the same five dashed, so up to 15 lines stay distinguishable.
export function seriesStyle(i) {
  return {
    color: THEME.series[i % THEME.series.length],
    dash: DASHES[Math.floor(i / THEME.series.length) % DASHES.length],
  };
}

// Sizes a canvas to its wrapper (device-pixel sharp) and keeps it that way.
function fitCanvas(wrap, height, onResize) {
  const canvas = document.createElement("canvas");
  wrap.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const size = { w: 0, h: height };
  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    size.w = Math.max(50, wrap.clientWidth);
    canvas.width = Math.round(size.w * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.height = height + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    onResize();
  };
  new ResizeObserver(resize).observe(wrap);
  resize();
  return { canvas, ctx, size };
}

function makeTooltip(wrap) {
  const el = document.createElement("div");
  el.className = "tooltip";
  wrap.appendChild(el);
  return {
    show(lines, x, maxX) {
      el.replaceChildren(...lines.map((text, i) => {
        const row = document.createElement(i === 0 ? "div" : "strong");
        row.textContent = text;
        row.style.display = "block";
        return row;
      }));
      el.style.left = Math.max(0, Math.min(x + 12, maxX - el.offsetWidth - 4)) + "px";
      el.style.opacity = 1;
    },
    hide() { el.style.opacity = 0; },
  };
}

// Rolling time-series chart, y fixed to 0..1.
//
// getView() -> null (nothing to show) or:
//   { size, start, hopMs, series: [{ label, data, color, dash?, width? }], playhead }
// `data` are rings of `size` values; `start` is the index of the oldest one.
// `playhead` is a position 0..size-1 from the left, or null for "now = right edge".
export function createTimeChart(wrap, getView, { height = 160 } = {}) {
  let hoverX = null;
  let stale = true;
  const { canvas, ctx, size } = fitCanvas(wrap, height, () => { stale = true; });
  const tooltip = makeTooltip(wrap);

  const plotW = () => size.w - PAD.left - PAD.right;
  const yFor = (v) => {
    const bottom = size.h - PAD.bottom;
    return bottom - (v > 0 ? (v < 1 ? v : 1) : 0) * (bottom - PAD.top);
  };

  canvas.addEventListener("pointermove", (ev) => { hoverX = ev.clientX - canvas.getBoundingClientRect().left; stale = true; });
  canvas.addEventListener("pointerleave", () => { hoverX = null; stale = true; tooltip.hide(); });

  function draw() {
    stale = false;
    const view = getView();
    const { w, h } = size;
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = THEME.grid;
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    for (const v of [0, 0.5, 1]) {
      const y = Math.round(yFor(v)) + 0.5;
      ctx.moveTo(PAD.left, y);
      ctx.lineTo(w - PAD.right, y);
    }
    ctx.stroke();

    ctx.fillStyle = THEME.muted;
    ctx.font = FONT;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillText("1", PAD.left - 6, yFor(1));
    ctx.fillText("0", PAD.left - 6, yFor(0));

    if (!view) {
      ctx.textAlign = "center";
      ctx.fillText("no signal yet", w / 2, h / 2);
      tooltip.hide();
      return;
    }

    const n = view.size;
    const xFor = (i) => PAD.left + (i / (n - 1)) * plotW();
    drawTimeAxis(ctx, size, (n * view.hopMs) / 1000);

    ctx.lineJoin = "round";
    for (const s of view.series) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width || 1.5;
      ctx.setLineDash(s.dash || []);
      ctx.beginPath();
      const data = s.data;
      for (let i = 0, j = view.start; i < n; i++, j++) {
        if (j === n) j = 0;
        if (i === 0) ctx.moveTo(xFor(0), yFor(data[j])); else ctx.lineTo(xFor(i), yFor(data[j]));
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    if (view.playhead != null) vLine(ctx, size, xFor(view.playhead), THEME.playhead, 1.5);

    const i = hoverX == null ? -1 : Math.round(((hoverX - PAD.left) / plotW()) * (n - 1));
    if (i < 0 || i >= n) { tooltip.hide(); return; }
    vLine(ctx, size, xFor(i), THEME.muted, 1);
    const lines = [agoLabel(((n - 1 - i) * view.hopMs) / 1000, 2)];
    for (const s of view.series) lines.push(s.label + " " + s.data[(view.start + i) % n].toFixed(3));
    tooltip.show(lines, hoverX, w);
  }

  return {
    draw,
    // true when the chart must repaint even though the data is unchanged (resize / hover)
    get stale() { return stale; },
  };
}

// Spectrum of the current frame: log frequency axis, dB amplitude.
// getView() -> null or { mag: Float32Array, binHz }.
// Hovering shows the frequency under the cursor -- handy for picking band edges.
export function createSpectrum(wrap, getView, { height = 160, minHz = 30, maxHz = 16000, minDb = -80 } = {}) {
  let hoverX = null;
  let stale = true;
  const { canvas, ctx, size } = fitCanvas(wrap, height, () => { stale = true; });
  const tooltip = makeTooltip(wrap);
  const color = THEME.series[2];
  const logSpan = Math.log(maxHz / minHz);

  const plotW = () => size.w - PAD.left - PAD.right;
  const xForHz = (hz) => PAD.left + (Math.log(hz / minHz) / logSpan) * plotW();
  const hzForX = (x) => minHz * Math.exp(((x - PAD.left) / plotW()) * logSpan);
  const yForDb = (db) => {
    const bottom = size.h - PAD.bottom;
    const v = 1 - Math.max(minDb, Math.min(0, db)) / minDb;
    return bottom - v * (bottom - PAD.top);
  };

  canvas.addEventListener("pointermove", (ev) => { hoverX = ev.clientX - canvas.getBoundingClientRect().left; stale = true; });
  canvas.addEventListener("pointerleave", () => { hoverX = null; stale = true; tooltip.hide(); });

  function draw() {
    stale = false;
    const view = getView();
    const { w, h } = size;
    const bottom = h - PAD.bottom;
    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT;
    ctx.lineWidth = 1;

    ctx.strokeStyle = THEME.grid;
    ctx.fillStyle = THEME.muted;
    ctx.beginPath();
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    for (const hz of [100, 1000, 10000]) {
      const x = Math.round(xForHz(hz)) + 0.5;
      ctx.moveTo(x, PAD.top);
      ctx.lineTo(x, bottom);
      ctx.fillText(hzLabel(hz) + " Hz", x, bottom + 5);
    }
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (const db of [0, minDb / 2, minDb]) {
      const y = Math.round(yForDb(db)) + 0.5;
      ctx.moveTo(PAD.left, y);
      ctx.lineTo(w - PAD.right, y);
      ctx.fillText(String(db), PAD.left - 6, y);
    }
    ctx.stroke();

    if (!view) { tooltip.hide(); return; }
    const { mag, binHz } = view;

    // One point per pixel column: the loudest bin that falls into it (low
    // columns span less than one bin and just repeat their nearest bin).
    ctx.beginPath();
    ctx.moveTo(PAD.left, bottom);
    const right = w - PAD.right;
    for (let x = PAD.left; x <= right; x++) {
      const lo = Math.min(mag.length - 1, Math.round(hzForX(x) / binHz));
      const hi = Math.min(mag.length, Math.max(lo + 1, Math.round(hzForX(x + 1) / binHz)));
      let peak = 0;
      for (let k = lo; k < hi; k++) if (mag[k] > peak) peak = mag[k];
      ctx.lineTo(x, yForDb(dbOf(peak)));
    }
    ctx.lineTo(right, bottom);
    ctx.closePath();
    ctx.globalAlpha = 0.25;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    if (hoverX == null || hoverX < PAD.left || hoverX > right) { tooltip.hide(); return; }
    vLine(ctx, size, hoverX, THEME.muted, 1);
    const hz = hzForX(hoverX);
    const k = Math.min(mag.length - 1, Math.round(hz / binHz));
    tooltip.show([Math.round(hz) + " Hz", mag[k].toFixed(4) + "  (" + dbOf(mag[k]).toFixed(0) + " dB)"], hoverX, w);
  }

  return { draw, get stale() { return stale; } };
}

// Spectrogram of the whole window: time left -> right (the same axis as the
// time charts), log frequency bottom -> top, loudness as color.
// getView() -> null or { mags, nBins, size, start, hops, binHz, hopMs, playhead }:
// `mags` is the engine's ring of `size` spectra, `start` the oldest slot,
// `hops` the frame counter (only slots added since the last draw are repainted).
const SPECTROGRAM_STOPS = [  // dark surface -> purple -> magenta -> orange -> pale yellow
  [0, [26, 26, 25]], [0.25, [59, 15, 112]], [0.5, [140, 41, 129]],
  [0.75, [222, 73, 104]], [0.9, [254, 159, 109]], [1, [252, 253, 191]],
];

function colormap(steps = 256) {
  const lut = new Uint8ClampedArray(steps * 3);
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    let k = 1;
    while (SPECTROGRAM_STOPS[k][0] < t) k++;
    const [t0, c0] = SPECTROGRAM_STOPS[k - 1];
    const [t1, c1] = SPECTROGRAM_STOPS[k];
    const f = (t - t0) / (t1 - t0);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = c0[c] + (c1[c] - c0[c]) * f;
  }
  return lut;
}

export function createSpectrogram(wrap, getView, { height = 160, minHz = 30, maxHz = 16000, minDb = -80, rows = 128 } = {}) {
  let hoverX = null, hoverY = null;
  let stale = true;
  const { canvas, ctx, size } = fitCanvas(wrap, height, () => { stale = true; });
  const tooltip = makeTooltip(wrap);
  const lut = colormap();
  const logSpan = Math.log(maxHz / minHz);

  // One image column per ring slot, `rows` log-spaced frequency rows (row 0 = top).
  const image = document.createElement("canvas");
  const imageCtx = image.getContext("2d");
  let pixels = null, rowBins = null, painted = -1, layout = "";

  const plotW = () => size.w - PAD.left - PAD.right;
  const plotH = () => size.h - PAD.top - PAD.bottom;
  const yForHz = (hz) => PAD.top + (1 - Math.log(hz / minHz) / logSpan) * plotH();
  const hzForY = (y) => minHz * Math.exp((1 - (y - PAD.top) / plotH()) * logSpan);

  function prepare(view) {
    const key = view.size + "/" + view.nBins + "/" + view.binHz;
    if (key === layout) return;
    layout = key;
    image.width = view.size;
    image.height = rows;
    pixels = imageCtx.createImageData(view.size, rows);
    rowBins = new Int32Array(rows * 2);
    for (let r = 0; r < rows; r++) {
      const hiHz = minHz * Math.exp((1 - r / rows) * logSpan);
      const loHz = minHz * Math.exp((1 - (r + 1) / rows) * logSpan);
      const lo = Math.min(view.nBins - 1, Math.round(loHz / view.binHz));
      rowBins[r * 2] = lo;
      rowBins[r * 2 + 1] = Math.min(view.nBins, Math.max(lo + 1, Math.round(hiHz / view.binHz)));
    }
    painted = -1;
  }

  function paintSlot(view, slot) {
    const { mags, nBins } = view;
    const base = slot * nBins;
    const data = pixels.data;
    for (let r = 0; r < rows; r++) {
      let peak = 0;
      for (let k = rowBins[r * 2], end = rowBins[r * 2 + 1]; k < end; k++) if (mags[base + k] > peak) peak = mags[base + k];
      const v = 1 - Math.max(minDb, Math.min(0, dbOf(peak))) / minDb;
      const c = Math.round(v * 255) * 3;
      const p = (r * view.size + slot) * 4;
      data[p] = lut[c]; data[p + 1] = lut[c + 1]; data[p + 2] = lut[c + 2]; data[p + 3] = 255;
    }
  }

  // Repaints only the slots that changed since the last draw (all of them
  // after a reset or a layout change). Looping adds no frames: nothing to do.
  function update(view) {
    prepare(view);
    const n = view.size;
    const fresh = painted < 0 || view.hops < painted ? n : Math.min(n, view.hops - painted);
    if (fresh === 0) return;
    for (let k = 1; k <= fresh; k++) paintSlot(view, (view.start - k + n) % n);  // newest = start - 1
    painted = view.hops;
    imageCtx.putImageData(pixels, 0, 0);
  }

  canvas.addEventListener("pointermove", (ev) => {
    const rect = canvas.getBoundingClientRect();
    hoverX = ev.clientX - rect.left;
    hoverY = ev.clientY - rect.top;
    stale = true;
  });
  canvas.addEventListener("pointerleave", () => { hoverX = hoverY = null; stale = true; tooltip.hide(); });

  function draw() {
    stale = false;
    const view = getView();
    const { w, h } = size;
    const bottom = h - PAD.bottom;
    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT;
    ctx.fillStyle = THEME.muted;

    if (view) {
      update(view);
      const n = view.size;
      const colW = plotW() / n;
      // Ring order: slots start..n-1 (oldest) on the left, then 0..start-1.
      ctx.imageSmoothingEnabled = false;
      const older = n - view.start;
      ctx.drawImage(image, view.start, 0, older, rows, PAD.left, PAD.top, older * colW, plotH());
      if (view.start > 0) ctx.drawImage(image, 0, 0, view.start, rows, PAD.left + older * colW, PAD.top, view.start * colW, plotH());
    }

    ctx.strokeStyle = THEME.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (const hz of [100, 1000, 10000]) {
      const y = Math.round(yForHz(hz)) + 0.5;
      ctx.moveTo(PAD.left - 3, y);
      ctx.lineTo(PAD.left, y);
      ctx.fillText(hzLabel(hz), PAD.left - 6, y);
    }
    ctx.stroke();

    if (!view) {
      ctx.textAlign = "center";
      ctx.fillText("no signal yet", w / 2, h / 2);
      tooltip.hide();
      return;
    }

    const n = view.size;
    drawTimeAxis(ctx, size, (n * view.hopMs) / 1000);

    const xFor = (i) => PAD.left + (i / (n - 1)) * plotW();
    if (view.playhead != null) vLine(ctx, size, xFor(view.playhead), THEME.text, 1.5);

    const i = hoverX == null ? -1 : Math.round(((hoverX - PAD.left) / plotW()) * (n - 1));
    if (i < 0 || i >= n || hoverY < PAD.top || hoverY > bottom) { tooltip.hide(); return; }
    vLine(ctx, size, xFor(i), THEME.muted, 1);
    const hz = hzForY(hoverY);
    const k = Math.min(view.nBins - 1, Math.round(hz / view.binHz));
    const amp = view.mags[((view.start + i) % n) * view.nBins + k];
    tooltip.show([agoLabel(((n - 1 - i) * view.hopMs) / 1000, 2),
      Math.round(hz) + " Hz  " + dbOf(amp).toFixed(0) + " dB"], hoverX, w);
  }

  return { draw, get stale() { return stale; } };
}
