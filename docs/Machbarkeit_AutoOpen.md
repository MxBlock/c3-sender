---
title: "Machbarkeit: App vom Gateway starten und aktualisieren"
subtitle: "c3_sender · Idee des Dozenten: Gerät einstecken und loslegen"
author: "Max Bischof · EIT, 5. Semester · Fallstudie"
date: "Stand: 17.12.2026"
lang: de-DE
documentclass: article
fontsize: 11pt
geometry: "a4paper, margin=2.2cm"
mainfont: "TeX Gyre Heros"
monofont: "DejaVu Sans Mono"
colorlinks: true
header-includes:
  - \usepackage{etoolbox}
  - \AtBeginEnvironment{longtable}{\small}
  - \setlength{\parskip}{5pt}
  - \setlength{\parindent}{0pt}
  - \usepackage{tcolorbox}
  - \newtcolorbox{merke}{colback=blue!5,colframe=blue!50!black,title=Empfehlung,fonttitle=\bfseries\small,fontupper=\small}
---

# Anforderungen

| Nr. | Anforderung | Priorität |
|---|---|---|
| A1 | ESP an den PC stecken, die App geht von selbst auf | Wunsch |
| A2 | Nichts installieren, kein Python | Muss (bereits erfüllt) |
| A3 | Neue App- oder Verarbeitungsversion einfach einspielen | Soll |
| A4 | App und Firmware passen zusammen (Protokollversion) | Soll |
| A5 | Die Latenz und das entkoppelte Laptop-WLAN bleiben erhalten | Muss |

# Harte Randbedingungen

| Fakt | Folge | Sicherheit |
|---|---|---|
| Der native USB des ESP32-C3 ist ein **fest verdrahteter USB-Serial/JTAG-Controller** und kein USB-OTG [1] | Der C3 kann kein USB-Laufwerk (MSC), kein HID und kein WebUSB sein. Er erscheint immer nur als COM-Port | [Sicher] |
| Windows startet seit Windows 7 von USB-Wechseldatenträgern nichts automatisch (AutoRun ist aus) | Auch ein USB-Stick-Gerät öffnet höchstens ein Explorer-Fenster | [Sicher] |
| Eine Webseite kann nicht auf „Gerät eingesteckt“ reagieren, solange sie nicht offen ist | Von selbst aufgehen geht nur mit einem installierten Programm (Dienst, Tray-App), und das verletzt A2 | [Sicher] |
| Web Serial braucht einen *Secure Context*: `https://`, `localhost` oder `file://` | Eine Seite, die der ESP per `http://192.168.4.1` ausliefert, bekommt **kein** Web Serial | [Sicher] |
| Chrome hatte eine WebUSB-„Landing Page“-Benachrichtigung beim Einstecken [2] | Geht nur mit USB-OTG-Chips (S2/S3). Unter Windows ist das unzuverlässig, und ob es dort heute noch aktiv ist, ist unklar | [Vermutung] |

**A1 ist mit dem C3 also im Wortsinn nicht erfüllbar.** Erreichbar ist „ein Klick“: Icon anklicken, die App verbindet sich selbst.

# Optionen

| | Variante | A1 | A3 Update | A5 | Aufwand |
|--|--------------------|-------|--------|--------|-----|
| **A** | Website im ESP-Flash, Auslieferung über WLAN (`http://192.168.4.1`, WebSocket statt Serial) | nein, Laptop muss dem AP beitreten | Upload per Web-Formular | **verletzt**: Laptop-WLAN wieder belegt, kein Web Serial, TCP-Jitter | 6–8 h |
| **B** | ESP32-S3 statt C3 als USB-Laufwerk (MSC) mit der HTML darauf | halb: Laufwerk erscheint, Datei doppelklicken | Datei auf das Laufwerk kopieren | ok | 8–12 h + Hardwaretausch |
| **C** | Gehostete App (GitHub Pages, https) als installierbare PWA, Auto-Connect beim Einstecken, Firmware-Flash aus dem Browser (esptool-js) | ein Klick (Taskleisten-Icon) | Website: `git push`, Firmware: Button in der App | ok | 3–5 h |
| **D** | „App lebt auf dem Gerät“: kleiner, stabiler Loader (PWA oder Datei) lädt die eigentliche App per Web Serial aus dem LittleFS des C3 und startet sie | ein Klick | neue App per Loader auf den C3 schreiben, oder mit der Firmware flashen | ok | 6–9 h |
| **E** | Ist-Zustand: eine HTML-Datei auf dem Desktop plus Auto-Connect | ein Klick (Datei) | neue Datei kopieren | ok | erledigt |

Aufwände sind [Vermutung].

# Bewertung

**A scheidet aus.** Das Gateway gibt es, damit der Laptop nicht mehr im Licht-WLAN hängt. Variante A macht genau das wieder rückgängig und verliert außerdem Web Serial. Als Konfigurationsseite (WLAN-Daten, Status) taugt sie, als Lichtpfad nicht.

**B bringt wenig.** Auch das Laufwerk öffnet sich nicht von selbst (AutoRun ist aus), und es braucht einen anderen Chip. Der einzige Vorteil ist, dass die App ohne Internet und ohne Download auf dem Gerät liegt. Das kann D auch mit dem C3.

**C ist der beste Kompromiss.** Die Bedienung ist so nah an A1, wie es ohne Installation geht. Ein Update der Website ist ein `git push`. Firmware-Updates laufen über dieselbe Seite mit esptool-js, also wie bei ESPHome oder WLED. Damit ist auch A4 erfüllt: Die App vergleicht die Firmware-Version aus `hello` und bietet das Update an. Die Nachteile: Es braucht einmal Internet zum Installieren (danach offline über einen Service Worker), und das Repo bzw. die Seite ist öffentlich, sofern du nicht einen privaten Host nimmst.

**D trifft die Idee des Dozenten am genauesten.** Website und Verarbeitung liegen *im Gerät*, und jedes Gateway bringt seine passende App-Version mit (A4 automatisch). Technisch geht das: 125 KB über USB Full Speed dauern weit unter 1 s [Wahrscheinlich], und LittleFS hat auf dem 4-MB-Flash des Super Mini genug Platz. Der Preis ist ein zweites kleines Protokoll (Datei lesen/schreiben über Serial) und ein Loader, der selbst nie veralten darf.

# Empfehlung

\begin{merke}
C umsetzen (gehostete PWA + Auto-Connect + Firmware-Update im Browser). Wenn der Dozent ausdrücklich „App auf dem Gerät“ sehen will, D als Erweiterung obendrauf: Der PWA-Loader aus C holt dann die App aus dem C3, und die gehostete Version dient als Fallback. Echtes „von selbst aufgehen“ beim Einstecken geht nur mit installierter Software und widerspricht damit dem Grundprinzip. Das sollte so offen in die Fallstudie.
\end{merke}

Bereits umgesetzt (ohne Entscheidung nötig): Die App verbindet sich automatisch, sobald der C3 eingesteckt wird oder nach einem Neustart neu am USB erscheint. Das gilt, solange die Seite offen ist und der Port einmal freigegeben wurde.

# Quellen

1. Espressif, ESP-IDF Programming Guide (ESP32-C3), „USB Serial/JTAG Controller Console“: <https://docs.espressif.com/projects/esp-idf/en/v5.1.5/esp32c3/api-guides/usb-serial-jtag-console.html>
2. Chromium-Quelltext `web_usb_detector.cc` (Landing-Page-Benachrichtigung): <https://chromium.googlesource.com/chromium/src/+/HEAD/chrome/browser/usb/web_usb_detector.cc>
3. Chrome Developers, „Access USB Devices on the Web“: <https://developer.chrome.com/en/articles/usb/>
