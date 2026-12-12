![Logo](admin/statusdisplay.png)

# ioBroker.statusdisplay

Adapter für das **MAX7219-Statusdisplay** (Seeed XIAO ESP32-C6). Er spricht direkt die REST-API des Displays an – kein MQTT-Broker und kein Skript im JavaScript-Adapter nötig.

- **Display → ioBroker:** Anzeige, Störungen, Dienste, Rack-Sensoren und Slaves landen als Datenpunkte unter `statusdisplay.0.*` (Abfrage alle paar Sekunden).
- **ioBroker → Display:** Modus, Ein/Aus, Helligkeit, Lauftext, Prioritätstext, Quittieren, Töne – einfach in die Datenpunkte schreiben.
- **Werte senden:** beliebige ioBroker-Datenpunkte einem Dienst des Displays zuordnen. Bei jeder Änderung geht der Wert raus, und auf Wunsch wiederholt der Adapter alle Werte in einem festen Abstand, damit am Display nichts veraltet.

Voraussetzung: **Display-Firmware 3.16 oder neuer** (für `GET /api/status` und die Suche im Netz), js-controller ≥ 6.0.11, Admin ≥ 7.0.23, Node.js ≥ 20.

## Installation (eigene Quelle)

Der Adapter steht (noch) nicht im offiziellen Repository. So kommt er auf den ioBroker-Rechner:

**Variante A – Datei** (ohne GitHub)

1. `iobroker.statusdisplay-0.0.2.tgz` auf den ioBroker-Rechner kopieren und an einen festen Ort legen. Nicht in `/tmp` lassen: ioBroker merkt sich den Pfad, und spätere `npm install`-Läufe anderer Adapter brauchen die Datei noch.
   ```bash
   sudo mkdir -p /opt/iobroker/eigene-adapter
   sudo cp iobroker.statusdisplay-0.0.2.tgz /opt/iobroker/eigene-adapter/
   sudo chown -R iobroker:iobroker /opt/iobroker/eigene-adapter
   ```
2. Installieren und eine Instanz anlegen:
   ```bash
   cd /opt/iobroker
   sudo -H -u iobroker npm install ./eigene-adapter/iobroker.statusdisplay-0.0.2.tgz --omit=dev
   iob upload statusdisplay
   iob add statusdisplay
   ```
3. Admin → Instanzen → `statusdisplay.0` → Einstellungen.

Update: neue `.tgz` in denselben Ordner legen, Schritt 2 mit dem neuen Dateinamen wiederholen (ohne `iob add`), danach `iob restart statusdisplay`.

**Variante B – GitHub**

Im Admin: Adapter → Expertenmodus einschalten → „Installieren aus eigener URL“ → im Reiter für eine eigene URL `https://github.com/Lowtec192/ioBroker.statusdisplay` eintragen → Installieren. Danach unter Instanzen eine Instanz anlegen, falls das nicht automatisch passiert. Ein Update geht genauso: einfach die URL erneut installieren.

Das klappt nur, solange das Repository **öffentlich** ist – ioBroker holt den Code ohne Anmeldung bei GitHub. Bei einem privaten Repository bleibt Variante A.

## Einstellungen

### Verbindung

| Feld | Bedeutung |
|---|---|
| IP-Adresse oder Hostname | Liste aufklappen sucht im Netz nach Displays (mDNS). Eine feste IP ist am zuverlässigsten; `name.local` geht auch ohne Avahi auf dem ioBroker-Rechner. Ein Port ist möglich (`192.168.1.50:80`). |
| API-Schlüssel | Nur nötig, wenn am Display die Anmeldung eingeschaltet ist. Zu finden in den Display-Einstellungen, Reiter **Sicherheit → REST-API**. Wird verschlüsselt gespeichert. |
| Benutzer / Passwort | Ausweichlösung ohne Schlüssel (Basic-Auth wie im Browser). |
| Verbindung testen | Fragt das Display mit den eingetragenen Werten ab (Instanz muss laufen). |
| Abfrageintervall | Standard 10 s. Fällt das Display aus, wird der Abstand bis auf 60 s gestreckt, damit das Log ruhig bleibt. |

### Werte senden

Jede Zeile: **ioBroker-Datenpunkt → Dienst am Display → Senden als**.

Den Dienst zuerst am Display anlegen (Startseite, Abschnitt *Dienste*); der Name dort ist der Dienstname hier. Über der Tabelle zeigt der Adapter, welche Dienste das Display gerade kennt. Kommt ein Wert für einen unbekannten Namen an, landet er am Display unter *Empfangene Werte*, und der Adapter meldet es einmal im Log.

| Senden als | Was passiert |
|---|---|
| automatisch | Zahl → Wert, `true`/`false` → ok/Fehler, alles andere → Text |
| Zahl | Immer als Zahl (`"12,5 kW"` → 12) |
| Text | Immer als Text, auch Zahlen (`{"t":"21.5"}`) |
| Zustand (true = ok) | `true`, Zahl ≠ 0, „ok/on/online“ → ok · „warn“ → Warnung · `false`, 0, „err/off/offline“ → Fehler |
| Zustand umgekehrt | wie oben, aber `true` → Fehler. Für Datenpunkte wie „Störung aktiv“ |

**Alle Werte wiederholen alle … s** (Standard 60, 0 = aus): Hat ein Dienst am Display ein Zeitlimit, gilt er nach Ablauf als veraltet. Der Abstand hier sollte kürzer sein als das kürzeste Zeitlimit am Display.

## Datenpunkte

Beschreibbare Datenpunkte sind fett. Nach einem Befehl holt der Adapter den Status sofort neu; ein Befehl wird erst bestätigt (`ack`), wenn das Display ihn angenommen hat. Lehnt das Display ab (z. B. Lauftexte ausgeschaltet), bleibt der Wert unbestätigt, und die Meldung steht im Log und in `info.lastError`.

### info

`connection`, `version`, `build`, `ip`, `host`, `rssi` (dBm), `uptime` (s), `heap`, `heapBlock`, `role` (master/slave/solo), `serial`, `lastError` – ab Display-Firmware 3.29 außerdem `board`, `load` (% Last der Hauptschleife), `fps`, `updateAvailable` und `latestVersion` (neuere Firmware auf GitHub)

### display

| Datenpunkt | |
|---|---|
| **power** | `false` = Modus „Aus“, `true` = letzter Modus (sonst Automatik) |
| **mode** | `auto` / `clock` / `overview` / `news` / `off` |
| **brightness** | 0..15 – setzt eine feste Helligkeit (Zeitplan pausiert) |
| **brightnessAuto** | `true` = Helligkeit wieder nach Zeitplan |
| **servicesOn** / **textOn** / **rssOn** | Schalter „aktiv“ für Dienste, Lauftexte, Nachrichten |
| **scrollSpeed** | Lauftext-Tempo in ms pro Pixel (10 = schnell … 120 = langsam), gilt für alle Texte ohne eigenes Tempo (ab 3.29) |
| lit | LEDs leuchten gerade (`false` auch, wenn der Zeitplan ausschaltet) |
| screen, page | aktuelle Ansicht / Seite |
| scheduleOff, scheduleRule | Zeitplan hat ausgeschaltet / aktive Regel (-1 = Grundhelligkeit) |

### text

| Datenpunkt | |
|---|---|
| **ticker** | Text einmal durchlaufen lassen |
| **prio** | Prioritätstext, bleibt stehen; leer = löschen. Zeigt auch den Stand am Display |
| **prioBlink** | Prioritätstext blinkt (gilt für den nächsten und den gerade laufenden) |
| **clear** | Taster: Lauftexte verwerfen |
| running | gerade laufender Text |

### alerts

`pending` (unquittiert), `count`, `text` (alle Störungen mit „ | “ getrennt), `list` (JSON), `alarm` (Geruchsalarm-Störung aktiv), **`ack`** (Taster: quittieren), **`beep`** (`info` / `ok` / `fehler` / `stoerung` / `alarm` abspielen), **`melody`** (Klingelton-Zeile im RTTTL-Format abspielen, z. B. `Pling:d=16,o=6,b=200:c,e,g`; ein aktiver Summer piept nur den Rhythmus)

### services.\<name\>

`label` (was angezeigt wird), `value`, `status` (ok/warn/err), `stale`

### sensors.\<seriennummer\>

`name`, `chip`, `temperature`, `humidity`, `pressure`, `gas` (kΩ), `smell`, `warm`, `age` – dazu `sensors.alarm` mit dem Alarmtext (leer = kein Alarm)

### slaves.\<seriennummer\>

`name`, `online`, `paired`, `modules`, `rssi`, `firmware`, `outdated`, `led` (r/g/b/y/w), **`prio`** – eigener Prioritätstext nur für diesen Slave (ab Display-Firmware 3.18): hat dort Vorrang vor dem gemeinsamen `text.prio`, blinkt wie `text.prioBlink`, leer = beenden

### weather

Wetter von Open-Meteo, wie am Display eingestellt (ab Display-Firmware 3.30): `place`, `temperature`, `feelsLike`, `humidity`, `wind`, `gusts` (km/h), `code` (WMO), `text`, `icon`, `todayMax`, `todayMin`, `todayText`, `rainProbability` (%), `rain` (mm), `sunrise`, `sunset`

### waste

Müllabfuhr aus dem Kalender des Displays (ab 3.30): `next` (Art), `nextDate`, `days`, `when` (heute/morgen/Wochentag), `reminder` (Text der Erinnerung am Display, leer = keine), `reminderActive`, **`ack`** (Erinnerung quittieren)

### timer

Kurzzeit-Timer am Display (ab 3.30): **`start`** (Dauer: Zahl = Minuten, oder `90s`, `5m`, `1h`, `4:30`), **`name`** (Name für den nächsten Start), `running`, `ringing`, `remaining` (s), `duration` (s), **`stop`**, **`ack`** (Klingeln beenden)

### matrix

Digitaler Regen auf allen Geräten gleichzeitig (Statusdisplays ab Firmware 3.34, Bedienteil, Wandpanel) – Protokoll in [docs/matrix-sync.md](docs/matrix-sync.md). Der Adapter sendet selbst per UDP (Multicast `239.255.77.1:7701`, wahlweise Broadcast) und hört mit; ein eingetragenes Display braucht es dafür nicht.

| Datenpunkt | Wirkung |
|---|---|
| **`active`** | `true` sendet `start`, `false` sendet `stop`. Startet oder stoppt ein Gerät den Regen, folgt der Datenpunkt (mit `ack`); nach Ablauf der Dauer wird er `false`. |
| **`duration`** | Dauer für den nächsten Start in s, `0` = bis Stopp (Standard 60) |
| **`speed`** / **`density`** | Tempo 25–400 % / Dichte 1–100 % |
| **`color`** | Grundfarbe `#rrggbb` (für Farbdisplays) |
| **`text`** | Text im Regen (max. 32 Byte, nur Geräte, die Text zeigen) |
| **`group`** | `*` = alle Geräte, sonst z. B. `rack` |
| `source` | wer zuletzt gestartet hat |

Instanz-Einstellungen → **Digitaler Regen**: an/aus, Broadcast statt Multicast, Netzname (trennt z. B. Testgeräte), Zieladresse/Port. Läuft ioBroker in Docker, braucht es Host-Netzwerk – Multicast geht nicht durch das Bridge-Netz.

### buttons.b\<n\>

Taster am Display (ab Display-Firmware 3.31): `name`, `count` (seit dem Start des Displays), **`pressed`** = `short`/`long` – wird bei jedem neuen Druck geschrieben, auch mit gleichem Wert; in Skripten also mit `on({id: 'statusdisplay.0.buttons.b1.pressed', change: 'any'}, …)` reagieren. Weil der Adapter das Display abfragt, kommen mehrere Drücke zwischen zwei Abfragen als einer an (`count` zählt alle). Schneller geht es über MQTT `button/<n>`.

### printers.\<name\>

Klipper-Drucker, die am Display eingetragen sind (ab Display-Firmware 3.29): `name`, `reachable`, `state` (standby/printing/paused/complete/cancelled/error), `stateText`, `printing`, `progress` (%), `remain` (z. B. „1:20 h“, leer wenn nicht gedruckt wird), `file`, `nozzle`/`nozzleTarget`, `bed`/`bedTarget` (°C), `layer`/`layers`, `error` (Abruffehler, leer = ok)

### control

**`refresh`** (sofort abfragen), **`reboot`** (Display neu starten), **`updateCheck`** (GitHub nach neuer Firmware fragen), **`updateInstall`** (neueste Firmware laden, prüfen und installieren – das Display startet danach neu)

Kanäle für Dienste, Sensoren, Drucker und Slaves legt der Adapter an, sobald sie auftauchen. Verschwundene werden nicht gelöscht – bei Bedarf im Objekte-Reiter von Hand entfernen.

## Beispiele (JavaScript-Adapter, Blockly geht genauso)

```js
// Hinweis am Display, wenn die Waschmaschine fertig ist (Datenpunkt-ID anpassen)
on({ id: 'shelly.0.waschmaschine.fertig', val: true }, () => {
    setState('statusdisplay.0.text.prio', 'Waschmaschine fertig');
});

// nachts aus, morgens wieder an
schedule('0 23 * * *', () => setState('statusdisplay.0.display.power', false));
schedule('0 6 * * *', () => setState('statusdisplay.0.display.power', true));
```

## Entwicklung

```bash
npm install
npm run lint          # ESLint + Prettier
npm run check         # Typprüfung (tsc, checkJs)
npm test              # Unit-Tests (lib/*.test.js) + Paketprüfung
npm run test:integration   # startet js-controller + Adapter gegen ein nachgebildetes Display
node test/lib/mockDisplay.js 8099   # Mock-Display zum Ausprobieren
```

Aufbau:

- `main.js` – Adapter: Abfrage, Datenpunkte, Befehle, Werte senden, Admin-Nachrichten (`discover`, `test`, `serviceList`)
- `lib/client.js` – REST-Client mit Warteschlange (der ESP32 bedient eine Anfrage nach der anderen; wartende Dienstwerte für denselben Namen werden zusammengefasst)
- `lib/mdns.js` – Suche im Netz (TXT `device=statusdisplay`) und Auflösung von `.local`-Namen
- `lib/svcvalue.js` – Umwandlung ioBroker-Wert → Body für `/api/svc/<name>`
- `test/lib/mockDisplay.js` – Nachbildung der REST-API für die Tests

## Changelog

### 0.4.0 (2026-12-12)

- Matrix-Sync: Kanal `matrix` – digitalen Regen auf allen Geräten starten/stoppen (UDP, Protokoll docs/matrix-sync.md), folgt Starts/Stopps der Geräte

### 0.3.0 (2026-12-05)

- Taster am Display: `buttons.b<n>.pressed` / `count` / `name` (ab Display-Firmware 3.31)

### 0.2.0 (2026-12-05)

- Wetter (`weather.*`), Müllabfuhr (`waste.*`, Erinnerung quittieren) und Kurzzeit-Timer (`timer.*`) – ab Display-Firmware 3.30

### 0.1.0 (2026-12-05)

- Klipper-Drucker als `printers.<name>.*`
- Firmware-Update aus ioBroker: `info.updateAvailable`, `info.latestVersion`, `control.updateCheck`, `control.updateInstall`
- Lauftext-Tempo `display.scrollSpeed`, Melodie abspielen `alerts.melody`
- `info.board`, `info.load`, `info.fps`
- alles ab Display-Firmware 3.29; ältere Firmware lässt die neuen Datenpunkte einfach leer

### 0.0.2 (2026-11-28)

- Eigener Prioritätstext je Slave: `slaves.<seriennummer>.prio` (Display-Firmware 3.18)
- Neue Datenpunkte kommen nach einem Update auch in schon vorhandene Kanäle

### 0.0.1 (2026-11-28)

- Erste Version: REST in beide Richtungen, Suche per mDNS, verschlüsselter API-Schlüssel

## License

MIT License

Copyright (c) 2026 Lowtec

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
