// "Farbe vom Bildschirm": takes the colour of one spot of the shared screen
// (e.g. the per-song background of Spotify's "Now playing" view) and uses it
// as the light colour. The calculation still decides the brightness; only hue
// and saturation come from the screen.
//
// The video of the screen/tab share is kept at low rate (2 fps) and only read
// here, a few times a second, into a small canvas. Nothing leaves the page.

import { store } from "./store.js";
import { hsvToRgb } from "./lib.js";

const SAMPLE_MS = 500;      // how often the spot is read
const FADE_MS = 800;        // new song colour: blend over this long
const SPOT = 0.03;          // averaged square, as a fraction of the frame width

function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return { h: (h + 360) % 360, s: max > 0 ? d / max : 0, v: max };
}

export class ScreenColor {
  constructor({ preview, swatch, onChange } = {}) {
    this.preview = preview;          // <canvas>: the shared screen, click = spot
    this.swatch = swatch;            // element showing the picked colour
    this.onChange = onChange || (() => {});
    const saved = store.get("screenColor", {});
    this.enabled = Boolean(saved.enabled);
    this.spot = { x: saved.x ?? 0.5, y: saved.y ?? 0.5 };
    this.video = null;
    this.timer = null;
    this.target = { r: 1, g: 1, b: 1 };   // full-brightness colour from the screen
    this.from = { r: 1, g: 1, b: 1 };
    this.current = { r: 1, g: 1, b: 1 };
    this.fadeStart = 0;
    this.have = false;
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    if (preview) preview.addEventListener("click", (ev) => {
      const r = preview.getBoundingClientRect();
      this.spot = { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height };
      this.save();
      this.sample();
    });
  }

  get active() { return this.enabled && this.video !== null && this.have; }

  save() { store.set("screenColor", { enabled: this.enabled, ...this.spot }); }

  setEnabled(on) {
    this.enabled = on;
    this.save();
    this.onChange();
  }

  // The video track of the current screen/tab share, or null.
  attach(track) {
    this.detach();
    if (!track) return;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    video.play().catch(() => {});
    this.video = video;
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.onChange();
  }

  detach() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.video) { this.video.srcObject = null; this.video = null; }
    this.have = false;
    this.onChange();
  }

  sample() {
    const v = this.video;
    if (!v || !v.videoWidth) return;
    const w = 320, h = Math.round((320 * v.videoHeight) / v.videoWidth);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.ctx.drawImage(v, 0, 0, w, h);
    const half = Math.max(1, Math.round((SPOT * w) / 2));
    const cx = Math.round(this.spot.x * w), cy = Math.round(this.spot.y * h);
    const x0 = Math.max(0, cx - half), y0 = Math.max(0, cy - half);
    const img = this.ctx.getImageData(x0, y0, Math.min(w - x0, 2 * half), Math.min(h - y0, 2 * half)).data;
    let r = 0, g = 0, b = 0;
    const n = img.length / 4;
    for (let i = 0; i < img.length; i += 4) { r += img[i]; g += img[i + 1]; b += img[i + 2]; }
    const hsv = rgbToHsv(r / n / 255, g / n / 255, b / n / 255);
    const full = {};
    hsvToRgb(hsv.h, hsv.s, 1, full);                      // brightness comes from the calculation
    if (!this.have || Math.abs(full.r - this.target.r) + Math.abs(full.g - this.target.g) + Math.abs(full.b - this.target.b) > 0.02) {
      this.from = this.have ? { ...this.current } : full;
      this.target = full;
      this.fadeStart = performance.now();
    }
    this.have = true;
    if (this.swatch) {
      this.swatch.style.background = `rgb(${Math.round(full.r * 255)},${Math.round(full.g * 255)},${Math.round(full.b * 255)})`;
      this.swatch.title = `Farbton ${Math.round(hsv.h)}°, Sättigung ${Math.round(hsv.s * 100)} %`;
    }
    this.drawPreview(w, h, cx, cy, half);
  }

  drawPreview(w, h, cx, cy, half) {
    const p = this.preview;
    if (!p || p.offsetParent === null) return;   // hidden
    if (p.width !== w || p.height !== h) { p.width = w; p.height = h; }
    const c = p.getContext("2d");
    c.drawImage(this.canvas, 0, 0);
    c.lineWidth = 2;
    c.strokeStyle = "#000";
    c.strokeRect(cx - half - 2, cy - half - 2, 2 * half + 4, 2 * half + 4);
    c.strokeStyle = "#fff";
    c.strokeRect(cx - half, cy - half, 2 * half, 2 * half);
  }

  // Calculation colour in (0..1) -> same brightness in the screen's colour.
  apply(r, g, b) {
    if (!this.active) return null;
    const t = Math.min(1, (performance.now() - this.fadeStart) / FADE_MS);
    const c = this.current;
    c.r = this.from.r + (this.target.r - this.from.r) * t;
    c.g = this.from.g + (this.target.g - this.from.g) * t;
    c.b = this.from.b + (this.target.b - this.from.b) * t;
    const v = Math.max(r, g, b);
    return [c.r * v, c.g * v, c.b * v];
  }
}
