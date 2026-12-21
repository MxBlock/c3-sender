// The USB link to the ESP32-C3 gateway (firmware/c3_artnet_gateway).
//
// Browser -> C3: binary packets, each COBS-encoded and terminated by 0x00.
//   decoded packet = cmd(1) + body + xor-checksum(1) over cmd+body
//   0x01 DMX   ip[4] universe(u16 LE) data[n]   -> C3 sends ArtDmx to ip
//   0x02 POLL                                    -> C3 broadcasts ArtPoll
//   0x03 WIFI  mode(0 = AP, 1 = STA) channel ssid\0 pass\0 -> stored, C3 restarts
//   0x04 HELLO                                   -> C3 answers with {"t":"hello"}
//   0x05..0x09 files in the C3's flash (see files.js)
//   0x0B UDP   ip[4] port(u16 LE) payload[n]     -> C3 sends one UDP datagram (laser: ILW-UDP)
// C3 -> browser: one JSON object per line ({"t": "hello" | "node" | "stats" | "gw" | "log", ...}).
//
// Light frames never queue up: while one write is in flight, only the newest
// frame is kept and sent next. Old light is worthless. A point stream (laser)
// is different: every packet matters, so sendStream() keeps them in order and
// only drops the oldest once the backlog passes maxStreamBytes (latency cap).

export const CMD = { DMX: 1, POLL: 2, WIFI: 3, HELLO: 4, FREAD: 5, FWBEGIN: 6, FWDATA: 7, FWEND: 8, FINFO: 9, LED: 10, UDP: 11 };
const ESPRESSIF_VID = 0x303a; // native USB of C3/S2/S3 (USB-Serial-JTAG / TinyUSB)

export function cobsEncode(src) {
  const out = new Uint8Array(src.length + Math.ceil(src.length / 254) + 2);
  let codeAt = 0, o = 1, code = 1;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === 0) {
      out[codeAt] = code; codeAt = o++; code = 1;
    } else {
      out[o++] = src[i];
      if (++code === 0xff) { out[codeAt] = code; codeAt = o++; code = 1; }
    }
  }
  out[codeAt] = code;
  out[o++] = 0; // frame delimiter
  return out.subarray(0, o);
}

// cmd + body (+ checksum) -> one wire frame
export function packet(cmd, body = new Uint8Array(0)) {
  const raw = new Uint8Array(body.length + 2);
  raw[0] = cmd;
  raw.set(body, 1);
  let x = 0;
  for (let i = 0; i < raw.length - 1; i++) x ^= raw[i];
  raw[raw.length - 1] = x;
  return cobsEncode(raw);
}

export function dmxPacket(ip, universe, data) {
  const body = new Uint8Array(6 + data.length);
  body.set(ip, 0);
  body[4] = universe & 0xff;
  body[5] = (universe >> 8) & 0xff;
  body.set(data, 6);
  return packet(CMD.DMX, body);
}

export function udpPacket(ip, port, payload) {
  const body = new Uint8Array(6 + payload.length);
  body.set(ip, 0);
  body[4] = port & 0xff;
  body[5] = (port >> 8) & 0xff;
  body.set(payload, 6);
  return packet(CMD.UDP, body);
}

export function wifiPacket({ mode, channel, ssid, pass }) {
  const enc = new TextEncoder();
  const s = enc.encode(ssid), p = enc.encode(pass);
  const body = new Uint8Array(2 + s.length + 1 + p.length + 1);
  body[0] = mode === "sta" ? 1 : 0;
  body[1] = channel;
  body.set(s, 2);
  body.set(p, 3 + s.length);
  return packet(CMD.WIFI, body);
}

export class Gateway {
  constructor({ onMessage, onState }) {
    this.onMessage = onMessage || (() => {});
    this.onState = onState || (() => {});
    this.port = null;
    this.writer = null;
    this.reader = null;
    this.busy = false;
    this.pending = null;      // newest light frame waiting for the port
    this.pendingCtl = null;   // control packets waiting (all of them, in order)
    this.hold = false;
    this.listeners = new Set(); // extra message handlers (file transfers) // true while the firmware is being flashed: no (auto-)connect
    this.stream = [];         // point-stream packets waiting, oldest first
    this.streamBytes = 0;
    this.maxStreamBytes = 32768;
    this.stats = { frames: 0, dropped: 0, bytes: 0, streamDropped: 0 };
  }

  static get supported() { return typeof navigator !== "undefined" && "serial" in navigator; }
  get connected() { return this.writer !== null; }

  // A port this page was already allowed to use (no picker), else null.
  async knownPort() {
    const ports = await navigator.serial.getPorts();
    return ports.find((p) => p.getInfo().usbVendorId === ESPRESSIF_VID && !this.skipPort?.(p)) || null; // never the old-system ESP's CH340/CP210x (nor the ILDAWave, see skipPort)
  }

  async connect({ pick = true, port = null } = {}) {
    if (!Gateway.supported) throw new Error("Web Serial fehlt: Chrome oder Edge (Desktop) nötig");
    if (this.port || this.hold) return;
    if (!port && !pick) port = await this.knownPort();
    if (!port) port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
    await port.open({ baudRate: 921600, bufferSize: 4096 }); // baud is ignored by native USB
    // USB-Serial-JTAG: RTS without DTR resets the chip, DTR without RTS (at a
    // reset) enters the bootloader. DTR on + RTS off is the harmless state.
    try { await port.setSignals({ dataTerminalReady: true, requestToSend: false }); } catch { /* not supported */ }
    this.port = port;
    this.writer = port.writable.getWriter();
    this.busy = false;
    this.pending = null;
    this.pendingCtl = null;
    this.stream = [];
    this.streamBytes = 0;
    port.addEventListener("disconnect", () => this.close("USB getrennt"));
    this.readLoop(port);
    this.onState(true, null);
    this.send(packet(CMD.HELLO), true);
  }

  async readLoop(port) {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (port.readable && this.port === port) {
        this.reader = port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              let msg;
              try { msg = JSON.parse(line); } catch { msg = { t: "log", msg: line }; } // boot messages etc.
              this.onMessage(msg);
              for (const fn of this.listeners) fn(msg);
            }
            if (buffer.length > 4096) buffer = "";
          }
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
    } catch (err) {
      if (this.port === port) this.close(err.message);
    }
  }

  // bytes = one or more wire frames. force = never dropped (control commands,
  // file transfers). Two queues: control packets are all kept in order, of the
  // light frames only the newest. A light frame must never evict a control
  // packet -- that lost "App auf C3 speichern" commands while audio was running.
  send(bytes, force = false) {
    if (!this.writer) return false;
    if (this.busy) {
      if (force) this.pendingCtl = this.pendingCtl ? concat(this.pendingCtl, bytes) : bytes;
      else { if (this.pending) this.stats.dropped++; this.pending = bytes; }
      return true;
    }
    this.write(bytes);
    return true;
  }

  // One packet of a stream: kept in order behind the control packets.
  sendStream(bytes) {
    if (!this.writer) return false;
    if (!this.busy) { this.write(bytes); return true; }
    this.stream.push(bytes);
    this.streamBytes += bytes.length;
    while (this.streamBytes > this.maxStreamBytes && this.stream.length > 1) {
      this.streamBytes -= this.stream.shift().length;
      this.stats.streamDropped++;
    }
    return true;
  }

  write(bytes) {
    this.busy = true;
    this.stats.frames++;
    this.stats.bytes += bytes.length;
    this.writer.write(bytes).then(() => {
      this.busy = false;
      const parts = [];
      if (this.pendingCtl) parts.push(this.pendingCtl);
      for (const p of this.stream) parts.push(p);
      if (this.pending) parts.push(this.pending);
      this.pendingCtl = null;
      this.pending = null;
      this.stream = [];
      this.streamBytes = 0;
      if (parts.length) this.write(parts.length === 1 ? parts[0] : concat(...parts));
    }, (err) => { this.busy = false; this.close(err.message); });
  }

  async close(reason = null) {
    const port = this.port;
    if (!port) return;
    this.port = null;
    const writer = this.writer;
    this.writer = null;
    try { if (this.reader) await this.reader.cancel(); } catch { /* gone */ }
    try { if (writer) { writer.releaseLock(); } } catch { /* pending write */ }
    try { await port.close(); } catch { /* unplugged */ }
    this.onState(false, reason);
  }
}

function concat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
