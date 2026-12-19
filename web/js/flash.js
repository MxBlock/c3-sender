// Firmware update from the browser (esptool-js over Web Serial).
//
// Only in the hosted version (https / localhost): the firmware files come from
// firmware/manifest.json next to the page. Writes bootloader, partition table,
// boot_app0 and app at their own addresses -- never one merged image, which
// would erase the NVS in between (Wi-Fi settings).
//
// The C3's and the S3's USB-Serial-JTAG is put into download mode by esptool-js
// itself (UsbJtagSerialReset), no BOOT button needed. The manifest carries one
// build per chip ("builds"); the chip esptool-js detects picks the files. The
// top-level "files" stay the C3 build, so older app versions keep working.

const ESPRESSIF_VID = 0x303a;

export const flashAvailable = () => location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";

export async function latestFirmware() {
  if (!flashAvailable()) return null;
  try {
    const resp = await fetch(new URL("firmware/manifest.json", document.baseURI), { cache: "no-cache" });
    return resp.ok ? await resp.json() : null;
  } catch {
    return null; // offline and not cached
  }
}

// Version a gateway reports: "ver" (v2+) or the number in "c3-artnet-gw N".
export function reportedVersion(hello) {
  if (Number.isFinite(hello.ver)) return hello.ver;
  const m = /c3-artnet-gw (\d+)/.exec(hello.fw || "");
  return m ? +m[1] : 0;
}

// gateway: the app's Gateway (is closed and held while flashing).
// log(text), progress(0..1)
// Files for a chip name as esptool-js reports it ("ESP32-S3 (QFN56) …").
export function filesForChip(manifest, chip) {
  for (const [name, build] of Object.entries(manifest.builds || {}))
    if (chip.toUpperCase().startsWith(name.toUpperCase())) return build.files;
  return /^ESP32-C3/i.test(chip) ? manifest.files : null;
}

async function fetchFiles(files, log, version) {
  const base = new URL("firmware/", document.baseURI);
  log(`Lade Firmware v${version} (${files.length} Dateien)…`);
  return Promise.all(files.map(async (f) => {
    const resp = await fetch(new URL(f.file, base), { cache: "no-cache" });
    if (!resp.ok) throw new Error(`${f.file}: HTTP ${resp.status}`);
    return { address: f.address, data: new Uint8Array(await resp.arrayBuffer()) };
  }));
}

export async function flashFirmware({ gateway, manifest, log, progress }) {
  const { ESPLoader, Transport } = await import(new URL("vendor/esptool.js", document.baseURI).href);

  let port = gateway.port;
  gateway.hold = true; // no auto-connect while the chip re-enumerates in download mode
  try {
    if (port) await gateway.close("Firmware-Update");
    else port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });

    const terminal = {
      clean() {},
      writeLine: (s) => log(s),
      write: (s) => { if (s.trim()) log(s.trim()); },
    };
    const transport = new Transport(port, false);
    const loader = new ESPLoader({ transport, baudrate: 115200, terminal });
    const chip = await loader.main();
    log("Chip: " + chip);
    const files = filesForChip(manifest, chip);
    if (!files) throw new Error(`keine Firmware für ${chip} (vorhanden: ESP32-C3${Object.keys(manifest.builds || {}).filter((k) => k !== "ESP32-C3").map((k) => ", " + k).join("")})`);
    const fileArray = await fetchFiles(files, log, manifest.version);
    const total = fileArray.reduce((n, f) => n + f.data.length, 0);
    const done = new Array(fileArray.length).fill(0);
    await loader.writeFlash({
      fileArray,
      flashMode: "keep", flashFreq: "keep", flashSize: "keep",
      eraseAll: false, compress: true,
      // written/total are per file and counted in compressed bytes: scale to the file's size
      reportProgress: (i, written, of) => {
        done[i] = of ? (written / of) * fileArray[i].data.length : 0;
        progress(done.reduce((a, b) => a + b, 0) / total);
      },
    });
    log("Geschrieben, starte neu…");
    // esptool-js' "hard_reset" only releases RTS; on USB-Serial-JTAG the chip
    // then stays in the flasher until it is unplugged. Pulse RTS with DTR low
    // like esptool.py does: RTS high = reset, low again = boot the firmware.
    await loader.after("custom_reset", false, "D0|R1|W200|R0|W200");
    await transport.disconnect();
  } finally {
    gateway.hold = false;
  }
  // The chip re-enumerates after the reset: reconnect (the "connect" event does
  // it too; this covers browsers/OSes where the port object stays the same).
  setTimeout(() => { if (!gateway.connected) gateway.connect({ port }).catch(() => {}); }, 2500);
}
