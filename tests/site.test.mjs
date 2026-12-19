// Hosted version (dist/site) served from localhost: PWA installable, service
// worker active, firmware manifest found, update offered for an old gateway,
// esptool-js loads.   node tests/site.test.mjs   (needs puppeteer-core, python3)
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { filesForChip } from "../web/js/flash.js";

const SITE = fileURLToPath(new URL("../dist/site/", import.meta.url));
const server = spawn("python3", ["-m", "http.server", "8812", "--bind", "127.0.0.1"], { cwd: SITE, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 800));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.evaluateOnNewDocument(() => {
    const enc = new TextEncoder();
    let emit;
    const port = {
      readable: new ReadableStream({ start(c) { emit = (s) => c.enqueue(enc.encode(s)); } }),
      writable: new WritableStream({ write() {} }),
      open: async () => {}, close: async () => {}, setSignals: async () => {},
      getInfo: () => ({ usbVendorId: 0x303a }), addEventListener() {},
    };
    const serial = new EventTarget();
    serial.requestPort = async () => port;
    serial.getPorts = async () => [];
    Object.defineProperty(navigator, "serial", { value: serial });
    window.__emit = (s) => emit(s);
  });
  await page.goto("http://localhost:8812/");
  await page.waitForFunction(() => !document.querySelector("#fw-btn").hidden, { timeout: 5000 });
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.active, { timeout: 5000 });

  const cdp = await page.createCDPSession();
  const { errors: manifestErrors } = await cdp.send("Page.getAppManifest");
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");

  await page.click("#gw-btn");
  await page.waitForFunction(() => document.querySelector("#gw-btn").classList.contains("active"));
  await page.evaluate(() => window.__emit('{"t":"hello","fw":"c3-artnet-gw 1 (Dec 17 2026)","mode":"ap","ssid":"ART-NET","ch":6,"ip":"192.168.4.1","wifi":true}\n'));
  await page.waitForFunction(() => document.querySelector("#fw-btn").textContent.includes("v1 → v"));
  const fwText = await page.$eval("#fw-btn", (b) => b.textContent);
  const esptool = await page.evaluate(async () => {
    const m = await import(new URL("vendor/esptool.js", document.baseURI).href);
    return typeof m.ESPLoader === "function" && typeof m.Transport === "function";
  });
  const manifest = await page.evaluate(async () => (await fetch("firmware/manifest.json")).json());
  // per-chip firmware: esptool-js chip names pick the right build
  const f = (c) => (filesForChip(manifest, c) || []).map((x) => x.file).join(",") || null;
  const picked = { c3: f("ESP32-C3 (QFN32) (revision v0.4)"), s3: f("ESP32-S3 (QFN56) (revision v0.2)"), esp32: f("ESP32-D0WD-V3") };

  // offline: reload served from the service worker cache
  server.kill();
  await new Promise((r) => setTimeout(r, 300));
  await page.reload();
  const offlineTitle = await page.$eval("h1", (h) => h.firstChild.textContent.trim());

  console.log({ fwText, esptool, manifestErrors, installabilityErrors: installabilityErrors.map((e) => e.errorId),
                fw: { version: manifest.version, chips: Object.keys(manifest.builds || {}), files: manifest.files.map((f) => `${f.file}@0x${f.address.toString(16)}`) }, picked,
                offlineTitle, errors });
  assert.equal(picked.c3, "bootloader.bin,partitions.bin,boot_app0.bin,app.bin");
  assert.equal(picked.s3, "s3/bootloader.bin,s3/partitions.bin,s3/boot_app0.bin,s3/app.bin");
  assert.equal(picked.esp32, null);
  assert.ok(manifest.builds && manifest.builds["ESP32-S3"], "S3 build in the manifest");
  assert.equal(manifestErrors.length, 0);
  assert.equal(installabilityErrors.length, 0, "PWA installable");
  assert.ok(esptool);
  assert.equal(offlineTitle, "c3-sender", "works offline");
  assert.equal(errors.filter((e) => !e.includes("ERR_CONNECTION_REFUSED") && !e.includes("Failed to load resource")).length, 0);
  console.log("OK");
} finally {
  server.kill();
  await browser.close();
}
