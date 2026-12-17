---
title: "Machbarkeit II: ESP32-S3 als USB-Gerät, Ein-Klick-Start, Audioquelle"
subtitle: "Zielplattformen Windows (Muss), Android (Wunsch), iOS/Linux (Kann)"
author: "Max Bischof · EIT, 5. Semester · Fallstudie"
date: "Stand: 17.12.2026"
lang: de-DE
documentclass: article
fontsize: 11pt
geometry: "a4paper, margin=2.1cm"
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
  - \newtcolorbox{achtung}{colback=orange!8,colframe=orange!70!black,title=Widerspruch in den Anforderungen,fonttitle=\bfseries\small,fontupper=\small}
---

# Neue Anforderungen

| Nr. | Anforderung | Priorität |
|---|---|---|
| R1 | Anstecken, die Software startet von selbst | Wunsch |
| R2 | Mit einem Klick öffnen | Muss |
| R3 | Immer die neueste Version, ohne Installation | Muss |
| R4 | Windows + Chrome/Edge | Muss |
| R5 | Android (Tablet/Handy) | Wunsch |
| R6 | iOS, Linux | Kann |
| R7 | Audio digital abgreifen, ohne Virtual Cable, WASAPI-Routing oder analoge Wege | Muss |
| R8 | Das Gerät gibt selbst kein Audio aus | Wunsch (notfalls verzichtbar) |

# Plattform-Fakten (geprüft)

| Fakt | Windows Chrome | Android Chrome | Sicherheit |
|------------------|--------|-----------|---------|
| Tab-/Systemaudio per `getDisplayMedia` | ja | **nein**, auf Android nicht unterstützt [1] | [Sicher] |
| Mikrofon / USB-Audio-Eingang per `getUserMedia` | ja | ja | [Sicher] |
| Web Serial | ja | ja, **seit Chrome 148 (April 2026)** [2] | [Sicher] |
| WebUSB | ja | ja | [Sicher] |
| WebUSB-„Landing Page“: Chrome zeigt beim Einstecken eine Benachrichtigung mit Link | ja | **nein**, laut Chrome-Doku noch nicht auf Android [3] | [Wahrscheinlich] (Windows) |
| Audioaufnahme und Web Serial nur im *Secure Context* (`https`, `localhost`, `file`) | gilt | gilt | [Sicher] |
| USB-Audio-Ausgabe: das OS schickt den Ton exklusiv an das USB-Gerät, eine Doppelausgabe gibt es nicht ab Werk | ja | ja | [Wahrscheinlich] |
| Safari/iOS: kein Web Serial, kein WebUSB | – | – | [Sicher] |

# Frage 1: Ein-Klick-Start und Updates

**Localhost geht nicht ohne Installation.** `localhost` bedeutet ein Serverprozess *auf dem PC*. Ein USB-Gerät kann keinen starten. Die naheliegende Umgehung wäre, dass der S3 sich als USB-Netzwerkkarte meldet und die Seite selbst ausliefert. Dann ist die Adresse aber `http://192.168.7.1` und kein Secure Context, also gibt es weder Audioaufnahme noch Web Serial. **Damit scheidet „Website vom Gerät“ grundsätzlich aus**, egal ob C3 oder S3 [Sicher].

Das Update-Problem von localhost löst sich damit auch. Die Lösung ist eine **gehostete https-Seite**: Sie ist bei jedem Aufruf aktuell, und ein Service Worker hält sie offline verfügbar. Installieren muss man sie nicht, ein Lesezeichen reicht. Die PWA-Installation ist nur ein Extra für das Taskleisten-Icon.

Was der S3 zusätzlich kann, der C3 nicht:

| Weg zum Ein-Klick | C3 | S3 | Windows | Android |
|------------------|----|----|--------|--------|
| WebUSB-Landing-Page: Einstecken, Chrome-Benachrichtigung, Klick, App (gehostet, aktuell) | nein | ja | ja, wenn Chrome läuft | nein |
| USB-Laufwerk (MSC) mit `Lichtsteuerung starten.url` und einer Offline-HTML | nein | ja | AutoPlay-Hinweis, dann Doppelklick | teils (Datei-App) |
| Lesezeichen / PWA-Icon | ja | ja | ja | ja |

Das kommt R1 am nächsten: **Landing Page plus MSC-Laufwerk als Rückfallebene.** Dass die Software von allein startet, geht weiterhin nur mit installierter Software [Sicher]. Ein Haken bei der `.url`-Datei: Sie öffnet den *Standardbrowser*. Ist das Firefox, gibt es kein Web Serial. Die Seite muss das erkennen und auf Chrome/Edge verweisen.

# Frage 2: Audioquelle

| | Quelle | Windows | Android | iOS | R8 | Bemerkung |
|--|------------------|------|------|-----|----|------------------|
| A | Tab-/Systemaudio (`getDisplayMedia`), heute | ja | **nein** | nein | ja | kein Zusatzgerät im Audiopfad |
| B | Mikrofon des PCs/Handys | ja | ja | – | ja | akustisch: Raum, Pegel, Rauschen. Taugt als Rückfall |
| C | **S3 als USB-Soundkarte mit Durchreiche**: Das OS gibt an den S3 aus, der S3 gibt den Ton über I²S-DAC/Klinke an die Lautsprecher weiter und meldet denselben Datenstrom zusätzlich als **USB-Mikrofon** zurück | ja | ja | ja (class compliant) | **nein** | bitgenau, OS-unabhängig, kein Treiber (UAC2). Die live-light-Berechnungen bleiben unverändert, weil der Browser das „Mikrofon“ des S3 liest |
| D | S3 als USB-Soundkarte *ohne* eigene Ausgabe | ja | ja | ja | ja | **Nutzer hört nichts**, das OS spiegelt nicht auf zwei Ausgänge. Unbrauchbar |
| E | Windows-Tricks („Stereomix“, „Diesem Gerät zuhören“) | treiberabhängig | – | – | ja | nicht verlässlich |

\begin{achtung}
R5 (Android) und R8 (kein eigenes Audio) zusammen sind mit digitalem Abgriff nicht erfüllbar. Android kann keine Tab-Aufnahme, und das OS gibt nicht gleichzeitig an Lautsprecher und Gerät aus. Für Android bleibt nur: Mikrofon (B, analog) oder Durchreiche (C, eigenes Audio). Eine der beiden Anforderungen muss nachgeben.
\end{achtung}

**Mein Gegenargument zu R8:** Die Durchreiche (C) ist nicht die schlechteste, sondern technisch die **sauberste** Lösung. Ton und Licht kommen aus *einer* Box. Damit kann der S3 den Ton gezielt um die Lichtlatenz verzögern (Lip-Sync-Prinzip), und die Latenz vom Lautsprecher zum Licht wird nahe 0 statt ~50 ms. Kein anderer Weg kann das. Sie läuft auf allen fünf Plattformen gleich und braucht kein Screen Capture. Die Kosten: ein DAC-Modul (PCM5102A, ~3–5 €) [Wahrscheinlich], Verantwortung für die Audioqualität, eine weitere Box im Signalweg, Lautstärke über das OS.

# Technische Machbarkeit S3

| Punkt | Bewertung | Sicherheit |
|------------|------------------|--------|
| USB-OTG Full Speed, TinyUSB-Composite aus UAC2 (Out + In), CDC/WebUSB, optional MSC | machbar. 48 kHz/16 bit Stereo in beide Richtungen ≈ 384 KB/s, das passt in Full Speed (~1 MB/s nutzbar) | [Wahrscheinlich] |
| Arduino-Core | UAC ist im Arduino-ESP32-Core nicht fertig enthalten, besser ESP-IDF + TinyUSB bzw. esp-iot-solution `usb_device_uac` | [Wahrscheinlich] |
| WLAN/Art-Net parallel | wie beim C3, der S3 hat zwei Kerne: USB/Audio auf einem, WLAN auf dem anderen | [Wahrscheinlich] |
| Firmware-Update aus dem Browser | Der S3 teilt sich den USB-PHY zwischen JTAG und OTG. Bei aktivem TinyUSB braucht es einen Sprung in den Bootloader (Reset-Befehl per CDC), das ist mehr Aufwand als beim C3 | [Wahrscheinlich] |
| Hardware | S3-Board mit USB-C (z. B. S3 Super Mini/Zero, ~4–7 €) + optional PCM5102A | [Wahrscheinlich] |
| Aufwand Firmware (Composite + Durchreiche + Art-Net) | 25–40 h | [Vermutung] |

Für die Fallstudie ist das ein Plus. Ein eigenes USB-Audio-Composite-Gerät liefert genau die technische Tiefe, die dem reinen „Gesamtsystem“ bisher fehlte.

# Empfehlung

\begin{merke}
\textbf{Plattform-Stufen statt einer Lösung für alles:}\\
1. \textbf{Windows (Muss):} gehostete https-App + Tab-Audio (A) wie heute, Gateway C3 \emph{oder} S3. Ein-Klick über die WebUSB-Landing-Page des S3 bzw. das Lesezeichen. R1–R4, R7, R8 erfüllt.\\
2. \textbf{Android (Wunsch):} dieselbe App. Audio über Mikrofon (B) sofort ohne neue Hardware, später über die S3-Durchreiche (C). Web Serial gibt es dort seit Chrome 148.\\
3. \textbf{S3-Durchreiche (C) als optionaler Modus} desselben Geräts: Wer bitgenaues Audio auf Android/iOS will oder Ton-Licht-Sync braucht, steckt die Lautsprecher an die Box. Wer das nicht will, nutzt A/B.\\[2pt]
Reihenfolge: zuerst S3 als reiner C3-Ersatz (CDC + WebUSB-Landing-Page + Art-Net, ~8–12 h), dann UAC2-Durchreiche als eigenes Arbeitspaket.
\end{merke}

**Zu entscheiden:** Darf das Gerät im Android-Fall Audio ausgeben (R8 lockern), oder reicht dort das Mikrofon?

# Quellen

1. caniuse, „getDisplayMedia: audio capture support“ (Chrome für Android: nicht unterstützt): <https://caniuse.com/mdn-api_mediadevices_getdisplaymedia_audio_capture_support>
2. Notebookcheck, „Chrome 148 Beta for Android adds Web Serial“ (08.04.2026): <https://www.notebookcheck.net/Chrome-148-Beta-for-Android-adds-Web-Serial-SharedWorker-support.1269721.0.html>
3. Chrome Developers, „Build a device for WebUSB“ (Landing Page, Android-Hinweis): <https://developer.chrome.com/docs/capabilities/build-for-webusb>
4. Chromium Blink-Dev, „Intent to Ship: Web Serial API on Android“: <https://groups.google.com/a/chromium.org/g/blink-dev/c/HBJ-uYFvkpM>
