// Loading and running a calculation.
//
// A calculation is a tiny ES module (a file in calcs/, or whatever is in the
// editor right now):
//
//   export const params = { decay: { label: "Decay", value: 200, min: 0, max: 1000, step: 10, unit: "ms" } };
//   export function create(ctx) {            // ctx: { hopMs, sampleRate, fftSize, nBins, binHz, lib }
//     // ...state lives here...
//     return (frame, p) => {                 // frame: { mag, rms, time, band(loHz, hiHz), octaves[9] }, p: slider values
//                                            // octaves[j]: amplitude 31.25*2^j .. 31.25*2^(j+1) Hz (filter bank, not FFT)
//       return { light: 0.5, hue: 280, plots: { anything: 0.5 } };
//     };
//   }
//
// The step function may return:
//   a number                      brightness 0..1 (white)
//   { light, hue?, sat? }         brightness 0..1, hue in degrees (omit for white), saturation 0..1
//   { rgb: [r, g, b] }            direct color, each 0..1
// plus an optional `plots: { name: value }` -- every name becomes a line in
// the Signals chart.

import { clamp01, hsvToRgb } from "./lib.js";

export class CalcError extends Error {
  constructor(message, line = null) {
    super(message);
    this.name = "CalcError";
    this.line = line; // 1-based line in the calculation's code, when known
  }
}

const inBrowser = typeof document !== "undefined";

// Imports a string of code as an ES module and returns its exports.
// The blob URL is deliberately never revoked: stack traces of later runtime
// errors point into it. A calc is a few KB; they go away with the page.
async function importCode(code) {
  if (!inBrowser) {
    return import("data:text/javascript;charset=utf-8," + encodeURIComponent(code));
  }
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    return await import(url);
  } catch (err) {
    throw new CalcError(messageOf(err), lineFromStack(err) ?? (await locateSyntaxError(url)));
  }
}

const messageOf = (err) => String(err && err.message ? err.message : err);

// Line (1-based) of the innermost stack frame that is inside calculation
// code, i.e. inside a module imported by importCode().
function lineFromStack(err) {
  const stack = err && typeof err.stack === "string" ? err.stack : "";
  for (const row of stack.split("\n")) {
    if (!row.includes("blob:") && !row.includes("data:text/javascript")) continue;
    const match = /:(\d+):\d+\)?\s*$/.exec(row);
    if (match) return parseInt(match[1], 10);
  }
  return null;
}

// import() rejects with a SyntaxError that carries no position in Chromium.
// Loading the same URL through a <script type="module"> makes the browser
// report the error to window.onerror *with* line number -- best effort,
// resolves null if nothing arrives.
function locateSyntaxError(url) {
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = url;
    const finish = (line) => {
      clearTimeout(timer);
      window.removeEventListener("error", onError, true);
      script.remove();
      resolve(line);
    };
    const onError = (ev) => {
      if (ev.filename === url && ev.lineno) {
        ev.preventDefault();
        finish(ev.lineno);
      }
    };
    const timer = setTimeout(() => finish(null), 500);
    window.addEventListener("error", onError, true);
    script.addEventListener("load", () => finish(null));
    document.head.appendChild(script);
  });
}

function normalizeParams(raw) {
  if (raw == null) return [];
  if (typeof raw !== "object") throw new CalcError("`params` must be an object like { name: { value, min, max } }");
  return Object.entries(raw).map(([key, spec]) => {
    if (typeof spec === "number" || typeof spec === "boolean") spec = { value: spec };
    if (spec && typeof spec === "object" && typeof spec.value === "boolean") {
      // A switch: shown as a checkbox, handed to the step function as 1 / 0.
      return { key, label: spec.label || key, value: spec.value ? 1 : 0, min: 0, max: 1, step: 1,
               unit: "", hint: spec.hint || "", toggle: true };
    }
    if (!spec || typeof spec !== "object" || !Number.isFinite(spec.value)) {
      throw new CalcError(`param "${key}" needs a numeric \`value\``);
    }
    const min = Number.isFinite(spec.min) ? spec.min : Math.min(0, spec.value);
    const max = Number.isFinite(spec.max) ? spec.max : Math.max(1, spec.value);
    const step = spec.step > 0 ? spec.step : (max - min) / 100 || 1;
    return {
      key,
      label: spec.label || key,
      value: spec.value,
      min, max, step,
      unit: spec.unit || "",
      hint: spec.hint || "",
      toggle: false,
    };
  });
}

// code -> { create, params: [{ key, label, value, min, max, step, unit, hint, toggle }], description }
export async function compileCalc(code) {
  let mod;
  try {
    mod = await importCode(code);
  } catch (err) {
    throw err instanceof CalcError ? err : new CalcError(messageOf(err), lineFromStack(err));
  }
  if (typeof mod.create !== "function") {
    throw new CalcError("a calculation must `export function create(ctx)` that returns (frame, params) => result");
  }
  return {
    create: mod.create,
    params: normalizeParams(mod.params),
    description: typeof mod.description === "string" ? mod.description : "",
  };
}

// Slider values for a compiled calc: the stored value where it still fits
// the declared range, else the declared default.
export function resolveValues(params, stored = {}) {
  const values = {};
  for (const p of params) {
    const v = stored[p.key];
    values[p.key] = Number.isFinite(v) && v >= p.min && v <= p.max ? v : p.value;
  }
  return values;
}

// One running instance of a calculation: owns its state (the closure made
// by create()) and turns whatever step() returns into { r, g, b, light, plots }.
// After a runtime error it stops calling the code and outputs black; `error`
// says why.
export class CalcRunner {
  constructor(def, ctx, values) {
    this.values = values;
    this.error = null;
    this.out = { r: 0, g: 0, b: 0, light: 0, plots: null };
    this.stepFn = null;
    try {
      const stepFn = def.create(ctx);
      if (typeof stepFn !== "function") throw new Error("create(ctx) must return a function: (frame, params) => result");
      this.stepFn = stepFn;
    } catch (err) {
      this.fail(err);
    }
  }

  fail(err) {
    this.error = new CalcError(messageOf(err), lineFromStack(err));
    this.stepFn = null;
    const out = this.out;
    out.r = out.g = out.b = out.light = 0;
    out.plots = null;
  }

  step(frame) {
    const out = this.out;
    if (this.stepFn === null) return out;
    try {
      const result = this.stepFn(frame, this.values);
      if (typeof result === "number") {
        out.r = out.g = out.b = clamp01(result);
        out.plots = null;
      } else if (result !== null && typeof result === "object") {
        if (result.rgb) {
          out.r = clamp01(result.rgb[0]);
          out.g = clamp01(result.rgb[1]);
          out.b = clamp01(result.rgb[2]);
        } else if (result.hue == null) {
          out.r = out.g = out.b = clamp01(result.light);
        } else {
          hsvToRgb(+result.hue || 0, result.sat == null ? 1 : clamp01(result.sat), clamp01(result.light), out);
        }
        out.plots = result.plots || null;
      } else {
        throw new Error("the step function must return a number or an object like { light, hue, plots }");
      }
      out.light = Math.max(out.r, out.g, out.b);
    } catch (err) {
      this.fail(err);
    }
    return out;
  }
}
