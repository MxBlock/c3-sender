// Output devices = Art-Net targets behind the C3 gateway.
//
// Target per device:
//   all       every node the C3 found by ArtPoll, one unicast each (default).
//             Each node only takes its own universe, so devices with different
//             channel maps share the signal by using different universes.
//   ip        one fixed node (for dedicated control later: own signal per device)
//   broadcast real Wi-Fi broadcast: no ACK/retry, lowest rate, DTIM delay -> fallback only
//
// Each device further: universe, base channel, layout (consecutive DMX
// channels: r, g, b, strobe or a constant), repeat (layout repeated n times,
// e.g. 25 WS2812 pixels "r,g,b" x 25), color order and gamma (per device,
// applied to r, g, b only: out = 255 * (in / 255) ^ gamma; 1 = linear). All devices get the
// same color (synchronous mode). The rendering mirrors live-light's
// livelight/outputs/artnet.py, it just runs here instead of in Python.
//
// Sending rule (as in live-light): a new color goes out at once, an
// unchanged one is repeated every KEEPALIVE_MS so a lost UDP packet is
// replaced quickly.

import { CMD, dmxPacket, packet } from "./gateway.js";
import { store } from "./store.js";

const KEEPALIVE_MS = 40; // 25/s
const ROLES = ["r", "g", "b", "strobe"];
const CONSTANTS = { mode: 255, on: 255, off: 0 };
const ORDERS = ["rgb", "rbg", "grb", "gbr", "brg", "bgr"];
const TARGETS = { all: "Alle Knoten", ip: "Feste IP", broadcast: "Broadcast" };
const ALL_IP = Uint8Array.of(0, 0, 0, 0);          // C3: every node found by ArtPoll
const BROADCAST_IP = Uint8Array.of(255, 255, 255, 255); // C3: subnet broadcast

const DEFAULT_DEVICES = [
  { name: "Strobe (DMX-Knoten)", target: "all", ip: "", universe: 0, base: 19, layout: "mode,strobe,r,g,b", repeat: 1, order: "rgb", enabled: true },
  { name: "WS2812-Leiste", target: "all", ip: "", universe: 1, base: 1, layout: "r,g,b", repeat: 25, order: "rgb", enabled: false },
];

export function parseLayout(text) {
  const out = [];
  for (const raw of String(text).split(",")) {
    const e = raw.trim().toLowerCase();
    if (ROLES.includes(e)) out.push(e);
    else if (e in CONSTANTS) out.push(CONSTANTS[e]);
    else if (/^\d+$/.test(e) && +e <= 255) out.push(+e);
    else throw new Error(`Layout: "${raw.trim()}" ist weder r, g, b, strobe, mode, on, off noch 0..255`);
  }
  if (!out.length) throw new Error("Layout ist leer");
  return out;
}

export function parseIp(text) {
  const m = /^\s*(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\s*$/.exec(text || "");
  if (!m) return null;
  const ip = m.slice(1).map(Number);
  return ip.every((b) => b <= 255) ? Uint8Array.from(ip) : null;
}

// Compiled form of one device: everything needed per frame, or an error.
export function compile(dev) {
  const target = dev.target in TARGETS ? dev.target : "all";
  const ip = target === "all" ? ALL_IP : target === "broadcast" ? BROADCAST_IP : parseIp(dev.ip);
  if (!ip) return { error: "IP fehlt (Knoten suchen oder eintragen)" };
  let layout;
  try { layout = parseLayout(dev.layout); } catch (err) { return { error: err.message }; }
  const repeat = Math.max(1, Math.min(512, dev.repeat | 0));
  const base = Math.max(1, Math.min(512, dev.base | 0));
  const used = base - 1 + layout.length * repeat;
  if (used > 512) return { error: `Kanal ${base} + ${layout.length}×${repeat} läuft über 512` };
  const length = Math.max(2, used + (used % 2)); // Art-Net wants an even length
  const slots = [];
  for (let k = 0; k < repeat; k++) layout.forEach((role, i) => slots.push([base - 1 + k * layout.length + i, role]));
  const order = ORDERS.includes(dev.order) ? dev.order : "rgb";
  const where = target === "all" ? "alle Knoten" : target === "broadcast" ? "Broadcast" : dev.ip;
  const gamma = Number.isFinite(+dev.gamma) && +dev.gamma > 0 ? Math.min(4, Math.max(0.2, +dev.gamma)) : 1;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.pow(v / 255, gamma));
  return { ip, universe: dev.universe | 0, data: new Uint8Array(length), slots, order, target, lut,
           broadcast: target === "broadcast" || ip[3] === 255, where, channels: `CH${base}–${used}` };
}

// One frame {r, g, b, strobe} (0..255) into the device's DMX data.
export function render(c, frame) {
  const lut = c.lut;
  const src = { r: lut[frame[c.order[0]]], g: lut[frame[c.order[1]]], b: lut[frame[c.order[2]]], strobe: frame.strobe };
  for (const [index, role] of c.slots) c.data[index] = typeof role === "number" ? role : src[role];
  return c.data;
}

export class Devices {
  constructor(listEl, gateway) {
    this.listEl = listEl;
    this.gateway = gateway;
    this.devices = store.get("devices", DEFAULT_DEVICES).map((d) => ({ target: parseIp(d.ip) ? "ip" : "all", ...d }));
    this.compiled = [];
    this.nodes = new Map(); // ip -> { name, uni, seen }
    this.live = new Map();  // ip -> stats text from the node
    this.lastKey = "";
    this.lastAt = 0;
    this.sent = 0;
    this.recompile();
  }

  save() { store.set("devices", this.devices); }

  recompile() {
    this.compiled = this.devices.map((d) => (d.enabled ? compile(d) : null));
    this.lastKey = ""; // force the next frame out
  }

  // Called once per hop with 0..255 values. Returns true if something was sent.
  push(r, g, b, strobe = 0, force = false) {
    if (!this.gateway.connected) return false;
    const now = performance.now();
    const key = r + "," + g + "," + b + "," + strobe;
    if (!force && key === this.lastKey && now - this.lastAt < KEEPALIVE_MS) return false;
    const frames = [];
    const frame = { r, g, b, strobe };
    for (const c of this.compiled) if (c && !c.error) frames.push(dmxPacket(c.ip, c.universe, render(c, frame)));
    // In the same write as the DMX: a separate light frame would replace it in the gateway's queue.
    // Same gamma as the main light (first active device), so both look alike.
    if (this.ledSync) {
      const main = this.compiled.find((c) => c && !c.error);
      const lut = main ? main.lut : null;
      frames.push(packet(CMD.LED, lut ? Uint8Array.of(lut[r], lut[g], lut[b]) : Uint8Array.of(r, g, b)));
    }
    if (!frames.length) return false;
    let total = 0;
    for (const f of frames) total += f.length;
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const f of frames) { bytes.set(f, o); o += f.length; }
    this.gateway.send(bytes, force);
    this.lastKey = key;
    this.lastAt = now;
    this.sent++;
    return true;
  }

  addNode(msg) {
    const known = this.nodes.get(msg.ip);
    if (known && known.name === (msg.name || "") && known.uni === (msg.uni ?? 0)) return; // re-poll: nothing new
    this.nodes.set(msg.ip, { name: msg.name || "", uni: msg.uni ?? 0 });
    // A fixed-IP device without an IP takes the first node it has none of yet.
    const taken = new Set(this.devices.map((d) => d.ip));
    for (const d of this.devices) {
      if (d.target === "ip" && !parseIp(d.ip) && !taken.has(msg.ip)) { d.ip = msg.ip; taken.add(msg.ip); this.save(); this.recompile(); break; }
    }
    this.render();
  }

  removeNode(ip) {
    this.nodes.delete(ip);
    this.live.delete(ip);
    this.render();
  }

  setLive(ip, text) {
    this.live.set(ip, text);
    for (const el of document.querySelectorAll("[data-ip]")) {
      if (el.dataset.ip === ip) el.textContent = formatStats(text);
    }
  }

  renderNodes() {
    const box = document.getElementById("nodes");
    if (!box) return;
    if (!this.nodes.size) { box.textContent = "Noch keine Knoten gefunden (ArtPoll alle 5 s)."; return; }
    box.replaceChildren(...[...this.nodes].map(([ip, n]) => {
      const row = document.createElement("div");
      row.className = "node";
      const name = document.createElement("strong");
      name.textContent = `${n.name || "Knoten"} @ ${ip}, Universe ${n.uni}`;
      const live = document.createElement("span");
      live.className = "live";
      live.dataset.ip = ip;
      live.textContent = this.live.has(ip) ? formatStats(this.live.get(ip)) : "";
      row.append(name, " ", live);
      return row;
    }));
  }

  render() {
    const datalist = document.getElementById("node-list");
    datalist.replaceChildren(...[...this.nodes].map(([ip, n]) => new Option(`${n.name} (Universe ${n.uni})`, ip)));
    this.renderNodes();
    this.listEl.replaceChildren(...this.devices.map((d, i) => this.renderDevice(d, i)));
  }

  renderDevice(dev, index) {
    const row = document.createElement("div");
    row.className = "device";
    const controls = document.createElement("div");
    controls.className = "device-controls";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "toggle" + (dev.enabled ? " active" : "");
    toggle.textContent = (dev.enabled ? "Sende an " : "Senden an ") + dev.name;
    toggle.addEventListener("click", () => { dev.enabled = !dev.enabled; this.changed(); });
    controls.appendChild(toggle);

    const field = (label, key, type, attrs = {}) => {
      const l = document.createElement("label");
      l.className = "field";
      l.textContent = label;
      const input = document.createElement(type === "select" ? "select" : "input");
      if (type === "select") for (const o of attrs.options) input.add(Array.isArray(o) ? new Option(o[1], o[0]) : new Option(o.toUpperCase(), o));
      else input.type = type;
      for (const [k, v] of Object.entries(attrs)) if (k !== "options") input.setAttribute(k, v);
      input.value = dev[key] ?? (key === "gamma" ? 1 : "");
      input.addEventListener("change", () => {
        dev[key] = type === "number" ? (key === "gamma" ? parseFloat(input.value) || 1 : parseInt(input.value, 10) || 0) : input.value.trim();
        this.changed();
      });
      l.appendChild(input);
      controls.appendChild(l);
    };
    field("Name", "name", "text", { size: 14 });
    field("Ziel", "target", "select", { options: Object.entries(TARGETS),
      title: "Alle Knoten = Unicast an jeden gefundenen Knoten (empfohlen). Feste IP = nur dieser Knoten. Broadcast = ohne ACK/Retry, nur als Notlösung." });
    if (dev.target === "ip") field("IP", "ip", "text", { list: "node-list", size: 13, placeholder: "192.168.4.x" });
    field("Universe", "universe", "number", { min: 0, max: 32767 });
    field("Start-CH", "base", "number", { min: 1, max: 512 });
    field("Layout", "layout", "text", { size: 16, title: "aufeinanderfolgende Kanäle: r, g, b, strobe, mode/on (=255), off (=0), 0..255" });
    field("× Wiederh.", "repeat", "number", { min: 1, max: 512, title: "Layout n-mal hintereinander, z. B. r,g,b × 25 Pixel" });
    field("Farbreihenf.", "order", "select", { options: ORDERS });
    field("Gamma", "gamma", "number", { min: 0.2, max: 4, step: 0.1, style: "width:4.5em",
      title: "Helligkeitskurve dieses Geräts: Ausgabe = 255·(Wert/255)^Gamma. 1 = linear (bisher), ~2.2 = typisch für LEDs. Gilt nur für r, g, b." });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn";
    remove.textContent = "Entfernen";
    remove.addEventListener("click", () => { this.devices.splice(index, 1); this.changed(); });
    controls.appendChild(remove);

    const status = document.createElement("span");
    const c = dev.enabled ? compile(dev) : null;
    status.className = "status" + (c && c.error ? " error" : "");
    status.textContent = !c ? "aus" : c.error ? c.error
      : `${c.where}, Universe ${dev.universe}, ${c.channels}` + (c.broadcast ? " (Broadcast: ohne ACK/Retry, kann ruckeln)" : "");
    controls.appendChild(status);

    row.append(controls);
    if (dev.target === "ip") {                     // "all": the node list shows the stats
      const live = document.createElement("div");
      live.className = "live";
      live.dataset.ip = dev.ip;
      live.textContent = this.live.has(dev.ip) ? formatStats(this.live.get(dev.ip)) : "";
      row.append(live);
    }
    return row;
  }

  add() {
    this.devices.push({ name: "Gerät " + (this.devices.length + 1), target: "all", ip: "", universe: 0, base: 1, layout: "r,g,b", repeat: 1, order: "rgb", enabled: true });
    this.changed();
  }

  changed() { this.save(); this.recompile(); this.render(); }
}

// "rx=98,lost=0,ooo=0,gap=23110,lat=812,loop=950,dmx=99,rssi=-51" -> readable
export function formatStats(text) {
  try {
    const s = Object.fromEntries(text.trim().split(",").map((p) => p.split("=")));
    if (!("rx" in s)) throw 0;
    return `Knoten: ${s.rx}/s empfangen, ${s.lost} verloren, ${s.ooo} verspätet, längste Lücke ${Math.round(s.gap / 1000)} ms, DMX ${s.dmx}/s, RSSI ${s.rssi} dBm`;
  } catch {
    return "Knoten: " + String(text).slice(0, 120);
  }
}
