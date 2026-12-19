#!/usr/bin/env bash
# Compiles the gateway firmware for both boards (used by tools/build.mjs for the
# browser flasher):
#   firmware/build/      ESP32-C3 Super Mini (top level, older apps read only this)
#   firmware/build/s3/   LILYGO T-Dongle-S3 (USB-Serial-JTAG mode, display + LED)
# Needs arduino-cli with the esp32 core and the display libraries:
#   arduino-cli core install esp32:esp32 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
#   arduino-cli lib install "Adafruit ST7735 and ST7789 Library" "Adafruit GFX Library"
# Flash layout (Arduino default partitions, same on both chips): bootloader 0x0,
# partitions 0x8000, boot_app0 0xe000, app 0x10000. NVS (0x9000, Wi-Fi settings)
# is never written.
set -euo pipefail
cd "$(dirname "$0")/.."
SKETCH=firmware/c3_artnet_gateway
OUT=firmware/build
FQBN_C3=${FQBN_C3:-esp32:esp32:esp32c3:CDCOnBoot=cdc}
FQBN_S3=${FQBN_S3:-esp32:esp32:esp32s3:USBMode=hwcdc,CDCOnBoot=cdc}
CORE=$(arduino-cli config get directories.data)/packages/esp32/hardware/esp32
CORE="$CORE/$(ls "$CORE" | sort -V | tail -1)"

build() {   # fqbn outdir
  rm -rf "$2.tmp" && mkdir -p "$2.tmp" "$2"
  arduino-cli compile -b "$1" --output-dir "$2.tmp" ${ARDUINO_EXTRA:-} "$SKETCH"
  local name; name=$(basename "$(ls "$2.tmp"/*.ino.bin)" .ino.bin)
  cp "$2.tmp/$name.ino.bootloader.bin" "$2/bootloader.bin"
  cp "$2.tmp/$name.ino.partitions.bin" "$2/partitions.bin"
  cp "$2.tmp/$name.ino.bin"            "$2/app.bin"
  cp "$CORE/tools/partitions/boot_app0.bin" "$2/boot_app0.bin"
  rm -rf "$2.tmp"
}
build "$FQBN_C3" "$OUT"
build "$FQBN_S3" "$OUT/s3"
ls -l "$OUT" "$OUT/s3"
