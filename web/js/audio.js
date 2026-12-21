// Audio in: where the sound comes from (INPUTS) and the Web Audio graph that
// turns it into analysis frames (AudioFeed).
//
//   input source --> "hop-analyzer" worklet --> onFrame(mag, rms, octaves) every hop
//
// Adding an input = one entry in INPUTS whose open() returns
// { node, stop(), onEnded? }.

import { WORKLET_SRC } from "./generated.js";

// The worklet comes from a string (generated.js) as a data: URL, so the page
// also works as a single file opened from disk (file://), where addModule()
// can load neither a sibling file nor a blob: URL (opaque origin).
const workletUrl = () => "data:text/javascript;charset=utf-8," + encodeURIComponent(WORKLET_SRC);

const RAW_AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

export const INPUTS = [
  {
    id: "screen",
    label: "Systemaudio (ganzer Bildschirm)",
    hint: "Standard: erfasst den gesamten Ton des PCs (Spotify, Browser, Spiele), auch mit Kopfhörern. Bildschirm anklicken, „Systemaudio teilen“ ist vorausgewählt, Teilen. Vom Bild wird nur bei „Farbe vom Bildschirm“ ein Messpunkt gelesen, nichts verlässt die Seite. Systemtöne (Benachrichtigungen) kommen mit.",
    open: (ac) => displayAudio(ac, "monitor"),
  },
  {
    id: "tab",
    label: "Browser-Tab (Tab-Audio)",
    hint: "Der Dialog öffnet direkt bei den Tabs, „Tab-Audio teilen“ ist vorausgewählt: Tab anklicken, Teilen. Digital, funktioniert auch mit Kopfhörern. Vom Bild wird nur bei „Farbe vom Bildschirm“ ein Messpunkt gelesen.",
    open: (ac) => displayAudio(ac, "browser"),
  },
  {
    id: "device",
    label: "Audio-Eingang (Line-in / Loopback)",
    hint: "Ein Eingangsgerät ohne Echo-/Rausch-/Pegelautomatik. Gedacht für Loopback-Quellen (Stereomix, später der S3 als USB-Audiogerät), nicht fürs Mikrofon. Freigabe einmalig, danach ohne Dialog.",
    async open(ac, { deviceId }) {
      const audio = deviceId ? { ...RAW_AUDIO, deviceId: { exact: deviceId } } : RAW_AUDIO;
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      return streamInput(ac, stream, stream.getAudioTracks()[0]);
    },
  },
  {
    id: "file",
    label: "Audio file (looped)",
    hint: "Plays a local audio file in a loop -- repeatable input for tuning a calculation.",
    async open(ac, { file }) {
      if (!file) throw new Error("choose an audio file first");
      const url = URL.createObjectURL(file);
      const el = new Audio(url);
      el.loop = true;
      const node = ac.createMediaElementSource(el);
      node.connect(ac.destination); // audible, unlike captured tab audio (which the tab already plays)
      try {
        await el.play();
      } catch (err) {
        URL.revokeObjectURL(url);
        throw new Error("could not play that file: " + err.message);
      }
      return { node, stop() { el.pause(); node.disconnect(); URL.revokeObjectURL(url); } };
    },
  },
  {
    id: "test",
    label: "Test signal (silent, 120 BPM)",
    hint: "A synthetic kick + hi-hat pattern fed straight into the analysis -- checks the whole chain without any audio source.",
    async open(ac) {
      const node = ac.createBufferSource();
      node.buffer = testPattern(ac);
      node.loop = true;
      node.start();
      return { node, stop() { node.stop(); } };
    },
  },
];

// getDisplayMedia with the dialog pre-set: which pane opens first
// (displaySurface), audio ticked (systemAudio / tab audio is on by default),
// this tab hidden (selfBrowserSurface). The picker itself can't be skipped:
// Chrome requires it for every capture.
async function displayAudio(ac, surface) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    throw new Error("dieser Browser kann keine Tab-/Bildschirm-Audioaufnahme (getDisplayMedia): Chrome oder Edge am Desktop verwenden");
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    // The picture is kept (2 fps, small) for "Farbe vom Bildschirm"; the laser's
    // contour mode raises it to 30 fps while it draws (laser-edges.js).
    video: { displaySurface: surface, frameRate: 2, width: { max: 960 }, height: { max: 540 } },
    audio: { ...RAW_AUDIO, suppressLocalAudioPlayback: false },
    systemAudio: "include",
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
    monitorTypeSurfaces: "include", // always offer "Gesamter Bildschirm", the hint only preselects
    preferCurrentTab: false,
  });
  const track = stream.getAudioTracks()[0];
  if (!track) {
    for (const t of stream.getTracks()) t.stop();
    throw new Error(surface === "browser"
      ? "kein Ton in der Freigabe: einen Tab wählen und „Tab-Audio teilen“ anlassen"
      : "kein Ton in der Freigabe: „Systemaudio teilen“ anlassen (geht nur bei „Gesamter Bildschirm“)");
  }
  const input = streamInput(ac, stream, track);
  input.video = stream.getVideoTracks()[0] || null;   // read by screencolor.js, stopped with the input
  return input;
}

function streamInput(ac, stream, track) {
  const input = {
    node: ac.createMediaStreamSource(new MediaStream([track])),
    onEnded: null, // set by AudioFeed
    stop() { for (const t of stream.getTracks()) t.stop(); },
  };
  // Fires when sharing is stopped from the browser's own UI / the device is unplugged.
  track.addEventListener("ended", () => { if (input.onEnded) input.onEnded(); });
  return input;
}

// One 2-second bar: kick on every beat (pitch-swept sine), noise hat on the off-beats.
function testPattern(ac) {
  const sr = ac.sampleRate;
  const buffer = ac.createBuffer(1, sr * 2, sr);
  const data = buffer.getChannelData(0);
  const beat = sr / 2;
  let seed = 1;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 1073741823.5) - 1;
  for (let b = 0; b < 4; b++) {
    for (let i = 0; i < beat; i++) {
      const t = i / sr;
      let s = 0.9 * Math.exp(-t * 18) * Math.sin(2 * Math.PI * (50 * t + (100 / 30) * (1 - Math.exp(-t * 30))));
      const tHat = t - 0.25;
      if (tHat >= 0) s += 0.25 * Math.exp(-tHat * 60) * noise();
      data[b * beat + i] = s;
    }
  }
  return buffer;
}

export class AudioFeed {
  // onFrame(mag: Float32Array, rms: number, octaves: Float32Array(9)) once per hop, on the main thread.
  // onStop(reason | null) when the feed ends for any reason.
  // onStereo(l, r, sampleRate), optional: raw stereo blocks for the laser (XY).
  constructor({ hopMs, fftSize, onFrame, onStop, onStereo = null }) {
    this.hopMs = hopMs;
    this.fftSize = fftSize;
    this.onFrame = onFrame;
    this.onStop = onStop;
    this.onStereo = onStereo;
    this.ac = null;
    this.input = null;
  }

  get running() { return this.ac !== null; }
  get sampleRate() { return this.ac ? this.ac.sampleRate : null; }

  // Must be called from a user gesture (it creates the AudioContext and may
  // open a permission / share dialog). Throws if the input can't be opened.
  async start(inputId, options = {}) {
    this.stop();
    const spec = INPUTS.find((i) => i.id === inputId);
    if (!spec) throw new Error("unknown input: " + inputId);

    const ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    this.ac = ac;
    try {
      await ac.audioWorklet.addModule(workletUrl());
      const analyzer = new AudioWorkletNode(ac, "hop-analyzer", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { hopMs: this.hopMs, fftSize: this.fftSize },
      });
      analyzer.port.onmessage = (ev) => {
        if (this.ac === ac) this.onFrame(ev.data.mag, ev.data.rms, ev.data.octaves);
      };
      // The analyzer only runs while it is pulled by the destination; its
      // output is silence, the gain just makes that explicit.
      const mute = ac.createGain();
      mute.gain.value = 0;
      analyzer.connect(mute).connect(ac.destination);

      // Stereo tap: always two channels in (a mono source is copied to both).
      let tap = null;
      if (this.onStereo) {
        tap = new AudioWorkletNode(ac, "xy-tap", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "speakers",
          processorOptions: { block: 256 },
        });
        tap.port.onmessage = (ev) => {
          if (this.ac === ac && this.onStereo) this.onStereo(ev.data.l, ev.data.r, ac.sampleRate);
        };
        tap.connect(mute);
      }

      const input = await spec.open(ac, options);
      if (this.ac !== ac) { input.stop(); return; } // stopped while the dialog was open
      input.onEnded = () => { if (this.ac === ac) this.stop("the audio source ended"); };
      input.node.connect(analyzer);
      if (tap) input.node.connect(tap);
      this.input = input;
      await ac.resume();
    } catch (err) {
      if (this.ac === ac) this.stop();
      throw err;
    }
  }

  stop(reason = null) {
    if (this.ac === null) return;
    const { ac, input } = this;
    this.ac = null;
    this.input = null;
    if (input) { try { input.stop(); } catch { /* already stopped */ } }
    ac.close().catch(() => {});
    this.onStop(reason);
  }
}

// Audio input devices for the "device" input. Labels are only filled in
// once the page has been granted microphone permission.
export async function listInputDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "audioinput");
}
