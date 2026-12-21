// End-to-end test of the browser app with a simulated C3 (mock Web Serial).
//   npm i puppeteer-core   (once, in any folder on NODE_PATH)
//   CHROME=/path/to/chrome node tests/browser.test.mjs [url]
// Default url: dist/c3_sender.html opened as a file.
import puppeteer from "puppeteer-core";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const url = process.argv[2] || pathToFileURL(fileURLToPath(new URL("../dist/c3_sender.html", import.meta.url))).href;
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message + " | " + (e.stack || "").split("\n").slice(0, 4).join(" ; ")));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("404")) errors.push(m.text()); });

await page.evaluateOnNewDocument(() => {
  const enc = new TextEncoder();
  let emit;
  window.__written = [];
  const port = {
    readable: new ReadableStream({ start(c) { emit = (s) => c.enqueue(enc.encode(s)); } }),
    writable: new WritableStream({ write(chunk) { window.__written.push(...chunk); } }),
    open: async () => {}, close: async () => {}, setSignals: async (s) => { window.__signals = s; },
    getInfo: () => ({ usbVendorId: 0x303a }), addEventListener() {},
  };
  window.__serWritten = [];
  const serPort = {   // old-system ESP behind a CH340
    writable: new WritableStream({ write(chunk) { window.__serWritten.push(...chunk); } }),
    open: async (o) => { window.__serBaud = o.baudRate; }, close: async () => {},
    getInfo: () => ({ usbVendorId: 0x1a86 }), addEventListener() {},
  };
  // the ILDAWave on its own USB-C: answers HELLO (0x49 0x7F), collects frames
  let boardEmit;
  window.__board = [];
  const boardPort = {
    readable: new ReadableStream({ start(c) { boardEmit = (s) => c.enqueue(enc.encode(s)); } }),
    writable: new WritableStream({ write(chunk) {
      for (const b of chunk) window.__board.push(b);
      if (chunk.length >= 4 && chunk[1] === 0x49 && chunk[2] === 0x7f) setTimeout(() => boardEmit('{"t":"ilw","product":"ILDAWaveX16 V2","fw":"0.2.0-edfix8"}\n'), 5);
    } }),
    open: async () => {}, close: async () => {}, setSignals: async () => {},
    getInfo: () => ({ usbVendorId: 0x303a }), addEventListener() {}, removeEventListener() {},
  };
  const serial = new EventTarget();
  serial.requestPort = async (o) => (o.filters.some((f) => f.usbVendorId === 0x1a86) ? serPort : window.__pickBoard ? boardPort : port);
  serial.getPorts = async () => [];
  Object.defineProperty(navigator, "serial", { value: serial });
  // screen share mock: a pulsing tone + a solid teal picture (Spotify-like background)
  navigator.mediaDevices.getDisplayMedia = async () => {
    const ac = new AudioContext();
    const dst = ac.createMediaStreamDestination();
    const buf = ac.createBuffer(1, ac.sampleRate / 2, ac.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.exp(-i / 2000) * Math.sin(i / 20);   // kick twice a second
    const src = ac.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(dst); src.start();
    const cv = document.createElement("canvas"); cv.width = 320; cv.height = 180;
    const c = cv.getContext("2d");
    // window.__figure: a page with a still white button, and in it a "video"
    // (black, x 70..310): a white disk and a bar moving (Bad Apple style, for the contour mode)
    const paint = () => {
      c.fillStyle = window.__figure ? "#777" : "rgb(20,150,140)"; c.fillRect(0, 0, 320, 180);
      if (window.__figure) {
        const t = performance.now() / 1000;
        c.fillStyle = "#fff"; c.fillRect(8, 20, 50, 24);
        c.fillStyle = "#000"; c.fillRect(70, 10, 240, 160);
        c.fillStyle = "#fff"; c.beginPath(); c.arc(130 + 15 * Math.sin(t * 3), 90, 35, 0, 2 * Math.PI); c.fill();
        c.fillRect(220, 40 + 15 * Math.sin(t * 2), 40, 80);
      }
    };
    paint(); setInterval(paint, 100);
    const video = cv.captureStream(10).getVideoTracks()[0];
    return new MediaStream([dst.stream.getAudioTracks()[0], video]);
  };
  window.__emit = (s) => emit(s);
});

await page.goto(url);
await page.waitForSelector("#calc-select option");
await page.click("#gw-btn");
await page.waitForFunction(() => document.querySelector("#gw-btn").classList.contains("active"));
await page.evaluate(() => {
  window.__emit('{"t":"hello","fw":"c3-artnet-gw 1","mode":"ap","ssid":"ART-NET","ch":6,"ip":"192.168.4.1","wifi":true}\n');
  window.__emit('{"t":"node","ip":"192.168.4.2","name":"ESP-EEFD59","uni":0}\n');
  window.__emit('ESP-ROM:esp32c3 boot noise\n');
});
await page.waitForFunction(() => document.querySelector("#gw-info").textContent.includes("ART-NET"));
const nodesText = await page.$eval("#nodes", (el) => el.textContent);
assert.ok(nodesText.includes("ESP-EEFD59 @ 192.168.4.2"), "node list shows the discovered node");
assert.equal(await page.$('#devices input[list="node-list"]'), null, "target 'all' hides the IP field");

await page.select("#input-select", "test");
await page.evaluate(() => { window.__written.length = 0; });
await page.click("#start-btn");
await new Promise((r) => setTimeout(r, 3000));
await page.evaluate(() => window.__emit('{"t":"gw","in":99,"out":99,"err":0,"bad":0,"loop":180,"sta":2,"rssi":0,"heap":200000}\n'));
await new Promise((r) => setTimeout(r, 200));
const result = await page.evaluate(() => ({
  bytes: window.__written.slice(), signals: window.__signals,
  status: document.querySelector("#input-status").textContent,
  calc: document.querySelector("#calc-status").textContent,
  live: document.querySelector("#gw-live").textContent,
  tx: document.querySelector("#tx-live").textContent,
}));

// COBS frames -> packets
function cobsDecode(buf) {
  const out = [];
  for (let r = 0; r < buf.length;) {
    const code = buf[r++];
    for (let i = 1; i < code; i++) out.push(buf[r++]);
    if (code < 0xff && r < buf.length) out.push(0);
  }
  return out;
}
const packets = [];
let cur = [];
for (const b of result.bytes) { if (b === 0) { packets.push(cobsDecode(cur)); cur = []; } else cur.push(b); }
const dmx = packets.filter((p) => p[0] === 1);
for (const p of packets) assert.equal(p.slice(0, -1).reduce((a, b) => a ^ b, 0), p[p.length - 1], "checksum");
const lit = dmx.filter((p) => Math.max(...p.slice(7 + 18 + 2, 7 + 18 + 5)) > 0);
const first = dmx[0];
console.log({
  status: result.status, calc: result.calc, signals: result.signals,
  packets: packets.length, dmxPackets: dmx.length, perSecond: (dmx.length / 3).toFixed(0), withLight: lit.length,
  ip: first && first.slice(1, 5).join("."), universe: first && (first[5] | (first[6] << 8)), dataLen: first && first.length - 8,
  ch19to23: lit[0] && lit[0].slice(7 + 18, 7 + 23), live: result.live, tx: result.tx, errors,
});
assert.ok(dmx.length > 60, "at least ~25 packets/s");
assert.equal(first.slice(1, 5).join("."), "0.0.0.0", "default target: all nodes (C3 fans out)");
assert.equal(first.length - 8, 24, "short packet: CH1..23 -> 24 bytes (even)");
assert.ok(lit.length > 0, "the test signal lights the strobe");
assert.equal(lit[0][7 + 18], 255, "mode channel = 255");
assert.equal(errors.length, 0, "no page errors");
// switch the strobe to a fixed IP: picks the discovered node from the list
await page.select("#devices select", "ip");
await page.type('#devices input[list="node-list"]', "192.168.4.2");
await page.$eval('#devices input[list="node-list"]', (el) => el.dispatchEvent(new Event("change")));
await page.evaluate(() => { window.__written.length = 0; });
await new Promise((r) => setTimeout(r, 500));
const fixed = await page.evaluate(() => window.__written.slice());
let cur2 = [], ips = new Set();
for (const b of fixed) { if (b === 0) { const p = cobsDecode2(cur2); if (p[0] === 1) ips.add(p.slice(1, 5).join(".")); cur2 = []; } else cur2.push(b); }
function cobsDecode2(buf) { return cobsDecode(buf); }
console.log("fixed-IP targets:", [...ips]);
assert.deepEqual([...ips], ["192.168.4.2"]);
await page.evaluate(() => window.__emit('{"t":"gone","ip":"192.168.4.2"}\n'));
await new Promise((r) => setTimeout(r, 100));
assert.ok(!(await page.$eval("#nodes", (el) => el.textContent)).includes("192.168.4.2"), "gone removes the node");
// T-Dongle-S3: the LED-sync switch only appears for a gateway with an RGB LED, then LED packets ride along
assert.equal(await page.$eval("#ledsync-field", (el) => el.hidden), true, "C3 hello: no LED switch");
await page.evaluate(() => window.__emit('{"t":"hello","ver":10,"fw":"esp32s3-artnet-gw 10","board":"t-dongle-s3","mode":"ap","ssid":"ART-NET","ch":6,"ip":"192.168.4.1","wifi":true,"rgbled":true}\n'));
await page.waitForFunction(() => !document.querySelector("#ledsync-field").hidden);
await page.click("#ledsync");
await page.evaluate(() => { window.__written.length = 0; });
await new Promise((r) => setTimeout(r, 500));
let cur3 = [], led = [], dmxWithLed = 0;
for (const b of await page.evaluate(() => window.__written.slice())) {
  if (b === 0) { const p = cobsDecode(cur3); if (p[0] === 10) led.push(p); if (p[0] === 1) dmxWithLed++; cur3 = []; } else cur3.push(b);
}
console.log("LED sync:", led.length, "LED packets,", dmxWithLed, "DMX packets in 0.5 s; first", led[0]);
assert.ok(led.length > 5, "LED packets while sync is on");
assert.ok(dmxWithLed >= led.length, "LED never replaces the DMX frame");
assert.ok(led.every((p) => p.length === 5), "cmd r g b xor");
await page.click("#ledsync");                    // off again: stored, no more LED packets
// old-system ESP over USB serial: "R,G,B\n" lines, BGR by default, after the 2 s boot wait
await page.click("#ser-btn");
await page.waitForFunction(() => document.querySelector("#ser-btn").classList.contains("active"));
assert.equal(await page.$eval("#ser-order", (el) => el.value), "bgr", "default colour order BGR");
await new Promise((r) => setTimeout(r, 3000));
const serText = await page.evaluate(() => new TextDecoder().decode(new Uint8Array(window.__serWritten)));
const serLines = serText.split("\n").filter(Boolean);
console.log("serial lines:", serLines.length, serLines.slice(-3), "baud", await page.evaluate(() => window.__serBaud));
assert.ok(serLines.length > 15, "serial ESP gets frames");
assert.ok(serLines.every((l) => /^\d{1,3},\d{1,3},\d{1,3}$/.test(l)), "format R,G,B");
assert.equal(await page.evaluate(() => window.__serBaud), 115200);
assert.equal(errors.length, 0, "no page errors");

// "Farbe vom Bildschirm": screen share, toggle on -> light takes the picture's hue
await page.click("#start-btn");                               // stop test signal
await page.select("#input-select", "screen");
assert.equal(await page.$eval("#sc-row", (el) => el.hidden), false, "toggle shown for screen capture");
await page.click("#sc-enabled");
await page.click("#start-btn");
await new Promise((r) => setTimeout(r, 2500));
const sc = await page.evaluate(() => ({
  swatch: document.querySelector("#sc-swatch").style.background,
  preview: !document.querySelector("#sc-preview").hidden,
  status: document.querySelector("#input-status").textContent,
}));
console.log("screen colour:", sc);
assert.ok(sc.preview, "preview visible");
const m = sc.swatch.match(/\d+/g).map(Number);
assert.ok(m[0] < 60 && m[1] > 230 && m[2] > 200, "swatch = teal at full brightness");
await page.evaluate(() => { window.__serWritten.length = 0; });
await new Promise((r) => setTimeout(r, 1500));
const tinted = (await page.evaluate(() => new TextDecoder().decode(new Uint8Array(window.__serWritten)))).split("\n").filter(Boolean)
  .map((l) => l.split(",").map(Number)).filter(([b, g, r]) => g > 40);   // BGR order
console.log("tinted lines:", tinted.length, tinted.slice(0, 3));
assert.ok(tinted.length > 0, "light is on");
assert.ok(tinted.every(([b, g, r]) => r < g * 0.25 && b > g * 0.8), "light has the screen hue (teal), not the calc hue");
assert.equal(errors.length, 0, "no page errors");

// Laser over USB straight to the ILDAWave: "Board verbinden" (picker), HELLO,
// then ILW frames on the board's port and nothing through the gateway
await page.click("#start-btn");                               // stop the screen capture
await page.select("#input-select", "test");
await page.$eval("#laser-pps", (el) => { el.value = "20000"; el.dispatchEvent(new Event("change")); });
await page.select("#laser-mode", "hex");
await page.select("#laser-colorMode", "leds");
await page.$eval("#laser-enabled", (el) => { el.checked = true; el.dispatchEvent(new Event("change")); });
await page.evaluate(() => { window.__pickBoard = true; });
await page.click("#laser-usb-btn");
await page.waitForFunction(() => document.querySelector("#laser-usb-btn").textContent.includes("edfix8"));
await page.evaluate(() => { window.__board.length = 0; window.__written.length = 0; });
await page.click("#start-btn");
await new Promise((r) => setTimeout(r, 2000));
const laserStatus = await page.$eval("#laser-status", (el) => el.textContent);
await page.click("#start-btn");                               // stop: the laser gets STOP
await new Promise((r) => setTimeout(r, 300));
const bframes = [];
let cur5 = [];
for (const b of await page.evaluate(() => window.__board.slice())) {
  if (b === 0) { const d = cobsDecode(cur5); bframes.push(d.slice(0, -1)); cur5 = []; } else cur5.push(b);
}
const pts = bframes.filter((d) => d[1] === 2);
const nPts = pts.reduce((n, d) => n + d[2], 0);
const litPts = pts.flatMap((d) => Array.from({ length: d[2] }, (_, i) => d.slice(3 + 7 * i + 4, 3 + 7 * i + 7))).filter((c) => c.some((v) => v > 0)).length;
let viaGw = 0, cur6 = [];
for (const b of await page.evaluate(() => window.__written.slice())) {
  if (b === 0) { if (cobsDecode(cur6)[0] === 0x49) viaGw++; cur6 = []; } else cur6.push(b);
}
console.log("laser:", { status: laserStatus, frames: bframes.length, points: nPts, lit: litPts, first: bframes[0] && bframes[0].slice(0, 7), last: bframes.at(-1), viaGateway: viaGw });
assert.deepEqual(bframes[0].slice(0, 5), [0x49, 1, 1, 5, 3], "starts with CONFIG XYRGB8, output on + clear");
assert.equal(bframes[0][5] | (bframes[0][6] << 8), 200, "rate 20000 pps");
assert.ok(pts.every((d) => d[2] <= 200 && d.length === 3 + 7 * d[2]), "POINTS <= 200 per packet, well formed");
assert.ok(nPts > 25000 && nPts < 50000, "about the point rate for ~2 s (plus lead-in)");
assert.ok(litPts > 1000, "the beam is on with the LED colour");
assert.ok(bframes.filter((d) => d[1] === 1).slice(1).every((d) => d[4] === 1), "keep-alive CONFIG without clear");
assert.deepEqual(bframes.at(-1), [0x49, 3, 0], "ends with CONTROL STOP");
assert.equal(viaGw, 0, "nothing for the laser through the gateway");
assert.equal(errors.length, 0, "no page errors");

// Contour mode: outlines of the screen capture (a disk and a rectangle) on the laser
assert.equal(await page.$eval("#laser-edge-row", (el) => el.hidden), true, "no preview outside the contour mode");
await page.evaluate(() => { window.__figure = true; });
await page.select("#laser-mode", "edges");
assert.equal(await page.$eval("#laser-edge-row", (el) => el.hidden), false, "preview row shown");
await page.select("#input-select", "screen");
await page.$eval("#laser-colorMode", (el) => { el.value = "fixed"; el.dispatchEvent(new Event("change")); });
await page.click("#start-btn");
await new Promise((r) => setTimeout(r, 1200));
await page.evaluate(() => { window.__board.length = 0; });
await new Promise((r) => setTimeout(r, 1300));
const edgeStatus = await page.$eval("#laser-status", (el) => el.textContent);
await page.click("#start-btn");
await new Promise((r) => setTimeout(r, 300));
const eframes = [];
let cur7 = [];
for (const b of await page.evaluate(() => window.__board.slice())) {
  if (b === 0) { const d = cobsDecode(cur7); eframes.push(d.slice(0, -1)); cur7 = []; } else cur7.push(b);
}
const epts = eframes.filter((d) => d[1] === 2).flatMap((d) => Array.from({ length: d[2] }, (_, i) => {
  const o = 3 + 7 * i, x = (d[o] | (d[o + 1] << 8)) << 16 >> 16, y = (d[o + 2] | (d[o + 3] << 8)) << 16 >> 16;
  return { x, y, lit: d[o + 4] + d[o + 5] + d[o + 6] > 0 };
}));
const elit = epts.filter((q) => q.lit);
const preview = await page.$eval("#laser-edge-preview", (cv) => {
  const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
  let green = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 1] > 150 && d[i] < 120) green++;
  return green;
});
console.log("contours:", { status: edgeStatus, points: epts.length, lit: elit.length, previewPixels: preview });
assert.match(edgeStatus, /Edge Detection: 2 Linien/, "two outlines traced");
assert.ok(elit.length > epts.length * 0.7, "the outlines are drawn lit");
// only the moving part is traced, zoomed: both figures, left and right; the
// still button and the border of the black video area are not drawn (else 3-4 lines)
assert.ok(elit.some((q) => q.x < -5000) && elit.some((q) => q.x > 5000), "both figures");
assert.ok(preview > 200, "preview shows the traced lines");
assert.equal(errors.length, 0, "no page errors");
await browser.close();
console.log("OK");
