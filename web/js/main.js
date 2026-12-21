// c3-sender: live-light without the Python server.
//
//   AudioFeed --(mag, rms per hop)--> Engine --(r, g, b per hop)--> Devices --> Gateway (Web Serial)
//                                       |                                          |
//                    calc editor ------>+                                 ESP32-C3 -> Art-Net
//                                       |
//                    charts <-----------+
//
// Engine, calc, lib, audio analysis and charts are live-light's modules,
// unchanged. Calculations are stored in the browser (localStorage) instead
// of calcs/*.js on disk; the built-in ones come from generated.js.

import { AudioFeed, INPUTS, listInputDevices } from "./audio.js";
import { compileCalc, resolveValues } from "./calc.js";
import { createSpectrogram, createSpectrum, createTimeChart, seriesStyle } from "./chart.js";
import { Engine } from "./engine.js";
import { Devices } from "./devices.js";
import { SerialRgb, isUsbSerial } from "./serialrgb.js";
import { ScreenColor } from "./screencolor.js";
import { Gateway, packet, wifiPacket, udpPacket, CMD } from "./gateway.js";
import { LaserOut } from "./laser.js";
import { BoardLink, boardPorts } from "./boardusb.js";
import { LASER_MODES } from "./laser-shapes.js";
import { fileInfo, uploadFile } from "./files.js";
import { flashAvailable, flashFirmware, latestFirmware, reportedVersion } from "./flash.js";
import { APP_BUILD, BUILTIN_CALCS } from "./generated.js";
import { store } from "./store.js";

const HOP_MS = 10;
const WINDOW_MS = 8000;
const FFT_SIZE = 2048;
const COMPILE_DELAY_MS = 300;  // after the last keystroke
const SAVE_DELAY_MS = 800;     // after the last successful compile
const TEST_PERIOD_MS = 1000;

const $ = (id) => document.getElementById(id);

const engine = new Engine({ hopMs: HOP_MS, windowMs: WINDOW_MS, fftSize: FFT_SIZE });
const light = { r: 0, g: 0, b: 0 }; // what is going out right now
let testTimer = null;

const gateway = new Gateway({ onMessage: onGatewayMessage, onState: onGatewayState });
const devices = new Devices($("devices"), gateway);
const serialRgb = new SerialRgb({ onState: onSerialState });
// Laser: stereo audio as XY points, ILW-UDP through the gateway (firmware v13+).
const laser = new LaserOut({
  ledColor: () => light,
  hasLight: () => Boolean(engine.runner),
  send: (ip, port, payload) => laser.cfg.link === "usb"
    ? boardLink.connected && boardLink.send(payload)
    : gateway.connected && gateway.sendStream(udpPacket(ip, port, payload)),
});
// Laser straight over the board's USB-C (no Wi-Fi in the path).
const boardLink = new BoardLink({ onState: onBoardState });
gateway.skipPort = (p) => boardPorts.has(p) || p === boardLink.port;
const LASER_MIN_FW = 13;
// T-Dongle-S3: its RGB LED mirrors the main light (sent along with every DMX write).
devices.ledSync = store.get("ledSync", false);
$("ledsync").checked = devices.ledSync;
$("ledsync").addEventListener("change", () => {
  devices.ledSync = $("ledsync").checked;
  store.set("ledSync", devices.ledSync);
  const { r, g, b } = light;
  pushAll(Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), 0, true);
});

// Every light frame goes to the Art-Net devices (via the C3) and the serial ESP.
function pushAll(r, g, b, strobe = 0, force = false) {
  serialRgb.push(r, g, b, force);
  return devices.push(r, g, b, strobe, force);
}

const screenColor = new ScreenColor({ preview: $("sc-preview"), swatch: $("sc-swatch"), onChange: updateScreenColorUi });

engine.onOutput = (r, g, b) => {
  const tinted = screenColor.apply(r, g, b);   // "Farbe vom Bildschirm": hue from the screen, brightness from the calc
  if (tinted) [r, g, b] = tinted;
  light.r = r; light.g = g; light.b = b;
  if (testTimer !== null) return;
  const R = Math.round(r * 255), G = Math.round(g * 255), B = Math.round(b * 255);
  // The laser is later than the LEDs (lead-in + DAC buffers): optionally hold
  // the LEDs back by the same amount. setTimeout keeps the order.
  const delay = laser.running ? laser.cfg.ledDelayMs | 0 : 0;
  if (delay > 0) setTimeout(() => { if (testTimer === null) pushAll(R, G, B, 0); }, delay);
  else pushAll(R, G, B, 0);
};

const setStatus = (el, text, isError = false) => {
  el.textContent = text || "";
  el.classList.toggle("error", isError);
};


// ---------------------------------------------------------------------------
// Audio input
// ---------------------------------------------------------------------------

const feed = new AudioFeed({
  hopMs: HOP_MS,
  fftSize: FFT_SIZE,
  onFrame: (mag, rms, octaves) => engine.push(mag, rms, octaves),
  onStereo: (l, r, sampleRate) => laser.push(l, r, sampleRate),
  onStop: (reason) => {
    laser.stop();
    $("start-btn").textContent = "Start";
    $("start-btn").classList.remove("active");
    $("loop-btn").disabled = !engine.hops;
    setLooping(false);
    setStatus($("input-status"), reason || "stopped", Boolean(reason));
    pushAll(0, 0, 0, 0, true);
    screenColor.detach();
  },
});

const inputSelect = $("input-select");
for (const input of INPUTS) inputSelect.add(new Option(input.label, input.id));
// Since build 2026-12-17 the whole screen is the default; an older stored
// "tab" choice would otherwise keep hiding it. Migrate once.
if (!store.get("inputV2", false)) { store.set("input", "screen"); store.set("inputV2", true); }
inputSelect.value = store.get("input", "screen");
if (!inputSelect.value) inputSelect.value = "screen";

async function updateInputFields() {
  const id = inputSelect.value;
  store.set("input", id);
  $("input-hint").textContent = INPUTS.find((i) => i.id === id).hint;
  $("device-field").hidden = id !== "device";
  updateScreenColorUi();
  $("file-field").hidden = id !== "file";
  if (id === "device") await fillDevices();
}

async function fillDevices() {
  const select = $("device-select");
  const keep = select.value || store.get("device", "");
  const devices = await listInputDevices().catch(() => []);
  select.replaceChildren(new Option("Default input", ""));
  devices.forEach((d, i) => d.deviceId && d.deviceId !== "default" && select.add(new Option(d.label || "Input " + (i + 1), d.deviceId)));
  select.value = keep;
  if (select.value !== keep) select.value = "";
}

inputSelect.addEventListener("change", updateInputFields);
$("device-select").addEventListener("change", () => store.set("device", $("device-select").value));

$("start-btn").addEventListener("click", async () => {
  if (feed.running) { feed.stop(); return; }
  setStatus($("input-status"), "starting…");
  try {
    await feed.start(inputSelect.value, { deviceId: $("device-select").value, file: $("file-input").files[0] });
  } catch (err) {
    setStatus($("input-status"), err.message || String(err), true);
    return;
  }
  if (!feed.running) return;
  screenColor.attach(feed.input && feed.input.video);
  engine.setSampleRate(feed.sampleRate);
  $("start-btn").textContent = "Stop";
  $("start-btn").classList.add("active");
  $("loop-btn").disabled = false;
  setStatus($("input-status"), `running · ${feed.sampleRate} Hz`);
  startLaser();
  if (inputSelect.value === "device") fillDevices(); // labels become available after permission
});

function setLooping(looping) {
  engine.setLooping(looping);
  $("loop-btn").classList.toggle("active", looping);
  $("loop-btn").textContent = looping ? "Zurück zu live" : "Letzte 8 s loopen";
}
$("loop-btn").addEventListener("click", () => setLooping(!engine.looping));

// ---------------------------------------------------------------------------
// Charts + light swatch
// ---------------------------------------------------------------------------

const playhead = () => (engine.looping ? engine.loopPos : null);
const hasData = () => engine.hops > 0;

const spectrumView = createSpectrum($("spectrum"), () =>
  hasData() ? { mag: engine.mags.subarray(engine.current * engine.nBins, (engine.current + 1) * engine.nBins), binHz: engine.binHz } : null);
const spectrogramView = createSpectrogram($("spectrogram"), () =>
  hasData() ? { mags: engine.mags, nBins: engine.nBins, size: engine.size, start: engine.head, hops: engine.hops,
                binHz: engine.binHz, hopMs: HOP_MS, playhead: playhead() } : null);

// Panel 1 shows one of the two views; the choice is remembered.
const SPECTRUM_MODES = { spectrum: spectrumView, spectrogram: spectrogramView };
let spectrum = spectrumView;
function setSpectrumMode(mode) {
  if (!(mode in SPECTRUM_MODES)) mode = "spectrum";
  $("spectrum-mode").value = mode;
  for (const name in SPECTRUM_MODES) {
    $(name).hidden = name !== mode;
    $("caption-" + name).hidden = name !== mode;
  }
  spectrum = SPECTRUM_MODES[mode];
  spectrum.draw();
  store.set("spectrumMode", mode);
}
$("spectrum-mode").addEventListener("change", () => setSpectrumMode($("spectrum-mode").value));
setSpectrumMode(store.get("spectrumMode", "spectrum"));

let plotNames = "";
const signals = createTimeChart($("signals-chart"), () => {
  if (!hasData() || !engine.plots.size) return null;
  let i = 0;
  const series = [];
  for (const [label, data] of engine.plots) series.push({ label, data, ...seriesStyle(i++) });
  return { size: engine.size, start: engine.head, hopMs: HOP_MS, series, playhead: playhead() };
});

const lightChart = createTimeChart($("light-chart"), () => hasData() && engine.runner
  ? { size: engine.size, start: engine.head, hopMs: HOP_MS, playhead: playhead(),
      series: [{ label: "light", data: engine.light, color: "#e8e6dc", width: 2 }] }
  : null, { height: 120 });

function updateLegend() {
  const names = [...engine.plots.keys()].join("\n");
  if (names === plotNames) return;
  plotNames = names;
  $("signals-legend").replaceChildren(...[...engine.plots.keys()].map((name, i) => {
    const { color, dash } = seriesStyle(i);
    const item = document.createElement("span");
    item.className = "legend-item";
    const line = document.createElement("span");
    line.className = "swatch-line" + (dash.length ? " dashed" : "");
    line.style.borderColor = color;
    item.append(line, name);
    return item;
  }));
}

const swatch = $("swatch");
const lightValue = $("light-value");
let drawnVersion = -1;
let lastSwatch = "";

function frame() {
  if (engine.version !== drawnVersion) {
    drawnVersion = engine.version;
    updateLegend();
    spectrum.draw();
    signals.draw();
    lightChart.draw();
    compareChart.draw();
  } else {
    if (spectrum.stale) spectrum.draw();
    if (signals.stale) signals.draw();
    if (lightChart.stale) lightChart.draw();
    if (compareChart.stale) compareChart.draw();
  }
  const css = `rgb(${Math.round(light.r * 255)},${Math.round(light.g * 255)},${Math.round(light.b * 255)})`;
  if (css !== lastSwatch) {
    lastSwatch = css;
    swatch.style.background = css;
    lightValue.textContent = Math.max(light.r, light.g, light.b).toFixed(2);
  }
  drawCompareLamps();
  requestAnimationFrame(frame);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else swatch.requestFullscreen().catch(() => {});
}
$("fullscreen-btn").addEventListener("click", toggleFullscreen);
swatch.addEventListener("dblclick", toggleFullscreen);

// ---------------------------------------------------------------------------
// Comparison: up to 4 calculations side by side on the same frames
// ---------------------------------------------------------------------------

const COMPARE_SLOTS = 4;
let compareTimer = null;
const scheduleCompareRefresh = () => { clearTimeout(compareTimer); compareTimer = setTimeout(refreshCompare, 150); };
const COMPARE_COLORS = ["#e8b04b", "#5aa9e6", "#7bc47f", "#d97fc4"];
const compareNames = () => {
  const names = store.get("compare.slots", []);
  return Array.from({ length: COMPARE_SLOTS }, (_, i) => names[i] || "");
};
const compareEls = [];
let compareSeq = 0;

function buildCompareSlots() {
  const box = $("compare-slots");
  box.replaceChildren();
  compareEls.length = 0;
  compareNames().forEach((name, i) => {
    const slot = document.createElement("div");
    slot.className = "compare-slot";
    slot.style.setProperty("--slot-color", COMPARE_COLORS[i]);
    const select = document.createElement("select");
    select.add(new Option("— leer —", ""));
    for (const n of allNames()) select.add(new Option(n + (n in BUILTIN_CALCS ? "" : " (eigene)"), n));
    select.value = allNames().includes(name) ? name : "";
    select.addEventListener("change", () => {
      const names = compareNames();
      names[i] = select.value;
      store.set("compare.slots", names);
      refreshCompare();
    });
    const lamp = document.createElement("div");
    lamp.className = "compare-lamp";
    lamp.title = "Simulierte Leuchte";
    const meta = document.createElement("div");
    meta.className = "compare-meta";
    const value = document.createElement("span");
    value.className = "value";
    value.textContent = "–";
    const use = document.createElement("button");
    use.type = "button";
    use.className = "btn";
    use.textContent = "Übernehmen";
    use.title = "Diese Berechnung unten öffnen und an die Geräte schicken";
    use.addEventListener("click", () => select.value && openCalc(select.value));
    const err = document.createElement("span");
    err.className = "error";
    meta.append(value, use, err);
    slot.append(select, lamp, meta);
    box.appendChild(slot);
    compareEls.push({ select, lamp, value, err, css: "" });
  });
}

// Compiles every chosen slot with its stored code + stored parameters and
// hands the set to the engine. Called on slot change and whenever the
// main calculation's code or parameters were saved.
async function refreshCompare() {
  const seq = ++compareSeq;
  const names = compareNames();
  const defs = await Promise.all(names.map(async (name) => {
    if (!name || !allNames().includes(name)) return null;
    try {
      const def = await compileCalc(storedCode(name));
      return { def, values: resolveValues(def.params, store.get("params." + name, {})) };
    } catch (err) {
      return { error: err };
    }
  }));
  if (seq !== compareSeq) return;
  const errors = engine.setCompare(defs.map((d) => (d && d.def ? d : null)));
  defs.forEach((d, i) => {
    const e = (d && d.error) || errors[i];
    compareEls[i].err.textContent = e ? errorText(e) : "";
  });
}

const compareChart = createTimeChart($("compare-chart"), () => {
  if (!hasData() || !engine.compare.some(Boolean)) return null;
  const names = compareNames();
  const series = [];
  engine.compare.forEach((c, i) => c && series.push({ label: names[i], data: c.light, color: COMPARE_COLORS[i], width: 1.8 }));
  return { size: engine.size, start: engine.head, hopMs: HOP_MS, series, playhead: playhead() };
}, { height: 140 });

function drawCompareLamps() {
  const now = engine.current;
  engine.compare.forEach((c, i) => {
    const el = compareEls[i];
    if (!el) return;
    let css = "#000", text = "–";
    if (c && hasData()) {
      const r = Math.round(c.r[now] * 255), g = Math.round(c.g[now] * 255), b = Math.round(c.b[now] * 255);
      css = `rgb(${r},${g},${b})`;
      text = c.light[now].toFixed(2);
      // glow around the lamp, like light on a wall
      el.lamp.style.boxShadow = `0 0 ${8 + 28 * c.light[now]}px ${2 + 10 * c.light[now]}px rgba(${r},${g},${b},${0.25 + 0.5 * c.light[now]})`;
    } else {
      el.lamp.style.boxShadow = "none";
    }
    if (css !== el.css) { el.css = css; el.lamp.style.background = css; }
    if (el.value.textContent !== text) el.value.textContent = text;
  });
}

// ---------------------------------------------------------------------------
// Calculations: editor, parameters, stored in the browser
// ---------------------------------------------------------------------------

const editor = $("calc-code");
const calcSelect = $("calc-select");
const calcStatus = $("calc-status");

const calc = {
  name: null,
  savedCode: "",       // what is stored for `name`
  def: null,           // last compiled definition that worked
  compileTimer: null,
  saveTimer: null,
  compiling: 0,        // sequence number, so a slow stale compile can't win
};

const userNames = () => store.get("calcs.user", []);
const allNames = () => [...new Set([...Object.keys(BUILTIN_CALCS), ...userNames()])];
const storedCode = (name) => store.get("code." + name, null) ?? BUILTIN_CALCS[name] ?? "";
const paramValues = () => store.get("params." + calc.name, {});
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

function renderParams(def, values) {
  const box = $("params");
  if (!def.params.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "Keine Parameter. `export const params = { name: { value, min, max } }` erzeugt Schieberegler.";
    box.replaceChildren(empty);
    return;
  }
  box.replaceChildren(...def.params.map((p) => {
    const control = document.createElement("div");
    control.className = "control";
    const setValue = (v) => {
      const next = { ...engine.values, [p.key]: v };
      store.set("params." + calc.name, next);
      reportRuntime(engine.setValues(next));
      if (compareNames().includes(calc.name)) scheduleCompareRefresh();
    };
    const addHint = () => {
      if (!p.hint) return;
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.textContent = p.hint;
      control.appendChild(hint);
    };
    if (p.toggle) {
      const label = document.createElement("label");
      label.className = "toggle-param";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = values[p.key] >= 0.5;
      box.addEventListener("change", () => setValue(box.checked ? 1 : 0));
      label.append(box, " " + p.label);
      control.appendChild(label);
      addHint();
      return control;
    }
    const label = document.createElement("label");
    const value = document.createElement("span");
    value.className = "value";
    const decimals = Math.max(0, -Math.floor(Math.log10(p.step) + 1e-9));
    const show = (v) => { value.textContent = v.toFixed(decimals); };
    label.append(p.label + ": ", value, p.unit ? " " + p.unit : "");
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = p.min; slider.max = p.max; slider.step = p.step;
    slider.value = values[p.key];
    show(values[p.key]);
    slider.addEventListener("input", () => {
      const v = parseFloat(slider.value);
      show(v);
      setValue(v);
    });
    control.append(label, slider);
    addHint();
    return control;
  }));
}

function reportRuntime(error) {
  if (error) setStatus(calcStatus, errorText(error), true);
  else if (calcStatus.classList.contains("error")) setStatus(calcStatus, "läuft");
}

const errorText = (err) => (err.line ? `Zeile ${err.line}: ` : "") + err.message;

async function applyCode({ save }) {
  const seq = ++calc.compiling;
  const code = editor.value;
  let def;
  try {
    def = await compileCalc(code);
  } catch (err) {
    if (seq === calc.compiling) setStatus(calcStatus, errorText(err) + " (letzte funktionierende Version läuft weiter)", true);
    return;
  }
  if (seq !== calc.compiling) return;
  const values = resolveValues(def.params, paramValues());
  const error = engine.setCalc(def, values);
  if (error) {
    setStatus(calcStatus, errorText(error) + (calc.def ? " (letzte funktionierende Version läuft weiter)" : ""), true);
    return;
  }
  calc.def = def;
  renderParams(def, values);
  setStatus(calcStatus, code === calc.savedCode ? "läuft" : "läuft · ungespeichert");
  if (save && code !== calc.savedCode) {
    clearTimeout(calc.saveTimer);
    calc.saveTimer = setTimeout(saveCode, SAVE_DELAY_MS);
  }
}

function saveCode() {
  const code = editor.value;
  if (code === BUILTIN_CALCS[calc.name]) store.remove("code." + calc.name);
  else store.set("code." + calc.name, code);
  calc.savedCode = code;
  updateResetButton();
  if (compareNames().includes(calc.name)) refreshCompare();
  if (!calcStatus.classList.contains("error")) setStatus(calcStatus, "läuft · gespeichert");
}

function updateResetButton() {
  $("calc-reset").hidden = !(calc.name in BUILTIN_CALCS) || editor.value === BUILTIN_CALCS[calc.name];
}

async function openCalc(name) {
  clearTimeout(calc.compileTimer);
  clearTimeout(calc.saveTimer);
  calc.name = name;
  calc.savedCode = storedCode(name);
  calc.def = null;
  editor.value = calc.savedCode;
  fillCalcSelect();
  store.set("calc", name);
  updateResetButton();
  await applyCode({ save: false });
}

function fillCalcSelect() {
  if (compareEls.length && compareEls[0].select.options.length !== allNames().length + 1) { buildCompareSlots(); refreshCompare(); }
  calcSelect.replaceChildren(...allNames().map((n) => new Option(n + (n in BUILTIN_CALCS ? "" : " (eigene)"), n)));
  calcSelect.value = calc.name;
}

async function createCalc(name, code) {
  if (!NAME_RE.test(name)) throw new Error("Name: nur Buchstaben, Ziffern, - und _");
  if (allNames().includes(name)) throw new Error(`"${name}" gibt es schon`);
  store.set("calcs.user", [...userNames(), name]);
  store.set("code." + name, code);
  await openCalc(name);
}

editor.addEventListener("input", () => {
  clearTimeout(calc.compileTimer);
  setStatus(calcStatus, "bearbeite…");
  calc.compileTimer = setTimeout(() => applyCode({ save: true }).then(updateResetButton), COMPILE_DELAY_MS);
});

editor.addEventListener("keydown", (ev) => {
  if (ev.key !== "Tab" || ev.shiftKey || ev.ctrlKey || ev.altKey) return;
  ev.preventDefault();
  document.execCommand("insertText", false, "  ");
});

calcSelect.addEventListener("change", () => openCalc(calcSelect.value));

$("calc-new").addEventListener("click", async () => {
  const name = (prompt("Name der neuen Berechnung (Buchstaben, Ziffern, - und _):", calc.name ? calc.name + "-kopie" : "my-calc") || "").trim();
  if (!name) return;
  try { await createCalc(name, editor.value || STARTER); } catch (err) { setStatus(calcStatus, err.message, true); }
});

$("calc-export").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([editor.value], { type: "text/javascript" }));
  a.download = calc.name + ".js";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$("calc-import").addEventListener("click", () => $("calc-file-input").click());
$("calc-file-input").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  let name = file.name.replace(/\.(m?js)$/i, "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  const code = await file.text();
  try {
    if (allNames().includes(name)) {
      if (!confirm(`"${name}" überschreiben?`)) return;
      store.set("code." + name, code);
      await openCalc(name);
    } else {
      await createCalc(name, code);
    }
  } catch (err) { setStatus(calcStatus, err.message, true); }
});

$("calc-reset").addEventListener("click", async () => {
  if (!(calc.name in BUILTIN_CALCS) || !confirm("Eigene Änderungen verwerfen?")) return;
  store.remove("code." + calc.name);
  await openCalc(calc.name);
});

$("params-reset").addEventListener("click", () => {
  if (!calc.def) return;
  store.set("params." + calc.name, {});
  const values = resolveValues(calc.def.params, {});
  renderParams(calc.def, values);
  reportRuntime(engine.setValues(values));
});

const STARTER = `export const params = {
  release: { label: "Release", value: 200, min: 0, max: 1000, step: 10, unit: "ms" },
};

export function create({ lib }) {
  const onset = lib.onset();
  const envelope = lib.follower();
  return (frame, p) => {
    const hit = onset(frame.mag);
    return { light: envelope(hit, p.release), plots: { onset: hit } };
  };
}
`;

// ---------------------------------------------------------------------------
// Gateway (ESP32-C3 over Web Serial) + devices
// ---------------------------------------------------------------------------

const gwBtn = $("gw-btn");
const logLines = [];
let gwInfo = null;

function log(text) {
  const t = new Date().toLocaleTimeString();
  logLines.push(`${t}  ${text}`);
  if (logLines.length > 200) logLines.shift();
  $("gw-log").textContent = logLines.join("\n");
  $("gw-log").scrollTop = 1e9;
}

function onGatewayState(connected, reason) {
  setTimeout(updateFirmwareButton);
  clearTimeout(helloTimer);
  gwInfo = null;
  $("ledsync-field").hidden = true;
  showFirmware("waiting");
  if (connected) helloTimer = setTimeout(() => { if (!gwInfo) { showFirmware("silent"); log("Firmware antwortet nicht (kein hello). Gateway ab- und anstecken oder Firmware flashen."); } }, 3000);
  gwBtn.textContent = connected ? "Verbunden · trennen" : "Verbinden";
  gwBtn.classList.toggle("active", connected);
  $("poll-btn").disabled = !connected;
  $("wifi-btn").disabled = !connected;
  $("app-upload").disabled = !connected;
  if (!connected) { $("gw-live").textContent = ""; $("wifi-form").hidden = true; }
  setStatus($("gw-status"), connected ? "" : reason || "", Boolean(reason));
  log(connected ? "USB verbunden" : "USB getrennt" + (reason ? ": " + reason : ""));
}

function onGatewayMessage(msg) {
  switch (msg.t) {
    case "hello":
      clearTimeout(helloTimer);
      gwInfo = msg;
      if (laser.cfg.enabled && reportedVersion(msg) < LASER_MIN_FW)
        log(`Laser braucht Gateway-Firmware v${LASER_MIN_FW} (Befehl UDP), läuft: v${reportedVersion(msg)}`);
      $("ledsync-field").hidden = !msg.rgbled;
      $("gw-info").textContent = `${msg.fw} · ${msg.mode === "ap" ? "Access Point" : "Station"} „${msg.ssid}“, Kanal ${msg.ch}, IP ${msg.ip}` +
        (msg.wifi ? "" : " · WLAN nicht verbunden") +
        (msg.defpass ? " · ⚠ Platzhalter-Passwort: unter „WLAN…“ das Passwort der Knoten eintragen" : "");
      log("Gateway: " + $("gw-info").textContent);
      updateFirmwareButton();
      break;
    case "node":
      if (!devices.nodes.has(msg.ip)) log(`Knoten gefunden: ${msg.name} @ ${msg.ip}, Universe ${msg.uni}`);
      devices.addNode(msg);
      break;
    case "gone":
      log(`Knoten weg (kein ArtPollReply mehr): ${msg.ip}`);
      devices.removeNode(msg.ip);
      break;
    case "stats":
      devices.setLive(msg.ip, msg.txt);
      break;
    case "gw": {
      const s = gateway.stats;
      $("gw-live").textContent = `Gateway: ${msg.in} Pakete/s von USB, ${msg.out} Art-Net/s gesendet` +
        (msg.err ? `, ${msg.err} Sendefehler` : "") + (msg.udp != null ? `, ${msg.udp} Laser-UDP/s` + (msg.udperr ? ` (${msg.udperr} Fehler)` : "") : "") + (msg.retry ? `, ${msg.retry} nachgesendet (WLAN-Puffer voll)` : "") + (msg.bad ? `, ${msg.bad} kaputte Frames` : "") +
        (msg.nonode ? `, ${msg.nonode} per Broadcast (noch kein Knoten gefunden)` : "") +
        (msg.nodes != null ? `, ${msg.nodes} Knoten` : "") +
        `, ${msg.sta} WLAN-Client(s)` + (msg.ips ? ` (${msg.ips})` : "") + `, längste Loop ${msg.loop} µs` + (msg.rssi ? `, RSSI ${msg.rssi} dBm` : "");
      $("tx-live").textContent = `Browser: ${s.frames} USB-Writes/s, ${s.dropped} verworfen`;
      s.frames = 0; s.dropped = 0; s.bytes = 0;
      break;
    }
    case "fack": case "fbegin": case "fdata": case "fend": case "fdone": case "finfo":
      break;                                  // file transfer, handled by files.js, too chatty for the log
    default:
      log(msg.msg ?? JSON.stringify(msg));
  }
}

gwBtn.addEventListener("click", async () => {
  if (gateway.connected) { await gateway.close(); return; }
  setStatus($("gw-status"), "verbinde…");
  try { await gateway.connect(); } catch (err) {
    setStatus($("gw-status"), err.name === "NotFoundError" ? "kein Port gewählt" : err.message, err.name !== "NotFoundError");
  }
});

$("poll-btn").addEventListener("click", () => { gateway.send(packet(CMD.POLL), true); log("ArtPoll gesendet"); });

$("wifi-btn").addEventListener("click", () => {
  const form = $("wifi-form");
  form.hidden = !form.hidden;
  if (!form.hidden && gwInfo) {
    $("wifi-mode").value = gwInfo.mode;
    $("wifi-ssid").value = gwInfo.ssid;
    $("wifi-ch").value = gwInfo.mode === "ap" ? gwInfo.ch : 6;
  }
});

$("wifi-save").addEventListener("click", () => {
  const cfg = { mode: $("wifi-mode").value, ssid: $("wifi-ssid").value.trim(), pass: $("wifi-pass").value,
                channel: parseInt($("wifi-ch").value, 10) || 6 };
  if (!cfg.ssid || cfg.ssid.length > 32) { setStatus($("gw-status"), "SSID: 1–32 Zeichen", true); return; }
  if (cfg.pass && (cfg.pass.length < 8 || cfg.pass.length > 63)) { setStatus($("gw-status"), "Passwort: leer oder 8–63 Zeichen", true); return; }
  gateway.send(wifiPacket(cfg), true);
  $("wifi-pass").value = "";
  $("wifi-form").hidden = true;
  log(`WLAN-Einstellungen gesendet (${cfg.mode}, „${cfg.ssid}“), Gateway startet neu`);
});

// ---- firmware update (hosted version only) ----
let fwLatest = null;

// Firmware badge next to "Verbinden": what runs on the C3, compared with the
// newest one this page offers. "keine Antwort" = the port is open but the
// firmware never said hello (crashed, or still in the flasher after an update).
let helloTimer = null;
function showFirmware(state) {
  const el = $("fw-version");
  el.hidden = !gateway.connected;
  el.className = "fw-badge";
  if (!gateway.connected) return;
  if (state === "waiting") { el.textContent = "Firmware: …"; return; }
  if (state === "silent") {
    el.textContent = "Firmware: keine Antwort";
    el.classList.add("bad");
    el.title = "Der Port ist offen, aber die Firmware meldet sich nicht. Gateway einmal ab- und wieder anstecken. Hilft das nicht: Firmware flashen.";
    return;
  }
  const v = reportedVersion(gwInfo);
  const latest = fwLatest ? fwLatest.version : null;
  el.textContent = `Firmware v${v}` + (latest == null ? "" : v >= latest ? " ✓ aktuell" : ` (neu: v${latest})`);
  el.classList.add(latest == null || v >= latest ? "ok" : "old");
  el.title = gwInfo.fw || "";
}

function updateFirmwareButton() {
  if (gwInfo && gateway.connected) showFirmware();
  const btn = $("fw-btn");
  if (!fwLatest) { btn.hidden = true; return; }
  btn.hidden = false;
  const current = gwInfo && gateway.connected ? reportedVersion(gwInfo) : null;
  const outdated = current !== null && current < fwLatest.version;
  btn.textContent = outdated ? `Firmware-Update v${current} → v${fwLatest.version}` : `Firmware v${fwLatest.version} flashen…`;
  btn.classList.toggle("active", outdated);
  btn.title = "Schreibt die Gateway-Firmware per USB auf das Gateway (C3 oder S3, wird erkannt). WLAN-Einstellungen bleiben erhalten.";
}

$("fw-btn").addEventListener("click", async () => {
  if (!fwLatest || !confirm(`Firmware v${fwLatest.version} auf das Gateway schreiben?\nDer Chip (ESP32-C3 oder T-Dongle-S3) wird erkannt.\nDauert ~20 s, WLAN-Einstellungen bleiben erhalten.`)) return;
  const btn = $("fw-btn"), bar = $("fw-progress");
  btn.disabled = true;
  bar.hidden = false;
  bar.value = 0;
  setStatus($("gw-status"), "Firmware wird geschrieben – USB nicht trennen");
  try {
    await flashFirmware({ gateway, manifest: fwLatest, log, progress: (p) => { bar.value = p; } });
    setStatus($("gw-status"), `Firmware v${fwLatest.version} geschrieben, warte auf Neustart…`);
    // Success = the new firmware reports itself after the reboot.
    const t0 = performance.now();
    while (performance.now() - t0 < 10000 && !(gwInfo && reportedVersion(gwInfo) === fwLatest.version)) await new Promise((r) => setTimeout(r, 250));
    if (gwInfo && reportedVersion(gwInfo) === fwLatest.version) {
      setStatus($("gw-status"), `Firmware v${fwLatest.version} läuft ✓`);
      log(`Firmware-Update erfolgreich: v${fwLatest.version} läuft`);
    } else {
      setStatus($("gw-status"), "Geschrieben, aber die neue Firmware meldet sich nicht: Gateway einmal ab- und wieder anstecken", true);
    }
  } catch (err) {
    setStatus($("gw-status"), "Flashen fehlgeschlagen: " + (err.message || err), true);
    log("Flashen fehlgeschlagen: " + (err.message || err));
  } finally {
    btn.disabled = false;
    bar.hidden = true;
  }
});

// ---- the app itself as a file on the C3 (started by dist/c3_loader.html) ----
async function storeApp(bytes, source) {
  const bar = $("fw-progress");
  bar.hidden = false;
  bar.value = 0;
  $("app-upload").disabled = true;
  setStatus($("gw-status"), "App wird auf den C3 geschrieben…");
  try {
    const t0 = performance.now();
    const size = await uploadFile(gateway, "app.html", bytes, (p) => { bar.value = p; });
    const s = ((performance.now() - t0) / 1000).toFixed(1);
    setStatus($("gw-status"), `App gespeichert (${(size / 1024).toFixed(0)} KB in ${s} s)`);
    log(`App auf C3 gespeichert: ${source}, ${size} Bytes, ${s} s`);
  } catch (err) {
    setStatus($("gw-status"), "Speichern fehlgeschlagen: " + err.message, true);
  } finally {
    bar.hidden = true;
    $("app-upload").disabled = !gateway.connected;
  }
}

$("app-upload").addEventListener("click", async () => {
  // Hosted version: the single-file build sits next to the page. From a file
  // (file://) the page can't read itself: pick dist/c3_sender.html instead.
  try {
    const resp = await fetch(new URL("c3_sender.html", document.baseURI), { cache: "no-cache" });
    if (resp.ok) {
      const old = await fileInfo(gateway, "app.html").catch(() => -1);
      if (!confirm(`App (${location.host}) auf den C3 schreiben?` + (old >= 0 ? ` Ersetzt die gespeicherte (${(old / 1024).toFixed(0)} KB).` : ""))) return;
      await storeApp(new Uint8Array(await resp.arrayBuffer()), "online-Version");
      return;
    }
  } catch { /* file:// or offline */ }
  $("app-file").click();
});

$("app-file").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (file) await storeApp(new Uint8Array(await file.arrayBuffer()), file.name);
});

$("add-device").addEventListener("click", () => devices.add());

// White/black once a second on every enabled device, independent of audio.
$("test-btn").addEventListener("click", () => {
  const btn = $("test-btn");
  if (testTimer !== null) {
    clearInterval(testTimer);
    testTimer = null;
    btn.textContent = "Testblitz";
    btn.classList.remove("active");
    pushAll(0, 0, 0, 0, true);
    return;
  }
  let on = false;
  const flash = () => { on = !on; const v = on ? 255 : 0; pushAll(v, v, v, v, true); };
  btn.textContent = "Testblitz stoppen";
  btn.classList.add("active");
  flash();
  testTimer = setInterval(flash, TEST_PERIOD_MS);
});

// ---------------------------------------------------------------------------

async function init() {
  $("app-build").textContent = `App ${APP_BUILD.date} · ${APP_BUILD.hash}`;
  if (!Gateway.supported) {
    gwBtn.disabled = true;
    setStatus($("gw-status"), "Dieser Browser kann kein Web Serial: Chrome oder Edge am Desktop verwenden" +
      (window.isSecureContext ? "" : " (und die Seite per https, localhost oder als Datei öffnen)"), true);
  }
  devices.render();
  updateInputFields();
  // Hosted version: installable app (offline via service worker) + firmware updates.
  if (flashAvailable() && "serviceWorker" in navigator && document.querySelector('link[rel="manifest"]')) {
    navigator.serviceWorker.register("sw.js").catch((err) => log("Service Worker: " + err.message));
  }
  latestFirmware().then((m) => { fwLatest = m; updateFirmwareButton(); });
  requestAnimationFrame(frame);
  const wanted = store.get("calc", "flash-decay");
  buildCompareSlots();
  await openCalc(allNames().includes(wanted) ? wanted : allNames()[0]);
  refreshCompare();
  // Plug and play: a port this page was allowed before connects without the
  // picker -- now, and whenever the C3 is plugged in (or re-enumerates after
  // a restart) while the page is open.
  if (Gateway.supported) {
    navigator.serial.addEventListener("connect", (ev) => {
      if (isUsbSerial(ev.target)) {           // CH340/CP210x: the old-system ESP, not the C3
        if (!serialRgb.connected && serialRgb.cfg.enabled) setTimeout(() => serialRgb.connect({ port: ev.target, pick: false }).catch((err) => onSerialState(false, err.message)), 300);
        return;
      }
      if (boardPorts.has(ev.target)) {          // the ILDAWave again (after a restart or re-plug)
        if (!boardLink.port) setTimeout(() => connectBoard({ port: ev.target, pick: false }), 1500);
        return;
      }
      if (!gateway.connected && !gateway.hold) setTimeout(() => gateway.connect({ port: ev.target }).catch((err) => log("Auto-Verbinden: " + err.message)), 300);
    });
    // Two Espressif ports allowed (dongle + ILDAWave, same USB IDs): find the
    // board first, so the gateway does not take its port.
    const esp = (await navigator.serial.getPorts()).filter((p) => p.getInfo().usbVendorId === 0x303a);
    if (laser.cfg.link === "usb" || esp.length > 1) await autoConnectBoard(esp);
    if (await gateway.knownPort()) gateway.connect({ pick: false }).catch(() => {});
    if (serialRgb.cfg.enabled && await serialRgb.knownPort()) serialRgb.connect({ pick: false }).catch((err) => onSerialState(false, err.message));
  }
}

// ---------------------------------------------------------------------------
// Old-system ESP over USB serial ("R,G,B\n")
// ---------------------------------------------------------------------------

function onSerialState(connected, text) {
  $("ser-btn").textContent = connected ? "Trennen" : "Verbinden";
  $("ser-btn").classList.toggle("active", connected);
  setStatus($("ser-status"), text || (connected ? "verbunden" : "getrennt"), !connected && Boolean(text) && text !== "getrennt");
  if (text) log("ESP seriell: " + text);
}
{
  const order = $("ser-order");
  for (const o of ["rgb", "rbg", "grb", "gbr", "brg", "bgr"]) order.add(new Option(o.toUpperCase(), o));
  order.value = serialRgb.cfg.order;
  $("ser-baud").value = serialRgb.cfg.baud;
  $("ser-enabled").checked = serialRgb.cfg.enabled;
  order.addEventListener("change", () => serialRgb.set("order", order.value));
  $("ser-enabled").addEventListener("change", (e) => serialRgb.set("enabled", e.target.checked));
  $("ser-baud").addEventListener("change", async (e) => {
    serialRgb.set("baud", Math.max(300, Math.min(4000000, e.target.value | 0)) || 115200);
    e.target.value = serialRgb.cfg.baud;
    if (serialRgb.connected) { const port = serialRgb.port; await serialRgb.close(); serialRgb.connect({ port }).catch((err) => onSerialState(false, err.message)); }
  });
  $("ser-btn").addEventListener("click", async () => {
    if (serialRgb.connected) { await serialRgb.close("getrennt"); return; }
    try {
      await serialRgb.connect({ pick: true });
      if (!serialRgb.cfg.enabled) { serialRgb.set("enabled", true); $("ser-enabled").checked = true; }
    } catch (err) {
      if (err.name !== "NotFoundError") onSerialState(false, err.message); // NotFoundError = picker cancelled
    }
  });
}

// ---------------------------------------------------------------------------
// Farbe vom Bildschirm
// ---------------------------------------------------------------------------

function updateScreenColorUi() {
  const capture = ["screen", "tab"].includes(inputSelect.value);
  $("sc-row").hidden = !capture;
  $("sc-enabled").checked = screenColor.enabled;
  $("sc-preview").hidden = !(capture && screenColor.enabled && screenColor.video);
  setStatus($("sc-status"), !screenColor.enabled ? "" : screenColor.video
    ? "Messpunkt im Vorschaubild anklicken (z. B. Spotify-Hintergrund). Helligkeit kommt weiter aus der Berechnung."
    : "greift nach „Start“ mit Bildschirm- oder Tab-Aufnahme");
}
$("sc-enabled").addEventListener("change", (e) => { screenColor.setEnabled(e.target.checked); if (e.target.checked) screenColor.sample(); });

init();

// ---------------------------------------------------------------------------
// Laser (ILDAWaveX16): stereo audio as an XY picture
// ---------------------------------------------------------------------------

async function autoConnectBoard(ports) {
  for (const port of ports) {
    if (boardLink.port || port === gateway.port) return;
    try { await boardLink.connect({ port, pick: false, timeoutMs: 900 }); return; } catch { /* not the board */ }
  }
}

async function connectBoard(opts) {
  try {
    await boardLink.connect(opts);
  } catch (err) {
    if (err.name !== "NotFoundError") setStatus($("laser-status"), "Board: " + err.message, true);
  }
}

function onBoardState(connected, reason) {
  updateLaserLinkUi();
  if (connected) {
    log(`Laser-Board per USB: ${boardLink.info.product || "ILDAWave"} ${boardLink.info.fw || ""}`);
    if (laser.running && laser.cfg.link === "usb") laser.sendConfig();   // a restarted board: configure it again
  } else if (reason) {
    log("Laser-Board USB: " + reason);
  }
}

function updateLaserLinkUi() {
  const usb = laser.cfg.link === "usb";
  $("laser-ip-field").hidden = usb;
  const btn = $("laser-usb-btn");
  btn.hidden = !usb;
  btn.textContent = boardLink.connected ? `Board verbunden (${boardLink.info.fw || "?"}) · trennen` : "Board verbinden";
  btn.classList.toggle("active", boardLink.connected);
}

function startLaser() {
  if (!laser.cfg.enabled || !feed.running || laser.running) return;
  if (laser.cfg.link !== "usb" && gwInfo && reportedVersion(gwInfo) < LASER_MIN_FW) {
    setStatus($("laser-status"), `Gateway-Firmware v${LASER_MIN_FW} nötig`, true);
    return;
  }
  try {
    // At most ~150 ms of points may wait for the USB link; older ones are dropped.
    gateway.maxStreamBytes = Math.max(8192, Math.round(laser.cfg.pps * 0.15 * 7.2));
    boardLink.maxQueueBytes = gateway.maxStreamBytes;
    laser.start();
    setStatus($("laser-status"), "läuft");
  } catch (err) {
    setStatus($("laser-status"), err.message, true);
  }
}

function initLaserUi() {
  const c = laser.cfg;
  const nums = ["size", "gain", "intensity", "offX", "offY", "bright", "blank", "minBright", "thrR", "thrG", "thrB", "lvlR", "lvlG", "lvlB"];
  $("laser-enabled").checked = c.enabled;
  $("laser-ip").value = c.ip;
  $("laser-pps").value = c.pps;
  $("laser-holdMs").value = c.holdMs;
  $("laser-leadMs").value = c.leadMs;
  $("laser-gamma").value = c.gamma;
  $("laser-gamma").addEventListener("change", (e) => {
    const v = Math.max(0.2, Math.min(4, parseFloat(e.target.value) || 1));
    e.target.value = v;
    laser.set("gamma", v);
  });
  $("laser-ledDelayMs").value = c.ledDelayMs;
  $("laser-ledDelayMs").addEventListener("change", (e) => {
    const v = Math.max(0, Math.min(500, Math.round(+e.target.value) || 0));
    e.target.value = v;
    laser.set("ledDelayMs", v);
  });
  $("laser-color").value = c.color;
  for (const k of nums) $("laser-" + k).value = c[k];
  for (const k of ["swap", "invX", "invY", "auto"]) $("laser-" + k).checked = c[k];
  if (!LASER_MODES.some(([m]) => m === c.mode)) laser.set("mode", "xy");   // mode from an older version
  $("laser-colorMode").value = c.colorMode;
  $("laser-colorMode").addEventListener("change", (e) => laser.set("colorMode", e.target.value));
  for (const [v, label] of LASER_MODES) $("laser-mode").append(new Option(label, v));
  $("laser-mode").value = c.mode;
  $("laser-mode").addEventListener("change", (e) => laser.set("mode", e.target.value));
  $("laser-link").value = c.link;
  $("laser-link").addEventListener("change", (e) => {
    const was = laser.running;
    if (was) laser.stop();
    laser.set("link", e.target.value);
    updateLaserLinkUi();
    if (was) startLaser();
  });
  $("laser-usb-btn").addEventListener("click", async () => {
    if (boardLink.port) { await boardLink.close(); return; }
    connectBoard({ pick: true });
  });
  updateLaserLinkUi();

  $("laser-enabled").addEventListener("change", (e) => {
    laser.set("enabled", e.target.checked);
    if (e.target.checked) startLaser();
    else { laser.stop(); setStatus($("laser-status"), "aus"); }
  });
  $("laser-ip").addEventListener("change", (e) => {
    const was = laser.running;
    if (was) laser.stop();
    laser.set("ip", e.target.value.trim());
    if (!laser.ip) setStatus($("laser-status"), "IP ungültig", true);
    else if (was) startLaser();
  });
  $("laser-pps").addEventListener("change", (e) => {
    const v = Math.max(1000, Math.min(100000, Math.round(+e.target.value / 100) * 100)) || 30000;
    e.target.value = v;
    laser.set("pps", v);
  });
  $("laser-leadMs").addEventListener("change", (e) => {
    const v = Math.max(0, Math.min(300, Math.round(+e.target.value) || 0));
    e.target.value = v;
    laser.set("leadMs", v);
  });
  $("laser-holdMs").addEventListener("change", (e) => {
    const v = Math.max(10, Math.min(2000, +e.target.value | 0)) || 150;
    e.target.value = v;
    laser.set("holdMs", v);
  });
  $("laser-color").addEventListener("input", (e) => laser.set("color", e.target.value));
  for (const k of nums) $("laser-" + k).addEventListener("input", (e) => laser.set(k, +e.target.value));
  for (const k of ["swap", "invX", "invY", "auto"]) $("laser-" + k).addEventListener("change", (e) => laser.set(k, e.target.checked));

  setInterval(() => {
    if (!laser.running) return;
    const usb = laser.cfg.link === "usb";
    const st = laser.stats, d = usb ? boardLink.stats.dropped : gateway.stats.streamDropped;
    const pts = st.points, blank = st.blanked;
    setStatus($("laser-status"),
      `${pts} Punkte/s` + (pts ? ` · ${Math.round(100 * blank / pts)} % dunkel` : "") +
      (usb ? " · USB" : "") +
      (st.failed ? ` · ${st.failed} ohne ${usb ? "Board-Verbindung" : "Gateway"}` : "") + (d ? ` · ${d} Pakete verworfen (USB-Stau)` : ""),
      Boolean(st.failed || d));
    st.points = 0; st.packets = 0; st.failed = 0; st.blanked = 0;
    gateway.stats.streamDropped = 0;
    boardLink.stats.dropped = 0;
  }, 1000);
}
initLaserUi();
