// BoardLink (laser over the ILDAWave's USB) against a simulated board port.
//   node tests/boardusb.test.mjs
import assert from "node:assert/strict";
import { BoardLink, boardPorts, ilwFrame } from "../web/js/boardusb.js";
import { LaserOut } from "../web/js/laser.js";

function cobsDecode(buf) {
  const out = [];
  for (let r = 0; r < buf.length;) {
    const code = buf[r++];
    for (let i = 1; i < code; i++) out.push(buf[r++]);
    if (code < 0xff && r < buf.length) out.push(0);
  }
  return out;
}

// A port that behaves like the board: answers HELLO, collects ILW datagrams.
function fakeBoard({ answers = true, slowMs = 0 } = {}) {
  const enc = new TextEncoder();
  let emit;
  const got = [];
  let cur = [];
  const port = {
    readable: new ReadableStream({ start(c) { emit = (s) => c.enqueue(enc.encode(s)); } }),
    writable: new WritableStream({
      async write(chunk) {
        if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
        for (const b of chunk) {
          if (b !== 0) { cur.push(b); continue; }
          const d = cobsDecode(cur); cur = [];
          const x = d.slice(0, -1).reduce((a, v) => a ^ v, 0);
          assert.equal(x, d.at(-1), "checksum");
          const dg = d.slice(0, -1);
          if (dg[0] === 0x49 && dg[1] === 0x7f) {
            if (answers) setTimeout(() => emit('I (123) ilw: some log\n{"t":"ilw","product":"ILDAWaveX16 V2","fw":"0.2.0-edfix8"}\n'), 5);
          } else got.push(dg);
        }
      },
    }),
    open: async () => {}, close: async () => {}, setSignals: async () => {},
    getInfo: () => ({ usbVendorId: 0x303a }), addEventListener() {}, removeEventListener() {},
  };
  return { port, got };
}

// framing: COBS of datagram + xor, zero bytes inside survive
{
  const dg = Uint8Array.of(0x49, 2, 1, 0, 0, 0x10, 0, 0, 255, 0);
  const f = ilwFrame(dg);
  assert.equal(f.at(-1), 0);
  assert.ok(!f.slice(0, -1).includes(0), "no zero inside a frame");
  const d = cobsDecode(Array.from(f.slice(0, -1)));
  assert.deepEqual(d.slice(0, -1), Array.from(dg));
}

// a port where no ILDAWave answers is closed again
{
  const { port } = fakeBoard({ answers: false });
  const link = new BoardLink();
  await assert.rejects(link.connect({ port, pick: false, timeoutMs: 150 }), /kein ILDAWave/);
  assert.equal(link.port, null);
  assert.equal(boardPorts.has(port), false);
}

// handshake, then LaserOut streams over it: CONFIG with clear first, points
// in order, keep-alive CONFIG without clear, STOP at the end
{
  const { port, got } = fakeBoard();
  const states = [];
  const link = new BoardLink({ onState: (c) => states.push(c) });
  await link.connect({ port, pick: false, timeoutMs: 600 });
  assert.ok(link.connected);
  assert.equal(link.info.fw, "0.2.0-edfix8");
  assert.ok(boardPorts.has(port));
  assert.deepEqual(states, [true]);

  const laser = new LaserOut({ storage: { get: (k, f) => f, set() {} }, send: (ip, p, payload) => link.connected && link.send(payload) });
  Object.assign(laser.cfg, { link: "usb", ip: "", pps: 20000, size: 0.5 });
  laser.start();
  const sr = 48000, block = 480, t0 = Date.now();
  for (let n = 0; n < sr * 1.3; n += block) {
    const l = new Float32Array(block), r = new Float32Array(block);
    for (let i = 0; i < block; i++) { const t = (n + i) / sr; l[i] = Math.sin(2 * Math.PI * 50 * t); r[i] = Math.cos(2 * Math.PI * 50 * t); }
    laser.push(l, r, sr);
    await new Promise((res) => setTimeout(res, 10));   // in real time, so the keep-alive is due
  }
  laser.stop();
  await new Promise((res) => setTimeout(res, 50));
  const cfgs = got.filter((d) => d[1] === 1), pts = got.filter((d) => d[1] === 2);
  console.log("usb:", { datagrams: got.length, configs: cfgs.map((d) => d[4]), points: pts.reduce((a, d) => a + d[2], 0), ms: Date.now() - t0, dropped: link.stats.dropped });
  assert.deepEqual(got[0].slice(0, 5), [0x49, 1, 1, 5, 3], "starts with CONFIG, output on + clear");
  assert.ok(cfgs.length >= 2 && cfgs.slice(1).every((d) => d[4] === 1), "keep-alive CONFIG: output on, no clear");
  assert.ok(pts.every((d) => d[2] <= 200 && d.length === 3 + 7 * d[2]));
  assert.deepEqual(got.at(-1), [0x49, 3, 0], "STOP last");
  assert.equal(link.stats.dropped, 0);
  await link.close();
  assert.equal(link.connected, false);
}

// a slow port: the backlog is capped, the oldest frames go
{
  const { port } = fakeBoard({ slowMs: 50 });
  const link = new BoardLink();
  await link.connect({ port, pick: false, timeoutMs: 600 });
  link.maxQueueBytes = 4000;
  for (let i = 0; i < 40; i++) link.send(new Uint8Array(3 + 7 * 200).fill(7));
  assert.ok(link.stats.dropped > 0 && link.queueBytes <= 4000, "backlog capped");
  await link.close();
}
console.log("boardusb tests ok");
