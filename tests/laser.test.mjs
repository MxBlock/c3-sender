// Laser out (web/js/laser.js): resampling, ILW packet layout, blanking.
//   node tests/laser.test.mjs
import assert from "node:assert/strict";
import { LaserOut, pointsPacket, configPacket, controlPacket, parseIp, ILW } from "../web/js/laser.js";
import { udpPacket, cobsEncode } from "../web/js/gateway.js";

const mem = { data: {}, get(k, f) { return k in this.data ? this.data[k] : f; }, set(k, v) { this.data[k] = v; } };

function capture(cfg = {}) {
  const sent = [];
  const laser = new LaserOut({ send: (ip, port, p) => { sent.push({ ip, port, p }); return true; }, storage: mem });
  Object.assign(laser.cfg, { leadMs: 0, auto: false, ...cfg });
  return { laser, sent };
}
const points = (sent) => sent.filter((s) => s.p[1] === ILW.POINTS);
const count = (sent) => points(sent).reduce((n, s) => n + s.p[2], 0);
const pt = (p, i) => {
  const dv = new DataView(p.buffer, p.byteOffset);
  const o = 3 + 7 * i;
  return { x: dv.getInt16(o, true), y: dv.getInt16(o + 2, true), r: p[o + 4], g: p[o + 5], b: p[o + 6] };
};

// Packet layouts
assert.deepEqual([...configPacket(30000)], [0x49, 1, 1, 5, 3, 300 & 255, 300 >> 8]);
assert.deepEqual([...controlPacket(0)], [0x49, 3, 0]);
assert.deepEqual(parseIp("192.168.168.53"), [192, 168, 168, 53]);
assert.equal(parseIp("1.2.3"), null);
assert.equal(parseIp("1.2.3.256"), null);
{
  const p = pointsPacket(Int16Array.of(-32768, 32767), Uint8Array.of(1, 2, 3), 1);
  assert.deepEqual([...p], [0x49, 2, 1, 0x00, 0x80, 0xff, 0x7f, 1, 2, 3]);
  assert.throws(() => pointsPacket(new Int16Array(512), new Uint8Array(768), 256));
}
// Gateway frame: no zero byte before the delimiter, body = ip port payload
{
  const f = udpPacket([10, 0, 0, 2], 45457, Uint8Array.of(0x49, 3, 0));
  assert.equal(f[f.length - 1], 0);
  assert.equal(f.subarray(0, -1).indexOf(0), -1);
  assert.ok(f.length >= 1 + 6 + 3 + 1);
  assert.ok(cobsEncode);
}

// Start sends CONFIG first; one second of 48 kHz audio gives `pps` points
{
  const { laser, sent } = capture({ pps: 30000, ppp: 100 });
  laser.start();
  assert.equal(sent[0].p[1], ILW.CONFIG);
  assert.equal(sent[0].port, 45457);
  const sr = 48000, block = 240;
  for (let k = 0; k < sr / block; k++) {
    const l = new Float32Array(block), r = new Float32Array(block);
    for (let i = 0; i < block; i++) { const t = (k * block + i) / sr; l[i] = Math.sin(2 * Math.PI * 100 * t); r[i] = Math.cos(2 * Math.PI * 100 * t); }
    laser.push(l, r, sr);
  }
  laser.stop();
  assert.ok(Math.abs(count(sent) - 30000) <= 1, "points for 1 s: " + count(sent));
  assert.ok(points(sent).every((s) => s.p[2] <= 100));
  assert.equal(sent.at(-1).p[1], ILW.CONTROL);
  // circle of radius size * 32767, lit
  const radius = 0.5 * 32767;
  for (const s of points(sent).slice(5, 10)) for (let i = 0; i < s.p[2]; i++) {
    const q = pt(s.p, i);
    assert.ok(Math.abs(Math.hypot(q.x, q.y) - radius) < radius * 0.02, `on the circle: ${q.x},${q.y}`);
    assert.deepEqual([q.r, q.g, q.b], [0, 255, 0]);
  }
}

// Left = X, right = Y; swap and invert
{
  const { laser, sent } = capture({ pps: 48000, ppp: 10, size: 1 });
  laser.start();
  laser.push(new Float32Array(20).fill(0.5), new Float32Array(20).fill(-0.25), 48000);
  laser.flush();
  const q = pt(points(sent)[1].p, 0);
  assert.equal(q.x, Math.round(0.5 * 32767));
  assert.equal(q.y, Math.round(-0.25 * 32767));
  laser.cfg.swap = true; laser.cfg.invY = true;
  laser.push(new Float32Array(20).fill(0.5), new Float32Array(20).fill(-0.25), 48000);
  laser.flush();
  const q2 = pt(points(sent).at(-1).p, 0);
  assert.equal(q2.x, Math.round(-0.25 * 32767));
  assert.equal(q2.y, Math.round(-0.5 * 32767));
}

// Silence blanks after holdMs, sound lights it again at once
{
  const { laser, sent } = capture({ pps: 10000, ppp: 50, holdMs: 100, blank: 0.02 });
  laser.start();
  laser.push(new Float32Array(48000 * 0.3), new Float32Array(48000 * 0.3), 48000); // 300 ms silence
  laser.flush();
  const all = points(sent).flatMap((s) => Array.from({ length: s.p[2] }, (_, i) => pt(s.p, i)));
  // first 12 points dark (jump from the centre), then lit until the hold runs out
  assert.ok(all.slice(0, 12).every((q) => q.g === 0) && all[12].g === 255);
  const firstDark = all.findIndex((q, i) => i >= 12 && q.g === 0);
  assert.ok(Math.abs(firstDark - 1000) <= 2, "dark after 100 ms: " + firstDark);
  assert.ok(all.slice(firstDark).every((q) => q.g === 0));
  const before = all.length;
  laser.push(new Float32Array(480).fill(0.5), new Float32Array(480).fill(0.5), 48000);
  laser.flush();
  const after = points(sent).flatMap((s) => Array.from({ length: s.p[2] }, (_, i) => pt(s.p, i))).slice(before);
  // the jump back is made dark (12 points), then the beam is on again
  assert.ok(after.slice(0, 12).every((q) => q.g === 0), "jump dark");
  assert.ok(after.slice(12).every((q) => q.g === 255), "lit after the jump");
}

// Auto level: quiet input (peak 0.1) is drawn at full `size`
{
  const { laser, sent } = capture({ pps: 48000, ppp: 100, size: 0.8, auto: true });
  laser.start();
  const l = new Float32Array(4800), r = new Float32Array(4800);
  for (let i = 0; i < l.length; i++) { l[i] = 0.1 * Math.sin(2 * Math.PI * i / 480); r[i] = 0.1 * Math.cos(2 * Math.PI * i / 480); }
  laser.push(l, r, 48000);
  laser.flush();
  const all = points(sent).flatMap((s) => Array.from({ length: s.p[2] }, (_, i) => pt(s.p, i)));
  const rad = Math.max(...all.map((q) => Math.hypot(q.x, q.y)));
  assert.ok(Math.abs(rad - 0.8 * 32767) < 0.8 * 32767 * 0.02, "auto radius " + rad);
}

// Lead-in: blanked centre points before the audio
{
  const { laser, sent } = capture({ pps: 30000, leadMs: 60, ppp: 255 });
  assert.ok(points(sent).every((s) => s.p[2] <= 200), "packets capped at 200 points (MTU)");
  laser.start();
  assert.equal(count(sent), 1800);
  assert.ok(points(sent).every((s) => pt(s.p, 0).g === 0));
}
console.log("laser tests ok");

// Shape modes: right point rate, inside the range, no big jumps (galvo safety)
{
  const { LASER_MODES, fft } = await import("../web/js/laser-shapes.js");
  // FFT sanity: a bin-aligned sine lands in its bin
  const re = Float32Array.from({ length: 64 }, (_, i) => Math.sin(2 * Math.PI * 5 * i / 64)), im = new Float32Array(64);
  fft(re, im);
  const mags = Array.from(re, (v, i) => Math.hypot(v, im[i]));
  assert.equal(mags.indexOf(Math.max(...mags.slice(0, 32))), 5);

  for (const [mode] of LASER_MODES.filter(([m]) => m !== "xy")) {
    const { laser, sent } = capture({ pps: 30000, ppp: 200, size: 0.6, mode, colorMode: mode === "hex" ? "rainbow" : "fixed" });
    laser.start();
    const sr = 48000, block = 128;
    for (let n = 0; n < sr; n += block) {
      const l = new Float32Array(block), r = new Float32Array(block);
      for (let i = 0; i < block; i++) {
        const t = (n + i) / sr;
        l[i] = 0.4 * Math.sin(2 * Math.PI * 110 * t) * (1 + Math.sin(2 * Math.PI * 2 * t)) / 2 + 0.2 * Math.sin(2 * Math.PI * 2500 * t);
        r[i] = l[i];
      }
      laser.push(l, r, sr);
    }
    laser.stop();
    const all = points(sent).flatMap((s) => Array.from({ length: s.p[2] }, (_, i) => pt(s.p, i)));
    assert.ok(Math.abs(all.length - 30000) <= 1, `${mode}: points ${all.length}`);
    let maxStep = 0, lit = 0;
    for (let i = 1; i < all.length; i++) maxStep = Math.max(maxStep, Math.hypot(all[i].x - all[i - 1].x, all[i].y - all[i - 1].y));
    for (const q of all) if (q.r || q.g || q.b) lit++;
    assert.ok(maxStep < 2500, `${mode}: max step ${maxStep.toFixed(0)}`);
    assert.ok(lit > 29000, `${mode}: lit ${lit}`);
    assert.ok(all.every((q) => Math.abs(q.x) <= 0.6 * 32767 + 1 && Math.abs(q.y) <= 0.6 * 32767 + 1), `${mode}: inside size`);
    console.log(`  ${mode}: max step ${maxStep.toFixed(0)}`);
  }
}

// Colour "wie die LEDs": the laser takes the current LED colour times brightness
{
  const led = { r: 1, g: 0.5, b: 0 };
  const sent = [];
  const laser = new LaserOut({ send: (ip, port, p) => { sent.push({ ip, port, p }); return true; }, storage: mem, ledColor: () => led });
  Object.assign(laser.cfg, { leadMs: 0, auto: false, mode: "xy", colorMode: "leds", bright: 1, ppp: 10, pps: 48000 });
  laser.start();
  laser.push(new Float32Array(40).fill(0.5), new Float32Array(40).fill(0.5), 48000);
  laser.flush();
  const q = pt(points(sent).at(-1).p, 9);
  assert.deepEqual([q.r, q.g, q.b], [255, 128, 0]);
}

// Puls-Hexagon: size follows the light output
{
  const radius = (lightLevel) => {
    const sent = [];
    const laser = new LaserOut({ send: (ip, port, p) => { sent.push({ ip, port, p }); return true; }, storage: mem,
      ledColor: () => ({ r: lightLevel, g: 0, b: 0 }), hasLight: () => true });
    Object.assign(laser.cfg, { leadMs: 0, auto: false, mode: "hex", colorMode: "fixed", size: 1, intensity: 0.5, pps: 30000, ppp: 200 });
    laser.start();
    for (let i = 0; i < 20; i++) laser.push(new Float32Array(480).fill(0.3), new Float32Array(480).fill(0.3), 48000);
    laser.flush();
    const all = points(sent).flatMap((s) => Array.from({ length: s.p[2] }, (_, i) => pt(s.p, i))).slice(-700);
    return Math.max(...all.map((q) => Math.hypot(q.x, q.y))) / 32767;
  };
  const dark = radius(0), full = radius(1);
  assert.ok(Math.abs(dark - 0.3) < 0.02 && full > 0.98, `hex radius dark ${dark.toFixed(2)} full ${full.toFixed(2)}`);
}

// Minimum brightness for colour "wie die LEDs"
{
  const led = { r: 0.1, g: 0, b: 0 };
  const sent = [];
  const laser = new LaserOut({ send: (ip, port, p) => { sent.push({ ip, port, p }); return true; }, storage: mem, ledColor: () => led });
  Object.assign(laser.cfg, { leadMs: 0, auto: false, mode: "xy", colorMode: "leds", bright: 1, minBright: 0.4, color: "#00ff00", ppp: 10, pps: 48000 });
  laser.start();
  laser.push(new Float32Array(40).fill(0.5), new Float32Array(40).fill(0.5), 48000);
  laser.flush();
  assert.deepEqual(Object.values(pt(points(sent).at(-1).p, 9)).slice(2), [102, 0, 0], "dim red lifted to 40 %");
  led.r = 0;
  laser.push(new Float32Array(40).fill(0.5), new Float32Array(40).fill(0.5), 48000);
  laser.flush();
  assert.deepEqual(Object.values(pt(points(sent).at(-1).p, 9)).slice(2), [0, 102, 0], "black LEDs: fixed colour at 40 %");
}

// Colour calibration: threshold lifts low values, 0 stays dark, level scales
{
  const { laser } = capture({ thrR: 0.2, thrG: 0, thrB: 0.5, lvlR: 1, lvlG: 0.5, lvlB: 1, gamma: 1 });
  assert.deepEqual(laser.calibrated([0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(laser.calibrated([255, 255, 255]), [255, 128, 255]);
  assert.deepEqual(laser.calibrated([1, 1, 1]), [Math.round(255 * (0.2 + 0.8 / 255)), Math.round(127.5 / 255), Math.round(255 * (0.5 + 0.5 / 255))]);
}
