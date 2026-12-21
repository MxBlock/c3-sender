# c3_sender: live-light im Browser, ESP32-C3 als Art-Net-Gateway

```
Audio (Tab/Mic/Datei) ─► live-light-Engine (Browser, 10-ms-Hops) ─► Web Serial (USB) ─► ESP32-C3 ─► WLAN/Art-Net unicast ─► Knoten
                                                                        ◄─ JSON-Zeilen ◄─  ◄─ ArtPollReply + Stats ◄─
```

Basis: `MxBlock/live-light` @ `9847886` (18.11.2026). `engine.js`, `calc.js`, `lib.js`, `chart.js`, `analyzer-worklet.js` und `calcs/*.js` sind unverändert übernommen. `audio.js` lädt das Worklet nur als `data:`-URL. Der Python-Server fällt weg.

## Dateien

| Pfad | Zweck |
|---|---|
| `dist/c3_sender.html` | **Die App als eine Datei.** Doppelklick in Chrome/Edge reicht (offline, ohne Firmware-Update) |
| `dist/c3_loader.html` | **Test: App aus dem C3.** Loader lädt `app.html` aus dem Flash des C3 per USB und startet sie (Firmware ab v3) |
| `dist/site/` | Gehostete Version (GitHub Pages): PWA, Service Worker, Firmware-Update im Browser |
| `web/` | Quellcode (Module). Alternativ per http(s)/localhost ausliefern |
| `web/js/gateway.js` | Web Serial, COBS-Framing, Schreiben ohne Warteschlange (neuester Frame gewinnt) |
| `web/js/devices.js` | Art-Net-Geräte: IP, Universe, Start-CH, Layout, Wiederholung, Farbreihenfolge |
| `web/js/serialrgb.js` | Altes System: ESP am CH340/CP210x, eine Zeile `R,G,B\n` pro Frame (wie live-light „ESP (USB serial)“) |
| `firmware/c3_artnet_gateway/` | Arduino-Sketch für ESP32-C3 Super Mini und LILYGO T-Dongle-S3 (`board_tdongle.h`) |
| `web/js/flash.js`, `web/vendor/esptool.js` | Firmware-Update per Web Serial (esptool-js 0.7.1, Apache-2.0) |
| `tools/build.mjs` | `node tools/build.mjs` erzeugt `generated.js` und `dist/` neu (nur Node, keine Pakete) |
| `tools/build_firmware.sh` | Firmware → `firmware/build/*.bin` (arduino-cli), Grundlage für den Browser-Flasher |
| `.github/workflows/pages.yml` | `git push` → Firmware + App bauen → GitHub Pages |
| `tests/browser.test.mjs` | E2E-Test mit simuliertem C3 (Mock-Serial, Testsignal), auch der Laser über USB am Board (HELLO, CONFIG, POINTS ≤ 200, Lebenszeichen, STOP, nichts über das Gateway) |
| `tests/site.test.mjs` | Gehostete Version: installierbar, offline, Update-Angebot, esptool-js lädt |

## Inbetriebnahme

1. **Firmware**: Arduino IDE, Board „ESP32C3 Dev Module“, *USB CDC On Boot: Enabled*. Optional `secrets.h` aus `secrets.example.h` anlegen (gleiche SSID/Passwort wie in der `secrets.h` der Knoten). Flashen.
2. **Knoten**: Im Station-Modus (Standard) verbinden sie sich mit dem C3-AP „ART-NET“. Die v3-Firmware aus live-light beantwortet ArtPoll. Die ältere v2 aus `code/artnet-dmx-esp8266` antwortet nicht darauf, dann die IP von Hand eintragen.
3. **Browser**: `dist/c3_sender.html` öffnen, auf **Verbinden** klicken und den C3 wählen (USB-VID 0x303A). Die Knoten erscheinen nach ArtPoll, das erste Gerät ohne IP übernimmt den ersten Knoten.
4. Audioquelle wählen und Start drücken. Mit dem **Testblitz** lässt sich die Kette ohne Audio prüfen.

WLAN-Modus (AP oder Station), SSID, Passwort und Kanal lassen sich im Browser über **WLAN…** ändern. Der C3 speichert sie im NVS und startet neu.

## Gehostete Version: installieren und aktualisieren

| Schritt | Ablauf |
|---|---|
| Installieren | Seite in Chrome/Edge öffnen und in der Adressleiste auf **Installieren** klicken. Danach Icon in der Taskleiste, die App startet offline aus dem Cache |
| App-Update | `git push`, die Action baut und veröffentlicht. Der Service Worker lädt zuerst aus dem Netz, also gilt beim nächsten Start die neue Version |
| Firmware-Update | `FW_VERSION` im Sketch erhöhen und pushen. Die App sieht im `hello` die ältere Version und zeigt **Firmware-Update vX → vY**. Ein Klick genügt, BOOT-Taste ist nicht nötig, WLAN-Einstellungen (NVS) bleiben erhalten |
| Erstes Flashen | Auch ein leerer C3 lässt sich mit **Firmware… flashen** bespielen |

Geflasht werden 4 Dateien an ihre Adressen (`0x0`, `0x8000`, `0xe000`, `0x10000`) und nicht ein Merged-Image. Das würde den NVS bei `0x9000` mitlöschen.

## App im C3 (Test)

1. Firmware v3 flashen (LittleFS liegt auf der `spiffs`-Partition der Arduino-Standardtabelle, 1,375 MB).
2. `c3_sender.html` öffnen, verbinden, **App auf C3 speichern…** klicken und `dist/c3_sender.html` wählen. In der gehosteten Version wird die Datei automatisch geholt.
3. Ab dann reicht `c3_loader.html`. Ist der Port schon freigegeben, lädt sie die App beim Öffnen bzw. Einstecken ohne Klick, ersetzt sich durch sie, und die App verbindet sich selbst.

Grenze: Die Loader-Datei selbst muss irgendwo liegen (Desktop, Lesezeichen). Der C3 kann sie nicht als Laufwerk anbieten, der S3 könnte das (MSC).

## Audioquellen (Windows)

| Quelle | Dialog | Wofür |
|---|---|---|
| Ganzer Bildschirm + Systemaudio (Standard) | öffnet bei „Gesamter Bildschirm“, Systemaudio vorausgewählt | alles, was der PC abspielt (auch Systemtöne) |
| Browser-Tab | öffnet bei „Chrome-Tab“, Tab-Audio vorausgewählt: Tab anklicken, Teilen | nur ein Tab, z. B. YouTube |
| Audio-Eingang (Loopback) | einmal freigeben, danach kein Dialog | Stereomix bzw. später der S3 als USB-Audiogerät (Weg B) |

Den Auswahldialog von `getDisplayMedia` verlangt Chrome bei jeder Aufnahme, keine Seite kann ihn überspringen [Sicher].

Nach dem Flashen zeigt das Abzeichen neben „Verbinden“ die laufende Firmware („Firmware v3 ✓ aktuell“). Bleibt es bei „keine Antwort“, C3 kurz abziehen und wieder einstecken. Der App-Stand steht klein neben dem Titel.

**WLAN-Passwort:** Die Firmware von GitHub enthält kein echtes Passwort (keine `secrets.h` im öffentlichen Repo), der C3 startet mit dem Platzhalter `change-me-too`. Einmal unter „WLAN…“ das Passwort der Knoten eintragen, es bleibt im NVS und übersteht spätere Updates. Solange der Platzhalter aktiv ist, warnt die Gateway-Zeile. Typisches Symptom sonst: 0 Knoten und „Sendefehler, errno 12“, weil der Knoten gar nicht im WLAN ist. Die Statuszeile listet die IPs der verbundenen WLAN-Clients.

## LILYGO T-Dongle-S3 als Gateway

Dieselbe Firmware (`firmware/c3_artnet_gateway`, ab v9), für den ESP32-S3 gebaut. Protokoll, App und WLAN-Einstellungen sind identisch, der Dongle ersetzt den C3 1:1.

| Teil | Pins | Funktion |
|---|---|---|
| USB-A-Stecker | USB-Serial-JTAG („Hardware CDC“) | Web Serial + Browser-Flasher wie beim C3, keine BOOT-Taste nötig |
| Display ST7735 0,96″ 160×80 | MOSI 3, SCLK 5, CS 4, DC 2, RST 1, BL 38 (low = an) | Seite 1: Modus/SSID, IP, **Knotenzahl groß**, Clients, Pakete/s, Warnung bei Platzhalter-Passwort. Seite 2: Knoten-IPs |
| APA102-LED | Daten 40, Takt 39 | grün = DMX läuft · blau = Knoten da, kein Browser · gelb = noch kein Knoten · rot = WLAN-Passwort ist Platzhalter |
| BOOT-Taste | GPIO0 | kurz drücken: Seite wechseln |

- Das Display zeichnet ein Task auf Kern 0 mit niedriger Priorität in einen RAM-Puffer (25 KB) und schiebt ihn als Block raus. Die Gateway-Schleife auf Kern 1 wartet nie auf SPI, das Licht bekommt also keine zusätzliche Latenz [Wahrscheinlich].
- Flashen: in der gehosteten App **Firmware… flashen**. esptool-js meldet den Chip, die App nimmt automatisch den S3-Build (`firmware/s3/`). Ein Gerät, das nicht C3 oder S3 ist, wird abgelehnt.
- Arduino IDE: „ESP32S3 Dev Module“, *USB Mode: Hardware CDC and JTAG*, *USB CDC On Boot: Enabled*. Bibliotheken „Adafruit ST7735 and ST7789 Library“ + „Adafruit GFX Library“.
- Steht das Bild auf dem Kopf: `LCD_ROTATION` in `board_tdongle.h` von 3 auf 1.
- Sendeleistung 13 dBm statt 8,5 dBm (PCB-Antenne, kein Super-Mini-Problem) [Vermutung].
- Noch nicht drin: USB-Audio (UAC, Weg B), WebUSB-Landing-Page, MSC-Laufwerk, SD-Karte. Dafür muss der S3 auf TinyUSB umschalten. Dann meldet er sich im Download-Modus als anderes USB-Gerät, der Browser-Flasher braucht also eine zweite Port-Freigabe.

## Farbe vom Bildschirm

Schalter unter der Audioquelle (nur bei Bildschirm- oder Tab-Aufnahme). Die Aufnahme behält dafür ein kleines Bild (2 fps). Im Vorschaubild einen Messpunkt anklicken, z. B. den Hintergrund von Spotifys „Now playing“-Ansicht, der pro Song die Farbe wechselt. Farbton und Sättigung kommen dann vom Bildschirm, die Helligkeit weiter aus der Berechnung; ein Farbwechsel wird über 0,8 s überblendet. Das Bild bleibt in der Seite. Testblitz bleibt weiß.

## Ziel pro Gerät

| Ziel | Was der C3 macht | Wann |
|---|---|---|
| **Alle Knoten** (Standard) | dasselbe ArtDmx per Unicast an jeden gefundenen Knoten | ein Signal für alle |
| Feste IP | nur an diesen Knoten | dedizierte Steuerung, später eigenes Signal pro Gerät |
| Broadcast | ein Paket an x.x.x.255 | Notlösung: kein ACK/Retry, niedrigste Basisrate, Zustellung erst beim DTIM, sobald ein Client schläft [Sicher] |

Warum nicht einfach Broadcast: Unicast an 2–5 Knoten kostet ein paar Pakete mehr Airtime, ist aber bestätigt und wird wiederholt. Genau deshalb ist live-light damals von Broadcast auf Unicast umgestiegen.
Jeder Knoten übernimmt nur sein eigenes Universe. Geräte mit unterschiedlicher Kanalbelegung trennt man deshalb über das Universe (Strobe U0, WS2812 U1), nicht über die IP. Neue Knoten findet der C3 automatisch: Er schickt ~1,5 s nach dem WLAN-Beitritt ein ArtPoll, sonst alle 5 s.

Die App verbindet sich automatisch, sobald der C3 eingesteckt wird. Voraussetzung: Die Seite ist offen und der Port wurde einmal freigegeben. Zu „App öffnet sich beim Einstecken“ siehe `docs/Machbarkeit_AutoOpen.pdf`.

## ESP am USB-Seriell-Adapter (altes System)

Panel „ESP (USB seriell)“: schreibt pro Frame `R,G,B\n` (ASCII, je 0–255), Baud Standard 115200, Farbreihenfolge Standard BGR. Gleiches Protokoll wie live-lights Ausgang „ESP (USB serial)“, die alte Firmware bleibt unverändert.

| live-light (Python) | c3-sender (Browser) |
|---|---|
| Port „auto“ = erster CH340/CP210x | erster Klick: Auswahl zeigt nur CH340/CP210x, danach automatisch (auch beim Einstecken) |
| Port „COM8“ eintippen | nicht möglich: Browser sehen keine COM-Namen [Sicher] |
| 2 s warten nach dem Öffnen (ESP8266-Reset über DTR) | ebenso |
| verwerfen, wenn die Leitung nicht nachkommt | ebenso, nur die neueste Zeile wartet |

Läuft unabhängig vom C3; beide Ausgänge können gleichzeitig aktiv sein.

## Serielles Protokoll

| Richtung | Format |
|---|---|
| Browser → C3 | COBS-Frame + `0x00`; dekodiert `cmd · body · xor` |
| `0x01` DMX | `ip[4] universe(u16 LE) data[n]` → C3 sendet ArtDmx (Sequenznummer pro IP+Universe). `0.0.0.0` = alle per ArtPoll gefundenen Knoten (Multi-Unicast), `255.255.255.255` = WLAN-Broadcast. Solange kein Knoten auf ArtPoll antwortet, geht `0.0.0.0` per Broadcast |
| `0x02` POLL | ArtPoll-Broadcast (zusätzlich automatisch alle 5 s) |
| `0x03` WIFI | `mode(0=AP,1=STA) kanal ssid\0 pass\0` → NVS, Neustart |
| `0x04` HELLO | C3 antwortet mit `{"t":"hello",…}` |
| `0x05` FREAD `name\0` | Datei aus LittleFS als `fbegin` / `fdata` (Base64, 768 B) / `fend` |
| `0x06`–`0x08` FWBEGIN/FWDATA/FWEND | Datei schreiben, je Chunk (512 B) ein `fack` mit dem Offset, erst `name.tmp`, dann umbenennen |
| `0x09` FINFO `name\0` | `{"t":"finfo","size"}`, −1 = fehlt |
| C3 → Browser | eine JSON-Zeile pro Nachricht: `hello`, `node`, `gone` (Knoten 16 s ohne ArtPollReply), `stats` (weitergeleitete Knoten-Stats von UDP 6455), `gw` (1/s), `log` |

Meldet das WLAN beim Senden `errno 12` (Sendepuffer kurz voll, viele Knoten mit hoher Bildrate), versucht die Firmware es bis zu dreimal mit 1 ms Pause (ab v14). Die Gateway-Zeile zeigt das als „nachgesendet“.

Der Browser rendert die DMX-Daten selbst. Der C3 macht nur den Art-Net-Rahmen. Neue Geräte oder Layouts brauchen deshalb kein Reflash.

## Laser: Audio als XY auf dem ILDAWaveX16

```
Audio (Stereo) ─► xy-tap-Worklet ─► laser.js: links = X, rechts = Y, auf Punktrate umgerechnet
               ─► ILW-POINTS (XYRGB8) ─► boardusb.js ─► Web Serial ─► USB-C des ILDAWaveX16
```

Das ILDAWave hängt mit seinem eigenen USB-C am PC, auf dem die App läuft. „Board verbinden“ in der Laser-Leiste öffnet es per Web Serial: beim ersten Mal Port wählen, danach verbindet die Seite es selbst, auch nach einem Neustart des Boards. Die App erkennt es an der Antwort auf ein HELLO (`0x49 0x7F` → `{"t":"ilw",…}`). Der Dongle und das Board haben dieselben USB-IDs, deshalb sucht die App beim Laden zuerst das Board, und das Gateway nimmt dessen Port nicht.

Über USB gehen dieselben ILW-Pakete, die das Board auch per UDP (Port 45457) annimmt, als Frames `COBS(Datagramm + XOR) 0x00`. USB hat Flusskontrolle: nichts geht verloren, nichts kommt in falscher Reihenfolge an. Das WLAN des Boards wird dafür nicht gebraucht und kann aus bleiben, damit fallen auch die Störungen durch den Funk auf X/Y weg. Jede Sekunde geht ein CONFIG ohne „Puffer leeren“ als Lebenszeichen raus: Nach einem Neustart oder einer Pause über 0,5 s schaltet das Board die Ausgabe selbst wieder ein.

**Board-Firmware:** ILW über USB und das Lebenszeichen gibt es nur in der gepatchten ESP32-Firmware (0.2.0-edfix8, Patch in stanleyondrus/ILDAWaveX16V2#14), noch nicht im offiziellen Release.

Gemessen am echten Board: 10 s bei 24 kpps, 241.200 Punkte gesendet und angekommen, 0 Unterläufe, 0 verworfen; nach 0,8 s Pause ist die Ausgabe 0,3 s später von selbst wieder da.

Früher ging der Laser auch über den Dongle per WLAN. Das ist entfernt, die Gründe und Messungen stehen in [docs/laser-wlan.md](docs/laser-wlan.md).

| Teil | Was |
|---|---|
| `web/js/laser.js` | Umrechnung (lineare Interpolation, beliebige Abtastrate → Punkte/s), Anzeigemodi, ILW-Pakete, Dunkeltastung bei Stille, dunkler Vorlauf (Standard 40 ms) als Polster gegen Ruckler im Browser, Lebenszeichen |
| `web/js/laser-shapes.js` | FFT, Formen (Spektrum, Puls-Hexagon, Lissajous) |
| `web/js/laser-edges.js` | Modus „Konturen vom Bildschirm“: Bild → Umrisse (`traceContours`) → Laserbild (`buildPath`); `EdgeTracer` liest die Bildschirmaufnahme |
| `web/js/boardusb.js` | `BoardLink`: Web Serial zum ILDAWave, HELLO-Prüfung, Frames; ein Rückstau über ~150 ms wird vom ältesten Ende her verworfen |
| `web/js/analyzer-worklet.js` | zweiter Prozessor `xy-tap`: rohe Stereo-Blöcke (256 Samples), Mono wird auf beide Kanäle kopiert |
| `tests/laser.test.mjs` | `node tests/laser.test.mjs`: Umrechnung, Pakete, Modi, Farben, ohne Pakete |
| `tests/boardusb.test.mjs` | `node tests/boardusb.test.mjs`: Framing, HELLO, Laser mit Lebenszeichen, Rückstau (simuliertes Board) |
| `tests/edges.test.mjs` | `node tests/edges.test.mjs`: Umrisse von Testbildern (Kreis, Figuren, Rand, Rauschen), Laserpfad (Punktzahl, Schrittweiten), Tempo |

Panel **Laser** in der App: Board verbinden, Modus, Punkte/s, Größe, Verstärkung, Intensität, Versatz, Tauschen/Spiegeln, Farbe und Farbquelle, Mindesthelligkeit, LED-Verzögerung, Helligkeit, Dunkel-Schwelle und -Zeit, Vorlauf, Farbkalibrierung. Startet und stoppt mit dem Audio. Beim Stopp geht ILW `STOP` raus.

**Warum ILW und nicht Ether Dream:** Ether Dream läuft über TCP mit einer Antwort pro Datenpaket. Das ILDAWave braucht dafür rund 30 ms pro Paket, und Clients wie Modulaser halten nur 1.799 Punkte vor. Also flackert und stockt es. ILW wird vom Sender getaktet.

**Anzeigemodi** (Auswahl „Modus“): Oszilloskop XY (links = X, rechts = Y), Spektrum als Linie oder Kreis (32 Bänder von 40 Hz bis 16 kHz, logarithmisch relativ zum lautesten Band, schnell), Puls-Hexagon (Größe = Licht-Output, also synchron zu den LEDs) und Lissajous (Größe und Tempo folgen dem Licht-Output, ein Lichtblitz wechselt die Figur, sonst alle 8 s). Ohne laufende Licht-Berechnung folgen beide dem Bass-Schlag. „Intensität“ steuert, wie heftig die Musik die Formen bewegt. Jede Form ist eine geschlossene Bahn mit etwa 40 Bildern pro Sekunde. Zwischen zwei Bildern gibt es nur ein kurzes Gleiten am Übergang, keine Glättung. **Farbquelle:** feste Farbe, Regenbogen oder „wie die LEDs“: Der Laser bekommt dann genau die Farbe und Helligkeit, die gerade an die Art-Net-Knoten geht.

**Konturen vom Bildschirm** (Modus „Konturen vom Bildschirm“, z. B. für Bad Apple): Statt der Musik zeichnet der Laser die Umrisse dessen, was die Bildschirm- oder Tab-Aufnahme zeigt. Eingang „Bildschirm“ oder „Tab“ wählen, das Video dort abspielen. Ablauf pro Videobild (bis 30/s, wenige ms):

1. Nur der Teil, der sich bewegt: Eine kleine Kopie der Aufnahme (64 Pixel breit) wird mit dem Bild davor verglichen. Nachgezeichnet wird nur der Bereich, in dem sich in den letzten ~6 s etwas bewegt hat (das Video), herangezoomt auf das ganze Laserbild. Was still steht (Player, Seite, Bedienelemente, schwarze Balken), wird nie gezeichnet, auch nicht der Rand des Videos. Hat sich noch nichts bewegt, bleibt der Laser dunkel.
2. Dieser Ausschnitt auf 192 Pixel Breite, Graustufen, leicht weichgezeichnet.
3. Schwelle nach Otsu: teilt das Bild in seinen hellen und dunklen Teil (Bad Apple teilt sich exakt). Sie folgt dem Bild davor sanft (ruhige Umrisse), springt nur bei einem Schnitt. Ein Bild fast ohne Kontrast gibt keine Linien.
4. Marching Squares: die Grenzen zwischen hell und dunkel als zusammenhängende Linien. Bewusst kein Kantenfilter wie Sobel/Canny: der liefert viele kurze Stücke, und jedes Stück kostet einen Dunkelsprung der Spiegel.
5. Vereinfacht (Douglas-Peucker, 0,6 Pixel), Linien unter 10 Pixeln fallen weg, höchstens 80.

Daraus wird ein Laserbild, das der Laser **unverändert immer wieder** zeichnet, bis das nächste Videobild kommt; gewechselt wird nur am Ende eines Durchlaufs, dunkel. Die Linien in kurzer Reihenfolge (immer die nächste, begonnen dort, wo das Bild davor begann: gleichbleibende Reihenfolge), dazwischen dunkel (höchstens 0,1 der Bildbreite pro Punkt, mindestens 4 Punkte) plus 2 Punkte Beruhigen und ein Haltepunkt an jedem Ende; eine einzelne geschlossene Linie läuft ohne Dunkellücke. Helle Punkte liegen fest 0,02 auseinander, damit jede Linie gleich hell ist, egal was sonst im Bild ist; ein einfaches Bild ist dadurch ein kurzer Durchlauf und wird öfter wiederholt (weniger Flackern, z. B. ~140/s für zwei Kreise bei 30 kpps). Ein volles Bild darf höchstens Punkte/s ÷ 40 Punkte haben (mindestens 40 Wiederholungen/s); passt es nicht, wachsen die Abstände bis 0,05, dann fallen die kleinsten Linien weg. Mehr Punkte/s bedeuten also mehr Details. Die Vorschau im Laser-Panel zeigt, was gezeichnet wird; die Statuszeile Linien, Bilder/s und Rechenzeit. Größe, Versatz, Spiegeln, Farbquelle und Farbkalibrierung gelten wie bei den anderen Modi. Anders als dort bleibt der Laser auch bei Stille an, solange es Konturen gibt. Die Aufnahme läuft nur in diesem Modus mit 30 statt 2 Bildern/s.

**Über Dongle und WLAN gemessen** (T-Dongle-S3 als AP, Board per WLAN, 8 s Kreis bei 30 kpps): 200 Punkte pro Paket → 0 Unterläufe. 128 Punkte → 1.216 bis 36.288 Unterläufe, 64 Punkte → Paketverlust. 255 Punkte (1.800 Byte) kommen nicht an: über der MTU, das Board setzt IP-Fragmente nicht zusammen. Deshalb Standard und Obergrenze 200.

**Grenzen:** Die Punktrate muss unter dem Scanner-Limit des DAC liegen (Web-Oberfläche, Standard 30 kpps). Darüber spielt der DAC langsamer als gesendet und verwirft Punkte. Die Uhren von Soundkarte und DAC laufen nicht exakt gleich. Auf Dauer wandert der Puffer ein wenig, eine Nachregelung fehlt noch. Das Gateway muss den DAC per WLAN erreichen. Der Weg über WLAN ist noch nicht gemessen.

## Latenz / Rate (Abschätzung, nicht gemessen)

| Stufe | live-light (Python) | c3_sender |
|---|---|---|
| Audio → Hop | ~10–20 ms Capture + 10 ms Hop [Wahrscheinlich] | gleich |
| Browser → Funk | WebSocket → Python → UDP, ~1 ms | Web Serial → USB FS → C3, ~1–2 ms [Wahrscheinlich] |
| Funkstrecke | Laptop-Hotspot: Karte wechselt zwischen Hotspot und eigenem WLAN, Lücken von 100–300 ms | eigenes Radio im C3, Laptop-WLAN unbeteiligt [Wahrscheinlich ~1–3 ms] |
| Knoten → DMX | ~3 ms (64 Slots) | gleich |
| Datenrate USB | – | 100 Hz × 2 Geräte × ~40 B ≈ 8 KB/s, USB FS schafft ≫ 100 KB/s [Sicher] |

Fazit: Die serielle Brücke kostet etwa 1–2 ms. Sie entkoppelt aber das Licht vom Laptop-WLAN, und das war die eigentliche Ursache für das Stottern. Der Engpass bleibt die Funkstrecke. Achte im Live-Status auf `Sendefehler` (TX-Queue des C3 voll) und `längste Lücke` (Knoten).

## Offene Punkte / Risiken

- **Nicht auf Hardware getestet.** Getestet sind: die Firmware kompiliert (Core 2.0.9, `-Wall` ohne Warnungen), COBS ist zwischen JS und C gegengeprüft (auch die Grenzfälle mit 254/255 Bytes), und der E2E-Test im Headless-Chrome läuft mit Mock-Serial (≈85 DMX-Pakete/s, CH19 = 255, Checksummen ok). Mit Core 3.x ist die Firmware [Wahrscheinlich] kompatibel, aber nicht kompiliert.
- Beim Öffnen des Ports setzt die App DTR=1, RTS=0. So sollte der C3 nicht resetten [Wahrscheinlich]. Falls er es doch tut: Der AP startet in ~1 s neu, und die Knoten verbinden sich nach ein paar Sekunden wieder.
- Super-Mini-Antenne: `TX_POWER` steht auf 8,5 dBm (üblicher Fix gegen Verbindungsabbrüche). Bei großer Distanz erhöhen.
- Nur der **synchrone Modus** (alle Geräte gleiche Farbe), wie in live-light. Der „eigenes Signal pro Gerät“-Modus der Fallstudie fehlt noch: Dafür müsste die Berechnung z. B. `devices: { name: {rgb} }` zurückgeben.
- Der Strobe-Kanal bleibt 0 (wie in live-light). Nur der Testblitz setzt ihn.
- Web Serial gibt es nur in Chromium am Desktop. Direktes Art-Net aus dem Browser geht nicht, weil Webseiten kein UDP haben (Direct Sockets nur für Isolated Web Apps) [Wahrscheinlich].
