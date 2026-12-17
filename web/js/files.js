// Files in the C3's flash (LittleFS), over the same USB link.
// Used to keep the web app itself on the C3 ("app.html"): the loader page
// (dist/c3_loader.html) reads it back and starts it.

import { CMD, packet } from "./gateway.js";

const CHUNK = 512;          // bytes per FWDATA packet (C3 receive buffer: 700 encoded)
const TIMEOUT_MS = 3000;

const nameBytes = (name) => new TextEncoder().encode(name + "\0");

// Waits for the first message that `match` accepts (or a "ferr").
function waitFor(gateway, match, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => { clearTimeout(timer); gateway.listeners.delete(on); fn(v); };
    const on = (msg) => {
      if (msg.t === "ferr") done(reject, new Error("C3: " + msg.msg));
      else if (match(msg)) done(resolve, msg);
    };
    const timer = setTimeout(() => done(reject, new Error("C3 antwortet nicht (Firmware ab v3 nötig)")), timeoutMs);
    gateway.listeners.add(on);
  });
}

export async function fileInfo(gateway, name) {
  const reply = waitFor(gateway, (m) => m.t === "finfo" && m.name === name);
  gateway.send(packet(CMD.FINFO, nameBytes(name)), true);
  return (await reply).size; // -1 = missing
}

// bytes: Uint8Array. progress(0..1). One chunk in flight, each acknowledged.
export async function uploadFile(gateway, name, bytes, progress = () => {}) {
  const head = new Uint8Array(4 + nameBytes(name).length);
  new DataView(head.buffer).setUint32(0, bytes.length, true);
  head.set(nameBytes(name), 4);
  let ack = waitFor(gateway, (m) => m.t === "fack");
  gateway.send(packet(CMD.FWBEGIN, head), true);
  let off = (await ack).off;
  while (off < bytes.length) {
    const part = bytes.subarray(off, off + CHUNK);
    const body = new Uint8Array(4 + part.length);
    new DataView(body.buffer).setUint32(0, off, true);
    body.set(part, 4);
    ack = waitFor(gateway, (m) => m.t === "fack");
    gateway.send(packet(CMD.FWDATA, body), true);
    off = (await ack).off; // the C3 says where it is (also after a lost chunk)
    progress(off / bytes.length);
  }
  const fin = waitFor(gateway, (m) => m.t === "fdone");
  gateway.send(packet(CMD.FWEND), true);
  return (await fin).size;
}
