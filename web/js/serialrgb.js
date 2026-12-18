// Output to the old live-light ESP (USB serial): one ASCII line "R,G,B\n" per
// frame, 0..255 each -- the same protocol as live-light's "ESP (USB serial)"
// output (livelight/outputs/serial_rgb.py), so that firmware works unchanged.
//
// "auto" port: a browser cannot list serial ports without permission. The
// first time, the picker shows only CH340 / CP210x adapters; after that the
// granted port is reused without asking and reconnects when plugged in.

import { store } from "./store.js";

export const USB_SERIAL_VIDS = [0x1a86, 0x10c4]; // CH340, CP210x
const ORDERS = ["rgb", "rbg", "grb", "gbr", "brg", "bgr"];
const BOOT_WAIT_MS = 2000;   // an ESP8266 resets when the port opens (DTR)
const KEEPALIVE_MS = 40;     // unchanged colour: resend 25x/s

export const isUsbSerial = (port) => USB_SERIAL_VIDS.includes(port.getInfo().usbVendorId);

export class SerialRgb {
  constructor({ onState } = {}) {
    this.onState = onState || (() => {});
    this.cfg = { enabled: false, baud: 115200, order: "bgr", ...store.get("serialRgb", {}) };
    if (!ORDERS.includes(this.cfg.order)) this.cfg.order = "bgr";
    this.port = null;
    this.writer = null;
    this.readyAt = 0;
    this.busy = false;
    this.pending = null;
    this.lastKey = "";
    this.lastAt = 0;
    this.sent = 0;
    this.dropped = 0;
  }

  get connected() { return this.writer !== null; }
  get ready() { return this.connected && performance.now() >= this.readyAt; }

  set(key, value) {
    this.cfg[key] = value;
    store.set("serialRgb", this.cfg);
    this.lastKey = "";
  }

  async knownPort() {
    const ports = await navigator.serial.getPorts();
    return ports.find(isUsbSerial) || null;
  }

  async connect({ pick = true, port = null } = {}) {
    if (!("serial" in navigator)) throw new Error("Web Serial fehlt: Chrome oder Edge (Desktop) nötig");
    if (this.port) return;
    if (!port) port = await this.knownPort();
    if (!port && pick) port = await navigator.serial.requestPort({ filters: USB_SERIAL_VIDS.map((usbVendorId) => ({ usbVendorId })) });
    if (!port) return;
    await port.open({ baudRate: this.cfg.baud | 0 || 115200 });
    this.port = port;
    this.writer = port.writable.getWriter();
    this.busy = false;
    this.pending = null;
    this.lastKey = "";
    this.readyAt = performance.now() + BOOT_WAIT_MS;
    port.addEventListener("disconnect", () => this.close("USB getrennt"));
    this.onState(true, `verbunden, ${this.cfg.baud} Baud (ESP startet, 2 s)`);
  }

  async close(reason = null) {
    const port = this.port, writer = this.writer;
    this.port = null; this.writer = null; this.pending = null; this.busy = false;
    try { if (writer) { await writer.close().catch(() => {}); writer.releaseLock(); } } catch { /* gone */ }
    try { if (port) await port.close(); } catch { /* gone */ }
    if (port) this.onState(false, reason);
  }

  // Called once per hop with 0..255 values (like Devices.push).
  push(r, g, b, force = false) {
    if (!this.cfg.enabled || !this.ready) return false;
    const now = performance.now();
    const src = { r, g, b };
    const o = this.cfg.order;
    const line = `${src[o[0]]},${src[o[1]]},${src[o[2]]}\n`;
    if (!force && line === this.lastKey && now - this.lastAt < KEEPALIVE_MS) return false;
    this.lastKey = line;
    this.lastAt = now;
    this.write(new TextEncoder().encode(line));
    return true;
  }

  // Never queue: while a write is in flight keep only the newest line. At
  // 115200 baud one line takes ~1 ms, so this only drops on very slow links.
  write(bytes) {
    if (this.busy) { if (this.pending) this.dropped++; this.pending = bytes; return; }
    this.busy = true;
    this.sent++;
    this.writer.write(bytes).then(() => {
      this.busy = false;
      const next = this.pending;
      this.pending = null;
      if (next && this.writer) this.write(next);
    }, (err) => this.close(err.message));
  }
}
