// LILYGO T-Dongle-S3: status display (ST7735 0.96" 80x160), APA102 LED, BOOT button.
// Included by the gateway sketch only when it is built for the ESP32-S3.
//
// Pins (LILYGO schematic): LCD MOSI 3, SCLK 5, CS 4, DC 2, RST 1, backlight 38 (active low)
//                          APA102 data 40, clock 39 · button GPIO0 (BOOT, active low)
// The panel is the usual 0.96" IPS: column offset 26, row offset 1, BGR, inverted.
// That is exactly Adafruit's INITR_MINI160x80_PLUGIN.
//
// Timing: the display is drawn into a RAM canvas and pushed in one burst by a
// task on core 0 at low priority. The gateway loop (core 1) never waits for SPI,
// so the display costs the light no latency.
#pragma once
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>

#define LCD_MOSI 3
#define LCD_SCLK 5
#define LCD_CS   4
#define LCD_DC   2
#define LCD_RST  1
#define LCD_BL   38
#define LED_DI   40
#define LED_CI   39
#define BTN_PIN  0
#ifndef LCD_ROTATION
#define LCD_ROTATION 3                 // landscape, USB plug on the left; 1 = turned by 180°
#endif

// What the display shows. Written by the gateway loop, read by the display task;
// a torn read only shows one mixed frame for 250 ms.
struct BoardStatus {
  bool     apMode, wifiUp, defPass, host;          // host: browser sent DMX in the last 2 s
  uint8_t  ch, nodes, sta;
  uint16_t inPerS, outPerS, errPerS;
  int8_t   rssi;
  char     ssid[33], ip[16];
  uint32_t nodeIp[8];
  uint8_t  nNodeIp;
};
volatile BoardStatus bs;
static volatile uint8_t page = 0;                  // 0 = overview, 1 = node list

static SPIClass lcdSpi(FSPI);
static Adafruit_ST7735 lcd(&lcdSpi, LCD_CS, LCD_DC, LCD_RST);
static GFXcanvas16* canvas = nullptr;

// ---- APA102 (one LED, bit-banged: 64 bits, only when the colour changes) ----
static uint32_t ledNow = 0xFFFFFFFF;
static void apaByte(uint8_t b) {
  for (int i = 7; i >= 0; i--) { digitalWrite(LED_DI, (b >> i) & 1); digitalWrite(LED_CI, 1); digitalWrite(LED_CI, 0); }
}
void boardLed(uint8_t r, uint8_t g, uint8_t b, uint8_t bright = 2) {   // bright: APA102 global 0..31
  uint32_t c = (uint32_t)bright << 24 | (uint32_t)r << 16 | g << 8 | b;
  if (c == ledNow) return;
  ledNow = c;
  for (int i = 0; i < 4; i++) apaByte(0x00);       // start frame
  apaByte(0xE0 | (bright & 31));                   // status: 2/31, it sits right in front of you
  apaByte(b); apaByte(g); apaByte(r);
  for (int i = 0; i < 4; i++) apaByte(0xFF);       // end frame
}

// ---- display ----
static const uint16_t C_BG = 0x0000, C_TXT = 0xFFFF, C_DIM = 0x8410, C_OK = 0x07E0, C_WARN = 0xFFE0, C_BAD = 0xF81F;

static void drawPage() {
  BoardStatus s;
  memcpy(&s, (const void*)&bs, sizeof s);
  GFXcanvas16& c = *canvas;
  c.fillScreen(C_BG);
  c.setTextWrap(false);
  c.setTextSize(1);
  // header: mode + SSID
  c.fillRect(0, 0, 160, 11, s.apMode ? 0x0210 : 0x4208);
  c.setTextColor(C_TXT);
  c.setCursor(2, 2);
  c.printf("%s %.20s", s.apMode ? "AP" : "STA", s.ssid);
  c.setCursor(136, 2);
  c.printf("v%d", FW_VERSION);

  if (page == 0) {
    c.setTextColor(C_DIM); c.setCursor(2, 15); c.print("IP");
    c.setTextColor(C_TXT); c.setCursor(20, 15);
    if (s.apMode) c.printf("%s  Kanal %u", s.ip, s.ch);
    else if (s.wifiUp) c.printf("%s  %d dBm", s.ip, s.rssi);
    else c.print("verbinde...");

    c.setTextSize(2);                                // big: the number you look for
    c.setTextColor(s.nodes ? C_OK : C_WARN);
    c.setCursor(2, 28);
    c.printf("%u", s.nodes);
    c.setTextSize(1);
    c.setTextColor(C_TXT);
    c.setCursor(c.getCursorX() + 4, 35);
    c.printf("Knoten  %u im WLAN", s.sta);

    c.setCursor(2, 50);
    c.setTextColor(s.host ? C_OK : C_DIM);
    c.print(s.host ? "Browser aktiv" : "wartet auf Browser");
    c.setTextColor(C_TXT);
    c.setCursor(2, 61);
    c.printf("in %u/s  out %u/s", s.inPerS, s.outPerS);
    if (s.errPerS) { c.setTextColor(C_BAD); c.printf("  err %u", s.errPerS); }
    if (s.defPass) {                                 // the classic: nodes can't join
      c.fillRect(0, 71, 160, 9, C_BAD);
      c.setTextColor(C_TXT); c.setCursor(2, 72);
      c.print("WLAN-Passwort setzen!");
    }
  } else {
    c.setTextColor(C_DIM); c.setCursor(2, 15);
    c.print("Knoten (ArtPollReply)");
    c.setTextColor(C_TXT);
    if (!s.nNodeIp) { c.setCursor(2, 30); c.print("keiner"); }
    for (uint8_t i = 0; i < s.nNodeIp && i < 6; i++) {
      c.setCursor(2 + (i % 2) * 80, 27 + (i / 2) * 12);
      c.print(IPAddress(s.nodeIp[i]).toString());
    }
    if (s.nodes > 6) { c.setCursor(2, 68); c.printf("+%u weitere", s.nodes - 6); }
  }
  lcd.drawRGBBitmap(0, 0, c.getBuffer(), 160, 80);
}

static void displayTask(void*) {
  for (;;) {
    drawPage();
    vTaskDelay(pdMS_TO_TICKS(250));
  }
}

void boardSetup() {
  pinMode(LED_DI, OUTPUT); pinMode(LED_CI, OUTPUT);
  digitalWrite(LED_CI, 0);
  boardLed(0, 0, 40);
  pinMode(BTN_PIN, INPUT_PULLUP);
  pinMode(LCD_BL, OUTPUT);
  digitalWrite(LCD_BL, HIGH);                        // off until the panel is initialised
  lcdSpi.begin(LCD_SCLK, -1, LCD_MOSI, LCD_CS);
  lcd.initR(INITR_MINI160x80_PLUGIN);
  lcd.setSPISpeed(27000000);
  lcd.setRotation(LCD_ROTATION);
  canvas = new GFXcanvas16(160, 80);                 // 25 KB, no PSRAM on this board
  if (!canvas || !canvas->getBuffer()) return;       // no display, the gateway still runs
  lcd.fillScreen(C_BG);
  digitalWrite(LCD_BL, LOW);
  xTaskCreatePinnedToCore(displayTask, "lcd", 4096, nullptr, 1, nullptr, 0);
}

// LED sync (serial cmd 0x0A, sent by the app with every light frame while
// "Dongle-LED = Hauptlicht" is on): the LED shows the main light's colour. Without
// such a command for LED_SYNC_MS it falls back to the status colours, so switching
// it off in the app needs no extra command and survives a closed tab.
const uint32_t LED_SYNC_MS = 1500;
static uint8_t  syncRgb[3];
static uint32_t syncAtMs = 0;
static bool     syncOn = false;
// v10/v11 bug: "syncAtMs = millis() | 1" made syncAtMs one ms in the future on every
// even millis(); now - syncAtMs then wrapped to ~4e9, the timeout fired and the LED
// flipped to the status green, back and forth with every packet.
void boardLedSync(const uint8_t* rgb) { memcpy(syncRgb, rgb, 3); syncAtMs = millis(); syncOn = true; }

// Called from loop(): button and LED. now = millis(), lastInMs = last DMX frame.
void boardLoop(uint32_t now, uint32_t lastInMs) {
  static bool was = false;
  static uint32_t downMs = 0;
  bool down = digitalRead(BTN_PIN) == LOW;
  if (down && !was) downMs = now;
  if (!down && was && now - downMs > 30) page ^= 1; // short press: next page
  was = down;

  // Global brightness always 31 here: below 31 the APA102 adds a second, slow
  // PWM (~580 Hz) on top of the colour PWM, which flickers and shifts the hue at
  // low levels. Brightness and gamma come from the app (same as the main light).
  if (syncOn && (int32_t)(now - syncAtMs) < (int32_t)LED_SYNC_MS) { boardLed(syncRgb[0], syncRgb[1], syncRgb[2], 31); return; }
  syncOn = false;
  if (bs.defPass)                     boardLed(40, 0, 0);    // red: placeholder password
  else if (now - lastInMs < 200)      boardLed(0, 40, 0);    // green: DMX flowing
  else if (bs.nodes)                  boardLed(0, 0, 40);    // blue: nodes there, no browser
  else                                boardLed(30, 20, 0);   // amber: no node yet
}
