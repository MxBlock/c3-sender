// Laser straight over USB to the ILDAWaveX16 V2 (its own USB-C, the ESP32-S3's
// USB-Serial-JTAG; board firmware 0.2.0-edfix8 or later).
//
// The same ILW packets as over UDP, one per frame: datagram + XOR checksum,
// COBS-encoded, ended by 0x00. USB has flow control, so nothing is lost or
// reordered on the way, and the board's Wi-Fi is not needed at all.
// The board answers a HELLO packet (0x49 0x7F) with one JSON line
// {"t":"ilw","fw":...}; everything else it sends is its console log.
import { cobsEncode } from "./gateway.js";

const ESPRESSIF_VID = 0x303a;
const HELLO = Uint8Array.of(0x49, 0x7f);

// Ports that answered as an ILDAWave in this page session (SerialPort objects
// stay the same while the page is open, also across a re-plug).
export const boardPorts = new WeakSet();

export function ilwFrame(datagram) {
  const raw = new Uint8Array(datagram.length + 1);
  raw.set(datagram);
  let x = 0;
  for (let i = 0; i < datagram.length; i++) x ^= datagram[i];
  raw[datagram.length] = x;
  return cobsEncode(raw);
}

export class BoardLink {
  constructor({ onState } = {}) {
    this.onState = onState || (() => {});
    this.port = null;
    this.writer = null;
    this.info = null;           // the board's hello
    this.busy = false;
    this.queue = [];            // frames waiting for the port, oldest first
    this.queueBytes = 0;
    this.maxQueueBytes = 32768; // ~150 ms at 30 kpps; above that the oldest are dropped
    this.stats = { frames: 0, bytes: 0, dropped: 0 };
    this.lastLog = "";
    this._hello = null;
  }

  static get supported() { return typeof navigator !== "undefined" && "serial" in navigator; }
  get connected() { return this.writer !== null && this.info !== null; }

  // Open a port and check that an ILDAWave answers; else close it again.
  async connect({ pick = true, port = null, timeoutMs = 1500 } = {}) {
    if (this.port) return;
    if (!port && pick) port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
    if (!port) throw new Error("kein Port");
    await port.open({ baudRate: 921600, bufferSize: 8192 });
    // USB-Serial-JTAG: RTS without DTR resets the chip. DTR on + RTS off is harmless.
    try { await port.setSignals({ dataTerminalReady: true, requestToSend: false }); } catch { /* not supported */ }
    this.port = port;
    this.writer = port.writable.getWriter();
    this.info = null;
    this.busy = false;
    this.queue = [];
    this.queueBytes = 0;
    const answered = new Promise((resolve) => { this._hello = resolve; });
    this.readLoop(port);
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      await this.writer.write(ilwFrame(HELLO)).catch(() => {});
      ok = await Promise.race([answered.then(() => true), new Promise((r) => setTimeout(() => r(false), timeoutMs / 3))]);
    }
    if (!ok) {
      await this.close(null);
      throw new Error("an diesem Port antwortet kein ILDAWave (Board-Firmware 0.2.0-edfix8 oder neuer nötig)");
    }
    boardPorts.add(port);
    this.onDisconnect = () => this.close("USB getrennt");
    port.addEventListener("disconnect", this.onDisconnect);
    this.onState(true, null);
  }

  async readLoop(port) {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (port.readable && this.port === port) {
        const reader = port.readable.getReader();
        this.reader = reader;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const j = line.indexOf('{"t":"ilw"');
              if (j >= 0) {
                try { this.info = JSON.parse(line.slice(j)); this._hello?.(); } catch { /* cut by a log line */ }
              } else {
                this.lastLog = line;
              }
            }
            if (buffer.length > 8192) buffer = "";
          }
        } finally {
          reader.releaseLock();
          this.reader = null;
        }
      }
    } catch (err) {
      if (this.port === port) this.close(err.message);
    }
  }

  // One ILW datagram. Kept in order; only a backlog over maxQueueBytes is
  // dropped from the oldest end (latency cap).
  send(datagram) {
    if (!this.writer) return false;
    const f = ilwFrame(datagram);
    if (!this.busy) { this.write(f); return true; }
    this.queue.push(f);
    this.queueBytes += f.length;
    while (this.queueBytes > this.maxQueueBytes && this.queue.length > 1) {
      this.queueBytes -= this.queue.shift().length;
      this.stats.dropped++;
    }
    return true;
  }

  write(bytes) {
    this.busy = true;
    this.stats.frames++;
    this.stats.bytes += bytes.length;
    const writer = this.writer;
    writer.write(bytes).then(() => {
      if (this.writer !== writer) return;
      this.busy = false;
      if (!this.queue.length) return;
      let n = 0;
      for (const q of this.queue) n += q.length;
      const all = new Uint8Array(n);
      let o = 0;
      for (const q of this.queue) { all.set(q, o); o += q.length; }
      this.queue = [];
      this.queueBytes = 0;
      this.write(all);
    }, (err) => { this.busy = false; this.close(err.message); });
  }

  async close(reason = null) {
    const port = this.port;
    if (!port) return;
    this.port = null;
    const wasConnected = this.info !== null;
    this.info = null;
    if (this.onDisconnect) port.removeEventListener("disconnect", this.onDisconnect);
    try { await this.reader?.cancel(); } catch { /* gone */ }
    try { this.writer?.releaseLock(); } catch { /* pending write */ }
    this.writer = null;
    this.busy = false;
    this.queue = [];
    this.queueBytes = 0;
    try { await port.close(); } catch { /* unplugged */ }
    if (wasConnected || reason) this.onState(false, reason);
  }
}
