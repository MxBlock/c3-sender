// Laser out: stereo audio as an XY picture on an ILDAWaveX16 laser DAC.
//
//   AudioFeed.onStereo(l, r, sampleRate) --> LaserOut.push()
//     --> resampled to the point rate, left = X, right = Y
//     --> ILW-UDP POINTS packets --> gateway (C3 / T-Dongle) --> UDP --> DAC
//
// ILW-UDP v1 (ILDAWaveX16 firmware, port 45457): the sender sets the pace,
// the DAC buffers a few tens of milliseconds and plays at its own clock.
//   CONFIG   0x49 0x01 version fmt flags pps/100(u16 LE)
//   POINTS   0x49 0x02 count point[count]           (count <= 255)
//   CONTROL  0x49 0x03 command                      (0 = stop)
// Point format XYRGB8: x(i16 LE) y(i16 LE) r g b.
//
// Safety: the picture size is limited (size), and the beam is blanked after
// `holdMs` of silence, so a quiet input never parks a lit dot on one spot.
// The DAC also clamps every rate to its own saved scanner limit.

import { store } from "./store.js";

import { ShapeEngine, hsvRgb } from "./laser-shapes.js";

export const MAX_PPP = 200;
const FRAME_FPS = 40;        // shape modes: frames per second
const SEAM_GLIDE = 0.05;     // part of a frame used to glide from the end of the last one
const DARK_MOVE_PTS = 12;

export const ILW = {
  MAGIC: 0x49,
  CONFIG: 1, POINTS: 2, CONTROL: 3,
  VERSION: 1,
  FMT_XYRGB8: 5,
  CFG_OUTPUT_ENABLE: 0x01, CFG_CLEAR_BUFFER: 0x02,
  CMD_STOP: 0,
  PORT: 45457,
};
const POINT_BYTES = 7;

export const LASER_DEFAULTS = {
  enabled: false,
  mode: "xy",        // display mode, see LASER_MODES in laser-shapes.js
  minBright: 0.15,   // colour "wie die LEDs": the laser never gets darker than this (0..1)
  ledDelayMs: 0,     // the LEDs are delayed by this much, to meet the laser (its buffers are slower)
  // Colour calibration of the laser modules (applied last, in every mode):
  // a diode only lights above a threshold, different for R, G and B; without
  // it dimmed colours lose a channel and the hue tips over.
  //   out = level * (thr + (1 - thr) * in^gamma), and 0 stays 0 (dark).
  thrR: 0, thrG: 0, thrB: 0,        // 0..0.6: where the colour starts to glow
  lvlR: 1, lvlG: 1, lvlB: 1,        // 0..1: white balance
  gamma: 1,
  colorMode: "fixed", // fixed (`color`) | rainbow | leds (the colour the LED devices get right now)
  link: "wifi",      // wifi: ILW-UDP through the gateway | usb: straight to the board's USB-C
  ip: "192.168.168.53",
  port: ILW.PORT,
  pps: 30000,
  ppp: 200,          // points per packet: one UDP datagram, must stay under the
                     // 1500-byte WLAN MTU (7 B/point -> <= 209), the DAC drops fragments
  size: 0.5,         // 0..1 of the full DAC range
  gain: 1,           // input gain before size
  intensity: 0.5,    // shape modes: how strongly the music moves the picture
  auto: true,        // auto level: scale the recent peak of the input to `size`
  offX: 0, offY: 0,  // -1..1 of the full range
  swap: false, invX: false, invY: false,
  color: "#00ff00",
  bright: 1,         // 0..1
  blank: 0.02,       // input level (0..1) below which the beam goes dark
  holdMs: 150,       // ... after this long
  leadMs: 40,        // blanked points sent ahead at start: margin against WLAN/browser
                     // hiccups, and at the same time the constant delay of the picture
};

export function configPacket(pps, flags = ILW.CFG_OUTPUT_ENABLE | ILW.CFG_CLEAR_BUFFER) {
  const pps100 = Math.max(1, Math.min(65535, Math.round(pps / 100)));
  return Uint8Array.of(ILW.MAGIC, ILW.CONFIG, ILW.VERSION, ILW.FMT_XYRGB8, flags, pps100 & 0xff, pps100 >> 8);
}

export function controlPacket(cmd) {
  return Uint8Array.of(ILW.MAGIC, ILW.CONTROL, cmd);
}

// pts: Int16Array [x, y, ...] and Uint8Array [r, g, b, ...] of `n` points.
export function pointsPacket(xy, rgb, n) {
  if (n < 1 || n > 255) throw new Error("ILW POINTS: 1..255 points");
  const out = new Uint8Array(3 + n * POINT_BYTES);
  out[0] = ILW.MAGIC; out[1] = ILW.POINTS; out[2] = n;
  const dv = new DataView(out.buffer);
  for (let i = 0, o = 3; i < n; i++, o += POINT_BYTES) {
    dv.setInt16(o, xy[2 * i], true);
    dv.setInt16(o + 2, xy[2 * i + 1], true);
    out[o + 4] = rgb[3 * i];
    out[o + 5] = rgb[3 * i + 1];
    out[o + 6] = rgb[3 * i + 2];
  }
  return out;
}

export function parseIp(text) {
  const m = /^\s*(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\s*$/.exec(text || "");
  if (!m) return null;
  const ip = m.slice(1).map(Number);
  return ip.every((v) => v <= 255) ? ip : null;
}

function hexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  const v = m ? parseInt(m[1], 16) : 0x00ff00;
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

const clamp16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v));

export class LaserOut {
  // send(ip4, port, payload: Uint8Array) -> bool   (false: not sent)
  // ledColor: () => ({ r, g, b }) 0..1, the colour going to the LEDs right now
  // hasLight: () => whether a light calculation is running (else the shapes
  // follow the bass instead of the light output)
  constructor({ send, storage = store, ledColor = null, hasLight = null }) {
    this.ledColor = ledColor;
    this.hasLight = hasLight;
    this.sendUdp = send;
    this.storage = storage;
    this.cfg = { ...LASER_DEFAULTS, ...storage.get("laser", {}) };
    if (this.cfg.rainbow) this.cfg.colorMode = "rainbow";   // older setting
    delete this.cfg.rainbow;
    this.running = false;
    this.resetStream();
    this.stats = { points: 0, packets: 0, failed: 0, blanked: 0 };
  }

  set(key, value) {
    this.cfg[key] = value;
    this.storage.set("laser", this.cfg);
    if (this.running && key === "pps") this.sendConfig();
    // new picture: next frame at once, and the jump to it dark
    if (key === "mode") { this.frame = null; this.lastU = undefined; this.wasLit = false; this.pos = 0; }
  }

  resetStream() {
    this.pos = 0;            // read position (input samples) into [prev, block...]
    this.prevL = 0;
    this.prevR = 0;
    this.quietPts = 0;       // points in a row below the blank level
    this.n = 0;              // points waiting in the current packet
    this.xy = new Int16Array(2 * 255);
    this.rgb = new Uint8Array(3 * 255);
    this.lastX = 0;
    this.lastY = 0;
    this.lastU = undefined;  // shape modes: last point in unit coordinates
    this.env = 0;            // peak envelope of the input (auto level)
    this.wasLit = false;
    this.darkMove = 0;       // points still to send dark after the beam comes back
    this.shapes = new ShapeEngine();
    this.ptAcc = 0;          // shape modes: fractional points carried between blocks
    this.frame = null;
    this.fi = 0;
    this.hue = 0;
  }

  // Over USB the address is not used (the link goes to the board itself).
  get ip() { return this.cfg.link === "usb" ? [0, 0, 0, 0] : parseIp(this.cfg.ip); }

  sendConfig() {
    const ip = this.ip;
    if (!ip) return false;
    return this.sendUdp(ip, this.cfg.port, configPacket(this.cfg.pps));
  }

  start() {
    if (!this.ip) throw new Error("Laser: ungültige IP-Adresse");
    this.resetStream();
    this.running = true;
    this.stats = { points: 0, packets: 0, failed: 0, blanked: 0 };
    this.sendConfig();
    this.cfgSentAt = performance.now();
    // A blanked lead-in at the centre: the DAC then runs this far ahead of
    // the browser and rides out short main-thread stalls.
    const lead = Math.round(this.cfg.pps * this.cfg.leadMs / 1000);
    for (let i = 0; i < lead; i++) this.emit(this.offsetX(), this.offsetY(), false);
    this.flush();
  }

  stop() {
    if (!this.running) return;
    this.flush();
    this.running = false;
    const ip = this.ip;
    if (ip) this.sendUdp(ip, this.cfg.port, controlPacket(ILW.CMD_STOP));
  }

  offsetX() { return clamp16(this.cfg.offX * 32767); }
  offsetY() { return clamp16(this.cfg.offY * 32767); }

  // One block of stereo audio (any length, any sample rate).
  push(l, r, sampleRate) {
    if (!this.running || l.length === 0) return;
    const c = this.cfg;
    if (c.mode && c.mode !== "xy") return this.pushShape(l, r, sampleRate);
    this.hue = (this.hue + l.length / sampleRate * 0.15) % 1;
    const step = sampleRate / c.pps;              // input samples per point
    let peak = 0;
    for (let i = 0; i < l.length; i++) {
      const v = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      if (v > peak) peak = v;
    }
    // Peak envelope: follows a rise at once, falls with ~3 s time constant.
    this.env = peak > this.env ? peak : this.env * Math.exp(-l.length / sampleRate / 3);
    const norm = c.auto ? 1 / Math.max(this.env, 0.02) : 1;
    const amp = 32767 * c.size * c.gain * norm;
    const ox = c.offX * 32767, oy = c.offY * 32767;
    const sx = c.invX ? -1 : 1, sy = c.invY ? -1 : 1;
    const holdPts = Math.round(c.pps * c.holdMs / 1000);
    const n = l.length;
    // Combined sequence: index 0 = last sample of the previous block,
    // index k = l[k - 1]. Interpolate linearly between neighbours.
    let pos = this.pos;
    while (pos < n) {
      const i = Math.floor(pos), f = pos - i;
      const l0 = i === 0 ? this.prevL : l[i - 1], l1 = l[i];
      const r0 = i === 0 ? this.prevR : r[i - 1], r1 = r[i];
      let a = l0 + (l1 - l0) * f;
      let b = r0 + (r1 - r0) * f;
      if (c.swap) { const t = a; a = b; b = t; }
      const level = Math.max(Math.abs(a), Math.abs(b));
      this.quietPts = level < c.blank ? this.quietPts + 1 : 0;
      let lit = this.quietPts < holdPts;
      // The beam comes back somewhere else: first points dark, so the jump
      // from the old position is not drawn as a line.
      if (lit && !this.wasLit) this.darkMove = DARK_MOVE_PTS;
      this.wasLit = lit;
      if (lit && this.darkMove > 0) { this.darkMove--; lit = false; }
      this.emit(clamp16(ox + sx * a * amp), clamp16(oy + sy * b * amp), lit);
      pos += step;
    }
    this.pos = pos - n;
    this.prevL = l[n - 1];
    this.prevR = r[n - 1];
  }

  // Shape modes: points from the current frame, as many as the audio block
  // is long at the point rate (the same pacing as XY), a new frame whenever
  // the current one is drawn.
  pushShape(l, r, sampleRate) {
    const c = this.cfg, sh = this.shapes;
    sh.feed(l, r, sampleRate);
    this.ptAcc += l.length * c.pps / sampleRate;
    let k = Math.floor(this.ptAcc);
    this.ptAcc -= k;
    const holdPts = Math.round(c.pps * c.holdMs / 1000);
    this.quietPts = sh.peak < c.blank ? this.quietPts + k : 0;
    const F = Math.max(32, Math.round(c.pps / FRAME_FPS));
    const amp = 32767 * c.size;
    const ox = c.offX * 32767, oy = c.offY * 32767;
    const sx = c.invX ? -1 : 1, sy = c.invY ? -1 : 1;
    while (k-- > 0) {
      if (!this.frame || this.fi >= this.frame.length / 2) {
        if (!this.frame || this.frame.length !== 2 * F) this.frame = new Float32Array(2 * F);
        const L = this.ledColor?.();
        const light = L && this.hasLight?.() !== false ? Math.max(L.r, L.g, L.b) : null;
        sh.frame(c.mode, F, F / c.pps, this.frame, c.intensity ?? 0.5, light);
        this.fi = 0;
        // The new frame may start a bit away from where the last one ended:
        // glide over the first part instead of jumping.
        // (After a mode switch or the lead-in: from the last DAC position.)
        if (this.lastU === undefined) {
          let u = amp ? (this.lastX - ox) / amp * sx : 0, v = amp ? (this.lastY - oy) / amp * sy : 0;
          if (c.swap) { const t = u; u = v; v = t; }
          this.lastU = Math.max(-1, Math.min(1, u)); this.lastV = Math.max(-1, Math.min(1, v));
        }
        this.seamU = this.lastU - this.frame[0];
        this.seamV = this.lastV - this.frame[1];
      }
      const g = Math.max(0, 1 - this.fi / (F * SEAM_GLIDE));
      let a = this.frame[2 * this.fi] + this.seamU * g, b = this.frame[2 * this.fi + 1] + this.seamV * g;
      a = a < -1 ? -1 : a > 1 ? 1 : a;
      b = b < -1 ? -1 : b > 1 ? 1 : b;
      this.lastU = a; this.lastV = b;
      if (c.swap) { const t = a; a = b; b = t; }
      this.hue = (sh.time * 0.15 + this.fi / F) % 1;
      this.fi++;
      let lit = this.quietPts < holdPts;
      if (lit && !this.wasLit) this.darkMove = DARK_MOVE_PTS;
      this.wasLit = lit;
      if (lit && this.darkMove > 0) { this.darkMove--; lit = false; }
      this.emit(clamp16(ox + sx * a * amp), clamp16(oy + sy * b * amp), lit);
    }
  }

  emit(x, y, lit) {
    const i = this.n;
    this.xy[2 * i] = x;
    this.xy[2 * i + 1] = y;
    if (lit) {
      const [cr, cg, cb] = this.calibrated(this.pointColor());
      this.rgb[3 * i] = cr; this.rgb[3 * i + 1] = cg; this.rgb[3 * i + 2] = cb;
    } else {
      this.rgb[3 * i] = 0; this.rgb[3 * i + 1] = 0; this.rgb[3 * i + 2] = 0;
      this.stats.blanked++;
    }
    this.lastX = x; this.lastY = y;
    if (++this.n >= Math.max(1, Math.min(MAX_PPP, this.cfg.ppp | 0))) this.flush();
  }

  // Lookup tables per channel, rebuilt when the calibration changes.
  calibrated([r, g, b]) {
    const c = this.cfg;
    const key = `${c.thrR},${c.thrG},${c.thrB},${c.lvlR},${c.lvlG},${c.lvlB},${c.gamma}`;
    if (this._calKey !== key) {
      this._calKey = key;
      const gm = Math.max(0.2, Math.min(4, +c.gamma || 1));
      const lut = (thr, lvl) => {
        const t = Math.max(0, Math.min(0.9, +thr || 0)), l = Math.max(0, Math.min(1, lvl ?? 1));
        return Uint8Array.from({ length: 256 }, (_, v) => v === 0 ? 0 : Math.round(255 * l * (t + (1 - t) * Math.pow(v / 255, gm))));
      };
      this._cal = [lut(c.thrR, c.lvlR), lut(c.thrG, c.lvlG), lut(c.thrB, c.lvlB)];
    }
    const [lr, lg, lb] = this._cal;
    return [lr[r], lg[g], lb[b]];
  }

  pointColor() {
    const c = this.cfg, k = Math.max(0, Math.min(1, c.bright));
    if (c.colorMode === "rainbow") return hsvRgb(this.hue, 1, k);
    if (c.colorMode === "leds" && this.ledColor) {
      const l = this.ledColor();
      const m = Math.max(l.r, l.g, l.b), floor = Math.max(0, Math.min(1, c.minBright ?? 0));
      if (m >= floor && m > 0) return [Math.round(255 * k * l.r), Math.round(255 * k * l.g), Math.round(255 * k * l.b)];
      // below the minimum: same hue, lifted to the minimum (no hue when black: the fixed colour)
      const [hr, hg, hb] = m > 0.001 ? [l.r / m, l.g / m, l.b / m] : hexRgb(c.color).map((v) => v / 255);
      return [Math.round(255 * k * floor * hr), Math.round(255 * k * floor * hg), Math.round(255 * k * floor * hb)];
    }
    return this.rgbCache();
  }

  rgbCache() {
    const key = this.cfg.color + "|" + this.cfg.bright;
    if (this._rgbKey !== key) {
      const k = Math.max(0, Math.min(1, this.cfg.bright));
      this._rgb = hexRgb(this.cfg.color).map((v) => Math.round(v * k));
      this._rgbKey = key;
    }
    return this._rgb;
  }

  flush() {
    // USB: the same CONFIG again every second, without CLEAR. The board takes
    // it as a keep-alive; after a board restart or a long gap it switches the
    // output back on by itself. (Over UDP not: firmware without the keep-alive
    // would clear its buffer.)
    if (this.cfg.link === "usb" && this.running) {
      const now = performance.now();
      if (!(now - this.cfgSentAt < 1000)) {
        this.cfgSentAt = now;
        const ip = this.ip;
        if (ip) this.sendUdp(ip, this.cfg.port, configPacket(this.cfg.pps, ILW.CFG_OUTPUT_ENABLE));
      }
    }
    if (this.n === 0) return;
    const ip = this.ip;
    const pkt = pointsPacket(this.xy, this.rgb, this.n);
    if (ip && this.sendUdp(ip, this.cfg.port, pkt)) { this.stats.packets++; this.stats.points += this.n; }
    else this.stats.failed += this.n;
    this.n = 0;
  }
}
