// ESP32-C3 Super Mini / LILYGO T-Dongle-S3: USB (Web Serial) -> Art-Net gateway for the c3_sender browser app
//
// One sketch for both boards. Built for the ESP32-S3 it also drives the T-Dongle's
// display, LED and button (board_tdongle.h); the protocol is identical, so the web
// app treats both the same. The S3 runs in "Hardware CDC" mode (USB-Serial-JTAG,
// like the C3): Web Serial and the browser flasher work without a BOOT button.
//
// The browser runs live-light's calculation and sends ready-made DMX data over
// native USB (USB-Serial-JTAG). The C3 wraps each packet in ArtDmx and sends it
// by unicast UDP to the Art-Net nodes (ESP8266 DMX/strobe node, WS2812 nodes).
//
//   browser --USB CDC, COBS frames--> C3 --Wi-Fi, ArtDmx unicast--> nodes
//   browser <--USB CDC, JSON lines--- C3 <--ArtPollReply / stats---- nodes
//
// Wi-Fi: by default the C3 opens its own access point (WIFI_SSID). Nodes built for
// the laptop hotspot "ART-NET" join it unchanged, so the laptop's Wi-Fi card stays
// free for the internet. Mode, SSID, password and channel can be changed from the
// browser (stored in NVS), no reflash needed.
//
// Serial protocol (browser -> C3), every packet COBS-encoded + 0x00 delimiter:
//   decoded = cmd(1) body(n) xor(1)            xor over cmd+body
//   0x01 DMX   ip[4] universe(u16 LE) data[..]  -> ArtDmx, sequence numbers per (ip, universe)
//              ip 0.0.0.0         = every node that answered ArtPoll (multi-unicast, default);
//                                   subnet broadcast while no node has answered yet
//              ip 255.255.255.255 = real Wi-Fi broadcast to the subnet
//   0x02 POLL                                    -> ArtPoll broadcast
//   0x03 WIFI  mode(0 AP / 1 STA) channel ssid\0 pass\0 -> NVS, restart
//   0x04 HELLO                                   -> {"t":"hello",...}
//   0x05 FREAD  name\0                           -> {"t":"fbegin","name","size"} {"t":"fdata","off","b64"}... {"t":"fend"}
//   0x06 FWBEGIN size(u32 LE) name\0              -> {"t":"fack","off":0}      (writes name.tmp)
//   0x07 FWDATA  off(u32 LE) data[..]             -> {"t":"fack","off":next}   (one chunk in flight)
//   0x08 FWEND                                    -> {"t":"fdone","name","size"} (tmp -> name)
//   0x09 FINFO  name\0                           -> {"t":"finfo","name","size"}  (size -1 = missing)
//   0x0A LED    r g b                            -> T-Dongle-S3: LED shows this colour (main light),
//                                                   status colours again 1.5 s after the last one. C3: ignored
//   errors: {"t":"ferr","msg"}. Files live in LittleFS on the "spiffs" partition
//   (Arduino default partition table, 1.375 MB). Used to keep the web app on the C3.
// C3 -> browser, one JSON object per line:
//   {"t":"hello"} {"t":"node","ip","name","uni"} {"t":"gone","ip"} {"t":"stats","ip","txt"} {"t":"gw",...} {"t":"log","msg"}
//
// Why multi-unicast for "one signal for all" instead of broadcast: Wi-Fi
// broadcast goes out at the lowest basic rate, without ACK/retry, and an AP
// holds it until the next DTIM beacon as soon as any client sleeps. Unicast
// is acknowledged and retried. With a handful of nodes it costs a few extra
// packets of airtime, nothing more. Broadcast stays available (255.255.255.255).
//
// Arduino IDE: board "ESP32C3 Dev Module" (or "Nologo ESP32C3 Super Mini"),
//   USB CDC On Boot: Enabled, CPU 160 MHz. Core 2.0.x and 3.x.
// T-Dongle-S3: board "ESP32S3 Dev Module", USB Mode: Hardware CDC and JTAG,
//   USB CDC On Boot: Enabled. Libraries: "Adafruit ST7735 and ST7789 Library", "Adafruit GFX Library".
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <Preferences.h>
#include <LittleFS.h>
#include <esp_wifi.h>
#include <esp_netif.h>
#include <errno.h>

#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifndef WIFI_SSID
#define WIFI_SSID "ART-NET"            // same as the nodes' secrets.h -> they join without reflash
#endif
#ifndef WIFI_PASS
#define WIFI_PASS "change-me-too"      // >= 8 characters for WPA2
#endif

// ================= config =================
#define FW_VERSION 14                   // bump on every release: the web app offers the update when it sees an older one
#if CONFIG_IDF_TARGET_ESP32S3
#define BOARD "t-dongle-s3"
#define HAS_BOARD_UI 1
#else
#define BOARD "c3-supermini"
const uint8_t  LED_PIN       = 8;      // Super Mini blue LED, active low
#endif
const uint8_t  DEFAULT_CH    = 6;
const uint16_t ARTNET_PORT   = 6454;
const uint16_t STATS_PORT    = 6455;   // the nodes send link stats here (to the last Art-Net sender)
const uint32_t POLL_EVERY_MS = 5000;   // ArtPoll interval (broadcast: keep it rare)
const uint8_t  MAX_TARGETS   = 16;     // distinct (IP, universe) pairs with their own Art-Net sequence
const uint8_t  MAX_NODES     = 16;     // nodes found by ArtPoll (targets of ip 0.0.0.0)
const uint32_t NODE_TIMEOUT_MS = 3 * POLL_EVERY_MS + 1000;  // no ArtPollReply for this long -> dropped
// Many Super Mini boards have a badly matched antenna and drop out at full power.
// 8.5 dBm is the usual fix; raise it if the nodes are far away.
// The T-Dongle's PCB antenna has no such problem [Vermutung]: 13 dBm.
#if CONFIG_IDF_TARGET_ESP32S3
const wifi_power_t TX_POWER  = WIFI_POWER_13dBm;
#else
const wifi_power_t TX_POWER  = WIFI_POWER_8_5dBm;
#endif

// ================= state =================
Preferences prefs;
WiFiUDP     udp, statsUdp;
bool        apMode = true;
uint8_t     wifiCh = DEFAULT_CH;
String      ssid, pass;

uint8_t  rxBuf[2048];                  // COBS-encoded bytes of the current frame
uint16_t rxLen = 0;
bool     rxOverflow = false;
uint8_t  pkt[18 + 512];
uint8_t  netBuf[600];

struct Target { uint32_t ip; uint16_t uni; uint8_t seq; };
Target   targets[MAX_TARGETS];
uint8_t  nTargets = 0;

struct Node { uint32_t ip; uint32_t seenMs; };
Node     nodes[MAX_NODES];
uint32_t stations[MAX_NODES];                    // AP mode: IPs leased to Wi-Fi clients (status line only)
uint8_t  nStations = 0;
int      lastErrno = 0;
uint8_t  nNodes = 0;
volatile uint32_t pollAtMs = 0;        // != 0: poll at this time (a station just got its IP)

struct Stats { uint32_t in, out, err, bad, noNode, loopUs, udpIn, udpErr, retry; };
Stats    st = {};
uint32_t lastStatsMs = 0, lastPollMs = 0, lastInMs = 0;

#ifdef HAS_BOARD_UI
#include "board_tdongle.h"
#endif

// ================= output to the browser =================
// Never block: with no host reading, USB writes are simply dropped.
void sendLine(const char* s) {
  size_t n = strlen(s);
  if (Serial.availableForWrite() < (int)n + 1) return;
  Serial.write((const uint8_t*)s, n);
  Serial.write('\n');
}

void logMsg(const char* m) {
  char b[160];
  snprintf(b, sizeof b, "{\"t\":\"log\",\"msg\":\"%s\"}", m);
  sendLine(b);
}

void sendHello() {
  char b[260];
  IPAddress ip = apMode ? WiFi.softAPIP() : WiFi.localIP();
  snprintf(b, sizeof b,
    "{\"t\":\"hello\",\"ver\":%d,\"fw\":\"%s-artnet-gw %d (%s)\",\"board\":\"%s\",\"mode\":\"%s\",\"ssid\":\"%s\",\"ch\":%u,\"ip\":\"%s\",\"wifi\":%s,\"defpass\":%s,\"rgbled\":%s}",
    FW_VERSION, CONFIG_IDF_TARGET, FW_VERSION, __DATE__, BOARD, apMode ? "ap" : "sta", ssid.c_str(), apMode ? wifiCh : WiFi.channel(), ip.toString().c_str(),
    (apMode || WiFi.status() == WL_CONNECTED) ? "true" : "false",
    pass == "change-me-too" || pass == "your-wifi-password" ? "true" : "false",   // placeholder: nodes can't join
#ifdef HAS_BOARD_UI
    "true");                                      // has an RGB LED that can mirror the light
#else
    "false");
#endif
  sendLine(b);
}

// ================= Art-Net =================
uint8_t nextSeq(uint32_t ip, uint16_t uni) {
  for (uint8_t i = 0; i < nTargets; i++)
    if (targets[i].ip == ip && targets[i].uni == uni) return targets[i].seq = targets[i].seq % 255 + 1;
  uint8_t i = nTargets < MAX_TARGETS ? nTargets++ : 0;   // full: reuse slot 0
  targets[i] = { ip, uni, 1 };
  return 1;
}

void refreshStations() {                         // AP mode: who is connected, from the DHCP leases
  nStations = 0;
  if (!apMode) return;
  wifi_sta_list_t wl; esp_netif_sta_list_t nl;
  if (esp_wifi_ap_get_sta_list(&wl) != ESP_OK || esp_netif_get_sta_list(&wl, &nl) != ESP_OK) return;
  for (int i = 0; i < nl.num && nStations < MAX_NODES; i++)
    if (nl.sta[i].ip.addr) stations[nStations++] = nl.sta[i].ip.addr;
}

IPAddress subnetBroadcast() {
  if (apMode) { IPAddress a = WiFi.softAPIP(); return IPAddress(a[0], a[1], a[2], 255); }
  return WiFi.broadcastIP();
}

// One datagram. errno 12 (ENOMEM) means the WLAN TX buffers are full for a
// moment (several nodes + the laser stream): wait 1 ms and try again instead
// of dropping the packet.
bool udpSend(IPAddress ip, uint16_t port, const uint8_t* data, size_t len) {
  for (int attempt = 0; attempt < 3; attempt++) {
    udp.beginPacket(ip, port);
    udp.write(data, len);
    if (udp.endPacket()) { if (attempt) st.retry++; return true; }
    lastErrno = errno;
    if (errno != ENOMEM) return false;
    delay(1);
  }
  return false;
}

void sendArtDmxTo(IPAddress ip, uint16_t universe, const uint8_t* data, uint16_t n) {
  if (n > 512) n = 512;
  uint16_t len = n + (n & 1);                    // Art-Net wants an even length, >= 2
  if (len < 2) len = 2;
  memcpy(pkt, "Art-Net", 8);
  pkt[8] = 0x00; pkt[9] = 0x50;                  // OpCode ArtDmx
  pkt[10] = 0; pkt[11] = 14;                     // protocol version
  pkt[12] = nextSeq((uint32_t)ip, universe);
  pkt[13] = 0;
  pkt[14] = universe & 0xFF; pkt[15] = (universe >> 8) & 0x7F;
  pkt[16] = len >> 8; pkt[17] = len & 0xFF;
  memcpy(pkt + 18, data, n);
  if (len > n) pkt[18 + n] = 0;
  if (udpSend(ip, ARTNET_PORT, pkt, 18 + len)) st.out++; else st.err++; // errno 12: TX queue full (after retries)
}

void sendArtDmx(const uint8_t* ip4, uint16_t universe, const uint8_t* data, uint16_t n) {
  if (!(ip4[0] | ip4[1] | ip4[2] | ip4[3])) {    // 0.0.0.0: every known node
    if (!nNodes) {                               // nobody answered ArtPoll (yet): broadcast, so the
      st.noNode++;                               // light still works; unicast once a node replies
      sendArtDmxTo(subnetBroadcast(), universe, data, n);
      return;
    }
    for (uint8_t i = 0; i < nNodes; i++) sendArtDmxTo(IPAddress(nodes[i].ip), universe, data, n);
  } else if ((ip4[0] & ip4[1] & ip4[2] & ip4[3]) == 255) {
    sendArtDmxTo(subnetBroadcast(), universe, data, n);
  } else {
    sendArtDmxTo(IPAddress(ip4[0], ip4[1], ip4[2], ip4[3]), universe, data, n);
  }
}

bool rememberNode(IPAddress ip) {               // true = new
  uint32_t now = millis();
  for (uint8_t i = 0; i < nNodes; i++)
    if (nodes[i].ip == (uint32_t)ip) { nodes[i].seenMs = now; return false; }
  if (nNodes >= MAX_NODES) return false;
  nodes[nNodes++] = { (uint32_t)ip, now };
  return true;
}

void expireNodes() {
  uint32_t now = millis();
  for (uint8_t i = 0; i < nNodes;) {
    if (now - nodes[i].seenMs > NODE_TIMEOUT_MS) {
      char b[60];
      snprintf(b, sizeof b, "{\"t\":\"gone\",\"ip\":\"%s\"}", IPAddress(nodes[i].ip).toString().c_str());
      sendLine(b);
      nodes[i] = nodes[--nNodes];
    } else i++;
  }
}

void sendArtPoll() {
  static const uint8_t poll[14] = { 'A','r','t','-','N','e','t',0, 0x00,0x20, 0,14, 0x02,0 };
  udp.beginPacket(subnetBroadcast(), ARTNET_PORT);
  udp.write(poll, sizeof poll);
  if (!udp.endPacket()) lastErrno = errno;
  lastPollMs = millis();
}

void handleNetwork() {
  int len;
  while ((len = udp.parsePacket()) > 0) {
    int n = udp.read(netBuf, sizeof netBuf);
    if (n < 44 || memcmp(netBuf, "Art-Net", 8) != 0) continue;
    uint16_t op = netBuf[8] | (netBuf[9] << 8);
    if (op != 0x2100) continue;                   // only ArtPollReply
    IPAddress ip(netBuf[10], netBuf[11], netBuf[12], netBuf[13]);
    if ((uint32_t)ip == 0) ip = udp.remoteIP();
    if (ip == (apMode ? WiFi.softAPIP() : WiFi.localIP())) continue;
    rememberNode(ip);
    char name[19] = {0};
    for (int i = 0; i < 18 && netBuf[26 + i]; i++) name[i] = (netBuf[26 + i] >= 32 && netBuf[26 + i] != '"' && netBuf[26 + i] != '\\') ? netBuf[26 + i] : '_';
    uint16_t uni = n > 190 ? ((netBuf[18] & 0x7F) << 8) | ((netBuf[19] & 0x0F) << 4) | (netBuf[190] & 0x0F) : 0;
    char b[120];
    snprintf(b, sizeof b, "{\"t\":\"node\",\"ip\":\"%s\",\"name\":\"%s\",\"uni\":%u}", ip.toString().c_str(), name, uni);
    sendLine(b);
  }
  while ((len = statsUdp.parsePacket()) > 0) {      // "rx=..,lost=..,..." from a node
    char txt[161];
    int n = statsUdp.read((uint8_t*)txt, sizeof txt - 1);
    if (n <= 0) continue;
    txt[n] = 0;
    for (int i = 0; i < n; i++) if (txt[i] == '"' || txt[i] == '\\' || txt[i] < 32) txt[i] = ' ';
    char b[220];
    snprintf(b, sizeof b, "{\"t\":\"stats\",\"ip\":\"%s\",\"txt\":\"%s\"}", statsUdp.remoteIP().toString().c_str(), txt);
    sendLine(b);
  }
}

// ================= serial input =================
// COBS decode in place; returns decoded length or -1.
int cobsDecode(uint8_t* buf, int len) {
  int r = 0, w = 0;
  while (r < len) {
    uint8_t code = buf[r++];
    if (code == 0 || r + code - 1 > len) return -1;
    for (uint8_t i = 1; i < code; i++) buf[w++] = buf[r++];
    if (code < 0xFF && r < len) buf[w++] = 0;
  }
  return w;
}

// ================= files (LittleFS) =================
bool   fsOk = false;
File   wFile;
String wName;
uint32_t wSize = 0, wOff = 0;

// Blocking write with timeout: file transfers must not lose data.
bool writeAll(const uint8_t* p, size_t n, uint32_t timeoutMs = 500) {
  uint32_t t0 = millis();
  while (n) {
    int room = Serial.availableForWrite();
    if (room <= 0) { if (millis() - t0 > timeoutMs) return false; delay(1); continue; }
    size_t k = n < (size_t)room ? n : (size_t)room;
    k = Serial.write(p, k);
    p += k; n -= k;
  }
  return true;
}

void fileErr(const char* m) {
  char b[120];
  snprintf(b, sizeof b, "{\"t\":\"ferr\",\"msg\":\"%s\"}\n", m);
  writeAll((const uint8_t*)b, strlen(b));
}

void fileAck(uint32_t off) {
  char b[48];
  int n = snprintf(b, sizeof b, "{\"t\":\"fack\",\"off\":%u}\n", (unsigned)off);
  writeAll((const uint8_t*)b, n);
}

bool validName(const char* s, int n) {          // "app.html" etc.: [A-Za-z0-9._-], 1..31
  int l = strnlen(s, n);
  if (l < 1 || l > 31 || l == n) return false;
  for (int i = 0; i < l; i++) { char c = s[i]; if (!(isalnum(c) || c == '.' || c == '_' || c == '-')) return false; }
  return s[0] != '.';
}

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
int b64(const uint8_t* in, int n, char* out) {
  int o = 0;
  for (int i = 0; i < n; i += 3) {
    uint32_t v = in[i] << 16 | (i + 1 < n ? in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
    out[o++] = B64[v >> 18 & 63]; out[o++] = B64[v >> 12 & 63];
    out[o++] = i + 1 < n ? B64[v >> 6 & 63] : '=';
    out[o++] = i + 2 < n ? B64[v & 63] : '=';
  }
  return o;
}

void fileRead(const uint8_t* b, int n) {
  if (!fsOk) { fileErr("kein Dateisystem"); return; }
  if (!validName((const char*)b, n)) { fileErr("ungueltiger Name"); return; }
  String path = String("/") + (const char*)b;
  File f = LittleFS.open(path, "r");
  if (!f) { fileErr("Datei fehlt"); return; }
  char line[1200];
  int k = snprintf(line, sizeof line, "{\"t\":\"fbegin\",\"name\":\"%s\",\"size\":%u}\n", (const char*)b, (unsigned)f.size());
  writeAll((const uint8_t*)line, k);
  uint8_t chunk[768];
  uint32_t off = 0;
  int got;
  while ((got = f.read(chunk, sizeof chunk)) > 0) {
    k = snprintf(line, sizeof line, "{\"t\":\"fdata\",\"off\":%u,\"b64\":\"", (unsigned)off);
    k += b64(chunk, got, line + k);
    line[k++] = '"'; line[k++] = '}'; line[k++] = '\n';
    if (!writeAll((const uint8_t*)line, k, 2000)) { f.close(); return; }   // host gone
    off += got;
  }
  f.close();
  k = snprintf(line, sizeof line, "{\"t\":\"fend\",\"name\":\"%s\",\"size\":%u}\n", (const char*)b, (unsigned)off);
  writeAll((const uint8_t*)line, k);
}

void fileInfo(const uint8_t* b, int n) {
  if (!validName((const char*)b, n)) { fileErr("ungueltiger Name"); return; }
  long size = -1;
  if (fsOk) { File f = LittleFS.open(String("/") + (const char*)b, "r"); if (f) { size = f.size(); f.close(); } }
  char line[100];
  int k = snprintf(line, sizeof line, "{\"t\":\"finfo\",\"name\":\"%s\",\"size\":%ld}\n", (const char*)b, size);
  writeAll((const uint8_t*)line, k);
}

void fileWriteBegin(const uint8_t* b, int n) {
  if (!fsOk) { fileErr("kein Dateisystem"); return; }
  if (n < 6 || !validName((const char*)b + 4, n - 4)) { fileErr("ungueltiger Name"); return; }
  wSize = b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24;
  if (wSize > LittleFS.totalBytes() - LittleFS.usedBytes() + 4096) { fileErr("zu gross"); return; }
  if (wFile) wFile.close();
  wName = String("/") + (const char*)(b + 4);
  wFile = LittleFS.open(wName + ".tmp", "w");
  if (!wFile) { fileErr("kann nicht schreiben"); return; }
  wOff = 0;
  fileAck(0);
}

void fileWriteData(const uint8_t* b, int n) {
  if (!wFile || n < 4) { fileErr("kein Upload offen"); return; }
  uint32_t off = b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24;
  if (off != wOff) { fileAck(wOff); return; }    // repeated/lost chunk: tell the sender where we are
  if (wFile.write(b + 4, n - 4) != (size_t)(n - 4)) { wFile.close(); fileErr("Schreibfehler (voll?)"); return; }
  wOff += n - 4;
  fileAck(wOff);
}

void fileWriteEnd() {
  if (!wFile) { fileErr("kein Upload offen"); return; }
  wFile.close();
  if (wOff != wSize) { LittleFS.remove(wName + ".tmp"); fileErr("Groesse stimmt nicht"); return; }
  LittleFS.remove(wName);
  LittleFS.rename(wName + ".tmp", wName);
  char line[100];
  int k = snprintf(line, sizeof line, "{\"t\":\"fdone\",\"name\":\"%s\",\"size\":%u}\n", wName.c_str() + 1, (unsigned)wOff);
  writeAll((const uint8_t*)line, k);
}

void applyWifi(const uint8_t* b, int n) {
  if (n < 4) return;
  const char* s = (const char*)b + 2;
  int sl = strnlen(s, n - 2);
  if (2 + sl + 1 >= n) return;
  const char* p = s + sl + 1;
  int pl = strnlen(p, n - 3 - sl);
  if (sl < 1 || sl > 32 || pl > 63 || (pl > 0 && pl < 8)) { logMsg("WLAN: SSID 1-32, Passwort leer oder 8-63 Zeichen"); return; }
  prefs.putBool("ap", b[0] == 0);
  prefs.putUChar("ch", (b[1] >= 1 && b[1] <= 13) ? b[1] : DEFAULT_CH);
  prefs.putString("ssid", String(s).substring(0, sl));
  prefs.putString("pass", String(p).substring(0, pl));
  logMsg("WLAN gespeichert, Neustart");
  Serial.flush();
  delay(200);
  ESP.restart();
}

// 0x0B UDP: ip[4] port(u16 LE) payload -> one datagram (laser: ILW-UDP to the DAC).
void sendUdpRaw(const uint8_t* b, int n) {
  if (n < 7) { st.bad++; return; }
  st.udpIn++; lastInMs = millis();
  if (!udpSend(IPAddress(b[0], b[1], b[2], b[3]), b[4] | (b[5] << 8), b + 6, n - 6)) st.udpErr++;
}

void handleFrame(uint8_t* buf, int len) {
  int n = cobsDecode(buf, len);
  if (n < 2) { st.bad++; return; }
  uint8_t x = 0;
  for (int i = 0; i < n - 1; i++) x ^= buf[i];
  if (x != buf[n - 1]) { st.bad++; return; }
  n--;                                            // drop checksum
  const uint8_t* body = buf + 1;
  int bl = n - 1;
  switch (buf[0]) {
    case 0x01:
      if (bl < 6) { st.bad++; return; }
      st.in++; lastInMs = millis();
      sendArtDmx(body, body[4] | (body[5] << 8), body + 6, bl - 6);
      break;
    case 0x02: sendArtPoll(); break;
    case 0x03: applyWifi(body, bl); break;
    case 0x04: sendHello(); sendArtPoll(); break;
    case 0x05: fileRead(body, bl); break;
    case 0x06: fileWriteBegin(body, bl); break;
    case 0x07: fileWriteData(body, bl); break;
    case 0x08: fileWriteEnd(); break;
    case 0x09: fileInfo(body, bl); break;
    case 0x0A:
#ifdef HAS_BOARD_UI
      if (bl >= 3) boardLedSync(body);
#endif
      break;
    case 0x0B: sendUdpRaw(body, bl); break;
    default: st.bad++;
  }
}

void handleSerial() {
  int avail;
  while ((avail = Serial.available()) > 0) {
    int c = Serial.read();
    if (c < 0) break;
    if (c == 0) {                                  // end of frame
      if (!rxOverflow && rxLen) handleFrame(rxBuf, rxLen);
      rxLen = 0; rxOverflow = false;
    } else if (rxLen < sizeof rxBuf) {
      rxBuf[rxLen++] = c;
    } else {
      rxOverflow = true;                           // resync at the next 0x00
    }
  }
}

// ================= main =================
#ifdef HAS_BOARD_UI
void publishStatus(int sta) {                     // once per second, before the counters reset
  BoardStatus s = {};
  s.apMode = apMode;
  s.wifiUp = apMode || WiFi.status() == WL_CONNECTED;
  s.defPass = pass == "change-me-too" || pass == "your-wifi-password";
  s.host = millis() - lastInMs < 2000;
  s.ch = apMode ? wifiCh : WiFi.channel();
  s.nodes = nNodes;
  s.sta = sta;
  s.inPerS = st.in; s.outPerS = st.out; s.errPerS = st.err;
  s.rssi = apMode ? 0 : WiFi.RSSI();
  strlcpy(s.ssid, ssid.c_str(), sizeof s.ssid);
  strlcpy(s.ip, (apMode ? WiFi.softAPIP() : WiFi.localIP()).toString().c_str(), sizeof s.ip);
  for (uint8_t i = 0; i < nNodes && s.nNodeIp < 8; i++) s.nodeIp[s.nNodeIp++] = nodes[i].ip;
  memcpy((void*)&bs, &s, sizeof s);
}
#endif

void startWifi() {
  WiFi.persistent(false);
  if (apMode) {
    WiFi.mode(WIFI_AP);
    WiFi.softAP(ssid.c_str(), pass.length() ? pass.c_str() : nullptr, wifiCh, 0, 8);
  } else {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(ssid.c_str(), pass.c_str());
  }
  WiFi.setSleep(false);                            // no modem sleep: no DTIM latency
  WiFi.setTxPower(TX_POWER);
}

void setup() {
#ifdef HAS_BOARD_UI
  boardSetup();
#else
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, HIGH);
#endif
  Serial.setRxBufferSize(4096);                    // before begin(): ~4 hops of headroom
  Serial.begin(921600);                            // baud is ignored on native USB
  Serial.setTxTimeoutMs(0);                        // never block when no browser is reading

  fsOk = LittleFS.begin(true, "/littlefs", 5, "spiffs");   // formats on first use
  prefs.begin("c3gw", false);
  apMode = prefs.getBool("ap", true);
  wifiCh = prefs.getUChar("ch", DEFAULT_CH);
  ssid   = prefs.getString("ssid", WIFI_SSID);
  pass   = prefs.getString("pass", WIFI_PASS);

  startWifi();
  udp.begin(ARTNET_PORT);
  statsUdp.begin(STATS_PORT);
  // A node that just joined is found within ~2 s instead of at the next poll.
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t) { pollAtMs = millis() + 1500; }, ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED);
  sendHello();
}

void loop() {
  uint32_t t0 = micros();
  handleSerial();
  handleNetwork();

  uint32_t now = millis();
  if (now - lastPollMs >= POLL_EVERY_MS || (pollAtMs && (int32_t)(now - pollAtMs) >= 0)) { pollAtMs = 0; sendArtPoll(); }
  expireNodes();
#ifdef HAS_BOARD_UI
  boardLoop(now, lastInMs);
#else
  digitalWrite(LED_PIN, now - lastInMs < 200 ? LOW : HIGH);   // LED on while frames arrive
#endif

  if (now - lastStatsMs >= 1000) {
    lastStatsMs = now;
    char b[480];
    refreshStations();
    int sta = apMode ? WiFi.softAPgetStationNum() : (WiFi.status() == WL_CONNECTED ? 1 : 0);
    char ips[16 * MAX_NODES + 1] = "";           // AP mode: the clients' IPs, so you see who is connected
    int k = 0;
    for (uint8_t i = 0; i < nStations; i++)
      k += snprintf(ips + k, sizeof ips - k, "%s%s", i ? "," : "", IPAddress(stations[i]).toString().c_str());
    snprintf(b, sizeof b, "{\"t\":\"gw\",\"in\":%u,\"out\":%u,\"err\":%u,\"bad\":%u,\"nonode\":%u,\"nodes\":%u,\"loop\":%u,\"sta\":%d,\"rssi\":%d,\"heap\":%u,\"udp\":%u,\"udperr\":%u,\"retry\":%u,\"ips\":\"%s\"}",
      (unsigned)st.in, (unsigned)st.out, (unsigned)st.err, (unsigned)st.bad, (unsigned)st.noNode, (unsigned)nNodes, (unsigned)st.loopUs,
      sta, apMode ? 0 : (int)WiFi.RSSI(), (unsigned)ESP.getFreeHeap(), (unsigned)st.udpIn, (unsigned)st.udpErr, (unsigned)st.retry, ips);
    sendLine(b);
#ifdef HAS_BOARD_UI
    publishStatus(sta);
#endif
    if (st.err && lastErrno) {                      // say why sending failed, once per second
      snprintf(b, sizeof b, "{\"t\":\"log\",\"msg\":\"Art-Net-Sendefehler, errno %d (%s)\"}", lastErrno, strerror(lastErrno));
      sendLine(b);
    }
    lastErrno = 0;
    st = Stats();
  }
  uint32_t dt = micros() - t0;
  if (dt > st.loopUs) st.loopUs = dt;
}
