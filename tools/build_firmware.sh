#!/usr/bin/env bash
# Compiles the gateway firmware into firmware/build/ (used by tools/build.mjs for
# the browser flasher). Needs arduino-cli with the esp32 core installed:
#   arduino-cli core install esp32:esp32 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
# Flash layout (Arduino default partitions): bootloader 0x0, partitions 0x8000,
# boot_app0 0xe000, app 0x10000. NVS (0x9000, Wi-Fi settings) is never written.
set -euo pipefail
cd "$(dirname "$0")/.."
SKETCH=firmware/c3_artnet_gateway
OUT=firmware/build
FQBN=${FQBN:-esp32:esp32:esp32c3:CDCOnBoot=cdc}
rm -rf "$OUT.tmp" && mkdir -p "$OUT.tmp" "$OUT"
arduino-cli compile -b "$FQBN" --output-dir "$OUT.tmp" ${ARDUINO_EXTRA:-} "$SKETCH"
CORE=$(arduino-cli config get directories.data)/packages/esp32/hardware/esp32
CORE="$CORE/$(ls "$CORE" | sort -V | tail -1)"
name=$(basename "$(ls "$OUT.tmp"/*.ino.bin)" .ino.bin)
cp "$OUT.tmp/$name.ino.bootloader.bin" "$OUT/bootloader.bin"
cp "$OUT.tmp/$name.ino.partitions.bin" "$OUT/partitions.bin"
cp "$OUT.tmp/$name.ino.bin"            "$OUT/app.bin"
cp "$CORE/tools/partitions/boot_app0.bin" "$OUT/boot_app0.bin"
rm -rf "$OUT.tmp"
ls -l "$OUT"
