// App-on-the-C3 round trip with a simulated C3 (firmware v3 file commands):
// 1. c3_sender.html: connect, "App auf C3 speichern" (file chooser) -> app.html in the mock flash
// 2. c3_loader.html: loads app.html over "USB", replaces itself with it, the app reconnects
//    node tests/loader.test.mjs   (needs puppeteer-core)
import puppeteer from "puppeteer-core";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const dist = (f) => fileURLToPath(new URL("../dist/" + f, import.meta.url));

// Runs in the page: a fake C3 behind navigator.serial, flash = window.__fs.
function mockC3(initialFs) {
  const enc = new TextEncoder();
  window.__fs = Object.fromEntries(Object.entries(initialFs).map(([k, v]) => [k, Uint8Array.from(atob(v), (c) => c.charCodeAt(0))]));
  window.__log = [];
  let ctl = null, upload = null;
  const send = (o) => ctl && ctl.enqueue(enc.encode(JSON.stringify(o) + "\n"));
  const u32 = (b, i) => b[i] | b[i + 1] << 8 | b[i + 2] << 16 | (b[i + 3] << 24 >>> 0);
  const str = (b) => new TextDecoder().decode(b.subarray(0, b.indexOf(0)));
  const decode = (buf) => { const out = []; for (let r = 0; r < buf.length;) { const c = buf[r++]; for (let i = 1; i < c; i++) out.push(buf[r++]); if (c < 255 && r < buf.length) out.push(0); } return Uint8Array.from(out); };
  function handle(p) {
    const cmd = p[0], b = p.subarray(1, p.length - 1);
    window.__log.push(cmd);
    if (cmd === 4) send({ t: "hello", ver: 3, fw: "c3-artnet-gw 3 (mock)", mode: "ap", ssid: "ART-NET", ch: 6, ip: "192.168.4.1", wifi: true });
    if (cmd === 9) { const n = str(b); send({ t: "finfo", name: n, size: window.__fs[n] ? window.__fs[n].length : -1 }); }
    if (cmd === 6) { upload = { name: str(b.subarray(4)), size: u32(b, 0), parts: [], len: 0 }; send({ t: "fack", off: 0 }); }
    if (cmd === 7) { const off = u32(b, 0); if (off === upload.len) { upload.parts.push(b.slice(4)); upload.len += b.length - 4; } send({ t: "fack", off: upload.len }); }
    if (cmd === 8) {
      const all = new Uint8Array(upload.len); let o = 0; for (const x of upload.parts) { all.set(x, o); o += x.length; }
      window.__fs[upload.name] = all; send({ t: "fdone", name: upload.name, size: all.length });
    }
    if (cmd === 5) {
      const n = str(b), f = window.__fs[n];
      if (!f) { send({ t: "ferr", msg: "Datei fehlt" }); return; }
      send({ t: "fbegin", name: n, size: f.length });
      for (let off = 0; off < f.length; off += 768) {
        let bin = ""; for (const x of f.subarray(off, off + 768)) bin += String.fromCharCode(x);
        send({ t: "fdata", off, b64: btoa(bin) });
      }
      send({ t: "fend", name: n, size: f.length });
    }
  }
  const port = {
    readable: null, writable: null, opened: 0,
    getInfo: () => ({ usbVendorId: 0x303a }), addEventListener() {}, setSignals: async () => {},
    async open() {
      if (port.readable) throw new Error("already open");
      port.opened++;
      let rx = [];
      port.readable = new ReadableStream({ start(c) { ctl = c; }, cancel() { ctl = null; } });
      port.writable = new WritableStream({ async write(chunk) {
        await new Promise((r) => setTimeout(r, 15)); // real USB writes take time: makes the app queue frames
        for (const x of chunk) { if (x === 0) { handle(decode(rx)); rx = []; } else rx.push(x); }
      } });
    },
    async close() { port.readable = null; port.writable = null; ctl = null; },
  };
  window.__port = port;
  const serial = new EventTarget();
  serial.requestPort = async () => port;
  serial.getPorts = async () => (window.__granted ? [port] : []);
  Object.defineProperty(navigator, "serial", { value: serial });
}

const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
const errors = [];
try {
  // ---- 1. upload from the app ----
  const page = await browser.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluateOnNewDocument(mockC3, {});
  await page.goto(pathToFileURL(dist("c3_sender.html")).href);
  await page.click("#gw-btn");
  await page.waitForFunction(() => !document.querySelector("#app-upload").disabled);
  // audio running -> DMX frames stream while uploading (regression: they used to evict control packets)
  await page.select("#input-select", "test");
  await page.click("#start-btn");
  await new Promise((r) => setTimeout(r, 800));
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click("#app-upload")]);
  await chooser.accept([dist("c3_sender.html")]);
  await page.waitForFunction(() => /App gespeichert/.test(document.querySelector("#gw-status").textContent), { timeout: 15000 });
  const saved = await page.evaluate(() => ({ status: document.querySelector("#gw-status").textContent, b64: (() => { let s = ""; for (const x of window.__fs["app.html"]) s += String.fromCharCode(x); return btoa(s); })() }));
  console.log("upload:", saved.status);
  await page.close();

  // ---- 2. loader starts it (port granted before -> no click needed) ----
  const page2 = await browser.newPage();
  page2.on("pageerror", (e) => errors.push(e.message));
  await page2.evaluateOnNewDocument((fs) => { window.__granted = true; }, null);
  await page2.evaluateOnNewDocument(mockC3, { "app.html": saved.b64 });
  await page2.goto(pathToFileURL(dist("c3_loader.html")).href);
  await page2.waitForFunction(() => document.querySelector("h1") && document.querySelector("h1").textContent.startsWith("c3-sender"), { timeout: 10000 });
  await page2.waitForFunction(() => document.querySelector("#gw-btn") && document.querySelector("#gw-btn").classList.contains("active"), { timeout: 5000 });
  await page2.waitForFunction(() => document.querySelector("#gw-info").textContent.includes("c3-artnet-gw"), { timeout: 5000 });
  const r = await page2.evaluate(() => ({ opened: window.__port.opened, calc: document.querySelector("#calc-status").textContent,
    info: document.querySelector("#gw-info").textContent, cmds: window.__log.join(",") }));
  console.log("loader:", r);
  assert.equal(r.opened, 2, "loader opened once, app reopened once");
  assert.equal(r.calc, "läuft");
  assert.ok(r.info.includes("c3-artnet-gw 3"));

  // ---- 3. empty C3: clear message ----
  const page3 = await browser.newPage();
  await page3.evaluateOnNewDocument(() => { window.__granted = true; });
  await page3.evaluateOnNewDocument(mockC3, {});
  await page3.goto(pathToFileURL(dist("c3_loader.html")).href);
  await page3.waitForFunction(() => document.querySelector("#status").textContent.length > 20);
  console.log("empty C3:", await page3.$eval("#status", (e) => e.textContent));
  assert.equal(errors.length, 0, "page errors: " + errors.join(" | "));
  console.log("OK");
} finally {
  await browser.close();
}
