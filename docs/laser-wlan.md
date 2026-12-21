# Laser über WLAN (Dongle → ILDAWaveX16): dokumentiert und entfernt

Bis Commit `dc1cc8c` konnte die App den Laser auch über das WLAN ansteuern. Ab dem nächsten Commit läuft der Laser nur noch über **USB direkt am Board** (siehe README, Abschnitt Laser). Hier steht, wie der WLAN-Weg gebaut war, was dabei gemessen wurde und warum er raus ist. Zum Wiederherstellen: `git show dc1cc8c:<datei>`.

## Aufbau

```
Audio ─► laser.js (ILW-POINTS, XYRGB8, ≤ 200 Punkte) ─► gateway.js udpPacket() + sendStream()
      ─► Web Serial ─► Gateway-Firmware v13/v14, Befehl 0x0B UDP ─► WLAN „ART-NET“ (AP des Dongles)
      ─► ILDAWaveX16 als WLAN-Client (STA), ILW-UDP Port 45457
```

| Teil | Was es tat |
|---|---|
| Gateway-Befehl `0x0B` UDP | `ip[4] port(u16 LE) payload[n]` → ein UDP-Datagramm. Dafür `rxBuf` 700 → 2048 B, Zähler `udp`/`udperr` in der `gw`-Zeile (Firmware v13) |
| `udpSend()` mit Nachsenden | bei `errno 12` (ENOMEM, WLAN-Sendepuffer kurz voll) bis zu 3 Versuche mit 1 ms Pause, Zähler `retry` (Firmware v14). **Bleibt in der Firmware**, es hilft auch Art-Net |
| `gateway.js` `sendStream()` | Punktpakete in Reihenfolge, nur ein Rückstau über ~150 ms wurde vom ältesten Ende her verworfen („Pakete verworfen (USB-Stau)“) |
| `laser.js` | `cfg.ip` (DAC-IP), `cfg.port` 45457, `cfg.link` „wifi“/„usb“, `send(ip, port, payload)` |
| App | Feld „DAC-IP“, Auswahl „Verbindung“, Hinweis „Gateway-Firmware v13 nötig“, „Laser-UDP/s“ in der Gateway-Zeile |

## Was gemessen wurde

- **MTU:** ILW-Datagramme über 1500 B (255 Punkte = 1788 B) kamen nie an, das Board setzt keine IP-Fragmente zusammen. Daher höchstens 200 Punkte (1403 B) pro Datagramm.
- **Direkt per UDP über LAN** (ohne Dongle): 6 s bei 30 kpps, alle Punkte angekommen, 0 Unterläufe. Das Protokoll selbst ist in Ordnung.
- **Über den Dongle, guter Tag:** sauber, nachdem das Nachsenden bei `errno 12` drin war.
- **Über den Dongle, schlechter Tag** (gleiche Aufstellung): Das Board empfing den Dongle nur mit **−83 bis −85 dBm**. Bei 24 kpps kamen nur **~6.400 Punkte/s** an (30 statt 120 Datagramme/s), Pausen bis 366 ms, 15–30 fehlende Datagramme pro Sekunde (der Sprungschutz des Boards hat sie dunkel überbrückt), dazu mehrmals pro Sekunde „POINTS timeout“ mit Neustart der Ausgabe.
- **Funk stört die Analogausgänge:** Mit WLAN-Verkehr auf dem Board selbst zuckten die Spiegel nach links unten, obwohl die Samples sauber waren. Abhilfe auf dem Board: Sendeleistung auf 8 dBm. Das schwächt aber genau die Funkstrecke, die der Laser brauchte.
- **Ether Dream** stürzte mit eingeschaltetem WLAN-Client des Boards ab (interner RAM voll). Das ist in der Board-Firmware behoben (stanleyondrus/ILDAWaveX16V2#14), war aber ein weiterer Preis des WLAN-Wegs.

## Warum entfernt

USB direkt am Board ist in jeder Hinsicht besser: Flusskontrolle (nichts geht verloren, nichts kommt in falscher Reihenfolge an), keine Funkstrecke, das WLAN des Boards kann aus bleiben (keine Störungen auf X/Y). Gemessen: 10 s bei 24 kpps, 241.200 von 241.200 Punkten angekommen, 0 Unterläufe. Den WLAN-Weg zu pflegen lohnt sich daneben nicht. Der Dongle bleibt für das Licht (Art-Net).

Wer den Laser doch wieder per Netz ansteuern will: Das Board kann ILW-UDP weiterhin (Port 45457, per LAN-Kabel zuverlässig). Für WLAN braucht es eine gute Funkstrecke (besser als −65 dBm am Board).
