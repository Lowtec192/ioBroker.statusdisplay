'use strict';

/*
 * ioBroker-Adapter fuer das MAX7219-Statusdisplay (Seeed XIAO ESP32-C6 / ESP32-S3).
 *
 * Spricht direkt die REST-API des Displays an:
 *   - holt alle <interval> s GET /api/status und legt alles als Datenpunkte ab
 *     (Anzeige, Stoerungen, Dienste, Sensoren, Slaves, Klipper-Drucker, Firmware-Update, Wetter, Muell, Timer, Taster)
 *   - nimmt Befehle ueber beschreibbare Datenpunkte entgegen (/api/cmd, /api/text, /api/beep, /api/online,
 *     /api/timer, /api/waste)
 *   - Matrix-Sync ("digitaler Regen", docs/matrix-sync.md): sendet start/stop selbst per UDP und hoert mit
 *   - schickt Werte beliebiger ioBroker-Datenpunkte an Dienste des Displays (/api/svc/<name>)
 */

const utils = require('@iobroker/adapter-core');
const { DisplayClient } = require('./lib/client');
const { discover, makeResolver } = require('./lib/mdns');
const { toPayload, validKey } = require('./lib/svcvalue');

const MODES = { auto: 'Automatik', clock: 'Uhr', overview: 'Uebersicht', news: 'Nachrichten', off: 'Aus' };
const BEEPS = { info: 'Info', ok: 'OK', fehler: 'Fehler', stoerung: 'Stoerung', alarm: 'Alarm' };
const SVC_STATUS = { ok: 'ok', warn: 'Warnung', err: 'Fehler' };
const LED_COLORS = { r: 'rot', g: 'gruen', b: 'blau', y: 'gelb', w: 'weiss' };
const PRINTER_STATES = {
    standby: 'bereit',
    printing: 'druckt',
    paused: 'pausiert',
    complete: 'fertig',
    cancelled: 'abgebrochen',
    error: 'Fehler',
};
/** Lauftext-Tempo (ms pro Pixel), wie SCROLL_MIN/SCROLL_MAX in der Firmware */
const SCROLL_MIN = 10;
const SCROLL_MAX = 120;
const { MatrixSync } = require('./lib/matrix');

/**
 * @param {ioBroker.CommonType} type Typ
 * @param {string} role Rolle
 * @param {string|ioBroker.StringOrTranslated} name Name
 * @param {Partial<ioBroker.StateCommon>} [extra] weitere Angaben
 * @returns {ioBroker.SettableStateObject} Objekt
 */
function st(type, role, name, extra) {
    return {
        type: 'state',
        common: {
            name,
            type,
            role,
            read: true,
            write: false,
            ...(extra || {}),
        },
        native: {},
    };
}
const rw = { write: true };
const button = (name, desc) => st('boolean', 'button', name, { read: false, write: true, desc });

/** feste Datenpunkte */
const STATIC_OBJECTS = {
    info: { type: 'channel', common: { name: 'Information' }, native: {} },
    'info.version': st('string', 'info.firmware', 'Firmware-Version'),
    'info.build': st('string', 'text', 'Firmware erstellt'),
    'info.ip': st('string', 'info.ip', 'IP-Adresse'),
    'info.host': st('string', 'info.name', 'Hostname'),
    'info.rssi': st('number', 'value.rssi', 'WLAN-Signal', { unit: 'dBm' }),
    'info.uptime': st('number', 'value.interval', 'Laufzeit seit Start', { unit: 's' }),
    'info.heap': st('number', 'value', 'Freier Speicher', { unit: 'B' }),
    'info.heapBlock': st('number', 'value', 'Groesster freier Block', { unit: 'B' }),
    'info.board': st('string', 'text', 'Board'),
    'info.load': st('number', 'value', 'Last der Hauptschleife', { unit: '%' }),
    'info.fps': st('number', 'value', 'Bilder je Sekunde', { unit: 'fps' }),
    'info.updateAvailable': st('boolean', 'indicator.maintenance', 'Neue Firmware auf GitHub'),
    'info.latestVersion': st('string', 'text', 'Neueste Firmware auf GitHub', {
        desc: 'leer = aktuell oder unbekannt',
    }),
    'info.role': st('string', 'text', 'Rolle im Verbund', {
        states: { master: 'Master', slave: 'Slave', solo: 'Einzeln' },
    }),
    'info.serial': st('string', 'info.serial', 'Seriennummer'),
    'info.lastError': st('string', 'text', 'Letzter Fehler'),

    display: { type: 'channel', common: { name: 'Anzeige' }, native: {} },
    'display.power': st('boolean', 'switch.power', 'Display an', {
        ...rw,
        desc: 'false = Modus "Aus", true = letzter Modus (sonst Automatik)',
    }),
    'display.mode': st('string', 'state', 'Modus', { ...rw, states: MODES }),
    'display.lit': st('boolean', 'indicator', 'LEDs leuchten', {
        desc: 'false auch, wenn der Zeitplan das Display gerade ausschaltet',
    }),
    'display.screen': st('string', 'text', 'Aktuelle Ansicht'),
    'display.brightness': st('number', 'level.brightness', 'Helligkeit', {
        ...rw,
        min: 0,
        max: 15,
        step: 1,
        desc: 'Schreiben setzt eine feste Helligkeit (Zeitplan/Automatik pausiert)',
    }),
    'display.brightnessAuto': st('boolean', 'switch', 'Helligkeit automatisch (Zeitplan)', rw),
    'display.page': st('number', 'value', 'Aktuelle Seite'),
    'display.scheduleOff': st('boolean', 'indicator', 'Vom Zeitplan ausgeschaltet'),
    'display.scheduleRule': st('number', 'value', 'Aktive Zeitplan-Regel', {
        desc: '-1 = Grundhelligkeit, sonst Regel-Nr. ab 0',
    }),
    'display.servicesOn': st('boolean', 'switch.enable', 'Dienste anzeigen', rw),
    'display.textOn': st('boolean', 'switch.enable', 'Lauftexte aktiv', rw),
    'display.rssOn': st('boolean', 'switch.enable', 'Nachrichten (RSS) aktiv', rw),
    'display.scrollSpeed': st('number', 'level', 'Lauftext-Tempo', {
        ...rw,
        unit: 'ms/px',
        min: SCROLL_MIN,
        max: SCROLL_MAX,
        step: 1,
        desc: 'Millisekunden pro Pixel - kleiner = schneller; gilt fuer alle Texte ohne eigenes Tempo',
    }),

    text: { type: 'channel', common: { name: 'Texte' }, native: {} },
    'text.ticker': st('string', 'text', 'Lauftext senden', { ...rw, desc: 'Text einmal durchlaufen lassen' }),
    'text.running': st('string', 'text', 'Gerade laufender Text'),
    'text.prio': st('string', 'text', 'Prioritaetstext', {
        ...rw,
        desc: 'Bleibt stehen bis geloescht; leer = loeschen',
    }),
    'text.prioBlink': st('boolean', 'switch', 'Prioritaetstext blinkt', { ...rw, def: false }),
    'text.clear': button('Lauftexte loeschen', 'Warteschlange und laufenden Text verwerfen'),

    alerts: { type: 'channel', common: { name: 'Stoerungen' }, native: {} },
    'alerts.pending': st('boolean', 'indicator.alarm', 'Unquittierte Stoerung'),
    'alerts.count': st('number', 'value', 'Anzahl Stoerungen'),
    'alerts.text': st('string', 'text', 'Stoerungen (Text)'),
    'alerts.list': st('string', 'json', 'Stoerungen (JSON)'),
    'alerts.alarm': st('boolean', 'indicator.alarm', 'Alarm (Geruch) aktiv'),
    'alerts.ack': button('Stoerung quittieren', 'Summer aus, Stoerung als gesehen markieren'),
    'alerts.beep': st('string', 'state', 'Ton abspielen', { ...rw, states: BEEPS }),
    'alerts.melody': st('string', 'text', 'Melodie abspielen (RTTTL)', {
        ...rw,
        desc: 'Klingelton-Zeile wie "Pling:d=16,o=6,b=200:c,e,g" - nur mit passivem Summer als Melodie',
    }),

    services: { type: 'channel', common: { name: 'Dienste' }, native: {} },
    sensors: { type: 'channel', common: { name: 'Sensoren' }, native: {} },
    'sensors.alarm': st('string', 'text', 'Geruchsalarm', { desc: 'leer = kein Alarm' }),
    slaves: { type: 'channel', common: { name: 'Slaves' }, native: {} },
    printers: { type: 'channel', common: { name: 'Klipper-Drucker' }, native: {} },
    buttons: { type: 'channel', common: { name: 'Taster am Display' }, native: {} },

    weather: { type: 'channel', common: { name: 'Wetter (Open-Meteo)' }, native: {} },
    'weather.place': st('string', 'location', 'Ort'),
    'weather.temperature': st('number', 'value.temperature', 'Temperatur', { unit: '°C' }),
    'weather.feelsLike': st('number', 'value.temperature.feelslike', 'Gefuehlte Temperatur', { unit: '°C' }),
    'weather.humidity': st('number', 'value.humidity', 'Luftfeuchte', { unit: '%' }),
    'weather.wind': st('number', 'value.speed.wind', 'Wind', { unit: 'km/h' }),
    'weather.gusts': st('number', 'value.speed.wind.gust', 'Boeen', { unit: 'km/h' }),
    'weather.code': st('number', 'value', 'Wettercode (WMO)'),
    'weather.text': st('string', 'weather.state', 'Wetterlage'),
    'weather.icon': st('string', 'text', 'Icon am Display'),
    'weather.todayMax': st('number', 'value.temperature.max', 'Heute max.', { unit: '°C' }),
    'weather.todayMin': st('number', 'value.temperature.min', 'Heute min.', { unit: '°C' }),
    'weather.todayText': st('string', 'weather.state', 'Wetterlage heute'),
    'weather.rainProbability': st('number', 'value.precipitation.chance', 'Regenwahrscheinlichkeit heute', {
        unit: '%',
    }),
    'weather.rain': st('number', 'value.precipitation', 'Niederschlag heute', { unit: 'mm' }),
    'weather.sunrise': st('string', 'text', 'Sonnenaufgang'),
    'weather.sunset': st('string', 'text', 'Sonnenuntergang'),

    waste: { type: 'channel', common: { name: 'Muellabfuhr' }, native: {} },
    'waste.next': st('string', 'text', 'Naechste Abfuhr', { desc: 'Art(en), leer = keine bekannt' }),
    'waste.nextDate': st('string', 'date', 'Datum der naechsten Abfuhr'),
    'waste.days': st('number', 'value', 'Tage bis zur naechsten Abfuhr', { unit: 'd' }),
    'waste.when': st('string', 'text', 'Wann (heute/morgen/Wochentag)'),
    'waste.reminder': st('string', 'text', 'Erinnerung am Display', { desc: 'leer = keine' }),
    'waste.reminderActive': st('boolean', 'indicator', 'Erinnerung aktiv'),
    'waste.ack': button('Erinnerung quittieren'),

    timer: { type: 'channel', common: { name: 'Kurzzeit-Timer' }, native: {} },
    'timer.start': st('string', 'text', 'Timer starten', {
        ...rw,
        desc: 'Dauer: Zahl = Minuten, oder "90s", "5m", "1h", "4:30"; Name aus timer.name',
    }),
    'timer.name': st('string', 'text', 'Name fuer den naechsten Timer', { ...rw, def: '' }),
    'timer.running': st('boolean', 'indicator.working', 'Timer laeuft'),
    'timer.ringing': st('boolean', 'indicator.alarm', 'Timer klingelt'),
    'timer.remaining': st('number', 'value.interval', 'Restzeit', { unit: 's' }),
    'timer.duration': st('number', 'value.interval', 'Gestartete Dauer', { unit: 's' }),
    'timer.stop': button('Timer anhalten'),
    'timer.ack': button('Klingeln beenden'),

    matrix: { type: 'channel', common: { name: 'Digitaler Regen (Matrix-Sync)' }, native: {} },
    'matrix.active': st('boolean', 'switch', 'Regen laeuft', {
        ...rw,
        desc: 'true sendet start, false sendet stop (an alle Geraete); Geraete melden ihren Start/Stopp zurueck',
    }),
    'matrix.duration': st('number', 'level', 'Dauer fuer den naechsten Start', {
        ...rw,
        unit: 's',
        min: 0,
        max: 3600,
        def: 60,
        desc: '0 = bis stop',
    }),
    'matrix.speed': st('number', 'level', 'Tempo', { ...rw, unit: '%', min: 25, max: 400, def: 100 }),
    'matrix.density': st('number', 'level', 'Dichte', { ...rw, unit: '%', min: 1, max: 100, def: 60 }),
    'matrix.color': st('string', 'level.color.rgb', 'Grundfarbe (Farbdisplays)', { ...rw, def: '#00ff41' }),
    'matrix.text': st('string', 'text', 'Text im Regen (geraetespezifisch, max. 32 Byte)', { ...rw, def: '' }),
    'matrix.group': st('string', 'text', 'Gruppe', { ...rw, def: '*', desc: '* = alle Geraete, sonst z. B. rack' }),
    'matrix.source': st('string', 'text', 'Gestartet von'),

    control: { type: 'channel', common: { name: 'Steuerung' }, native: {} },
    'control.refresh': button('Jetzt abfragen'),
    'control.reboot': button('Display neu starten'),
    'control.updateCheck': button('Nach neuer Firmware schauen', 'Fragt GitHub nach der neuesten Version'),
    'control.updateInstall': button(
        'Neue Firmware installieren',
        'Laedt die neueste Version von GitHub, prueft sie und startet neu (rund eine Minute)',
    ),
};

/** Datenpunkte je Dienst / Sensor / Slave */
const SVC_OBJECTS = {
    label: st('string', 'text', 'Anzeige'),
    value: st('number', 'value', 'Wert'),
    status: st('string', 'indicator', 'Zustand', { states: SVC_STATUS }),
    stale: st('boolean', 'indicator.maintenance', 'Veraltet (kein Wert mehr empfangen)'),
};
const SENSOR_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    chip: st('string', 'text', 'Sensor-Chip'),
    temperature: st('number', 'value.temperature', 'Temperatur', { unit: '°C' }),
    humidity: st('number', 'value.humidity', 'Luftfeuchte', { unit: '%' }),
    pressure: st('number', 'value.pressure', 'Luftdruck', { unit: 'hPa' }),
    gas: st('number', 'value', 'Gaswiderstand', { unit: 'kΩ' }),
    smell: st('boolean', 'indicator.alarm', 'Geruch erkannt'),
    warm: st('boolean', 'indicator', 'Gassensor eingelaufen'),
    age: st('number', 'value.interval', 'Letzter Messwert vor', { unit: 's' }),
};
const SLAVE_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    online: st('boolean', 'indicator.reachable', 'Online'),
    paired: st('boolean', 'indicator', 'Gekoppelt'),
    modules: st('number', 'value', 'Module'),
    rssi: st('number', 'value.rssi', 'Funksignal', { unit: 'dBm' }),
    firmware: st('string', 'info.firmware', 'Firmware'),
    outdated: st('boolean', 'indicator.maintenance', 'Firmware veraltet'),
    led: st('string', 'text', 'LED-Farbe', { states: LED_COLORS }),
    prio: st('string', 'text', 'Eigener Prioritaetstext', {
        ...rw,
        desc: 'Nur auf diesem Display; hat dort Vorrang vor dem gemeinsamen. Leer = beenden. Blinken wie text.prioBlink',
    }),
};
const BUTTON_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    pressed: st('string', 'button', 'Gedrueckt', {
        states: { short: 'kurz', long: 'lang' },
        desc: 'wird bei jedem Druck neu geschrieben (auch mit gleichem Wert) - fuer Skripte: on({id, change: "any"})',
    }),
    count: st('number', 'value', 'Anzahl seit dem Start'),
};
const PRINTER_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    reachable: st('boolean', 'indicator.reachable', 'Erreichbar'),
    state: st('string', 'text', 'Zustand', { states: PRINTER_STATES }),
    stateText: st('string', 'text', 'Zustand (Text)'),
    printing: st('boolean', 'indicator.working', 'Druckt gerade'),
    progress: st('number', 'value', 'Fortschritt', { unit: '%' }),
    remain: st('string', 'text', 'Restzeit'),
    file: st('string', 'text', 'Datei'),
    nozzle: st('number', 'value.temperature', 'Duese', { unit: '°C' }),
    nozzleTarget: st('number', 'value.temperature', 'Duese Soll', { unit: '°C' }),
    bed: st('number', 'value.temperature', 'Bett', { unit: '°C' }),
    bedTarget: st('number', 'value.temperature', 'Bett Soll', { unit: '°C' }),
    layer: st('number', 'value', 'Schicht'),
    layers: st('number', 'value', 'Schichten'),
    error: st('string', 'text', 'Abruffehler', { desc: 'leer = ok' }),
};
/** Feld im JSON -> Datenpunkt */
const SENSOR_FIELDS = {
    name: 'name',
    chip: 'chip',
    temp: 'temperature',
    hum: 'humidity',
    press: 'pressure',
    gas: 'gas',
    alarm: 'smell',
    warm: 'warm',
    age: 'age',
};
const PRINTER_FIELDS = {
    name: 'name',
    state: 'state',
    state_text: 'stateText',
    progress: 'progress',
    remain: 'remain',
    file: 'file',
    nozzle: 'nozzle',
    nozzle_target: 'nozzleTarget',
    bed: 'bed',
    bed_target: 'bedTarget',
    layer: 'layer',
    layers: 'layers',
};
const SLAVE_FIELDS = {
    name: 'name',
    online: 'online',
    paired: 'paired',
    modules: 'modules',
    rssi: 'rssi',
    fw: 'firmware',
    outdated: 'outdated',
    led: 'led',
    prio: 'prio',
};

class Statusdisplay extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Optionen
     */
    constructor(options) {
        super({ ...options, name: 'statusdisplay' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));

        /** @type {DisplayClient|null} */
        this.client = null;
        /** @type {import("./lib/matrix").MatrixSync | null} */
        this.mx = null;
        this.resolver = makeResolver();
        /** @type {ioBroker.Timeout|undefined} */
        this.pollTimer = undefined;
        /** @type {ioBroker.Interval|undefined} */
        this.resendTimer = undefined;
        this.polling = false;
        this.pollAgain = false;
        this.stopped = false;
        /** @type {{host: string, apiKey: string, user: string, password: string, interval: number, resend: number, timeout: number, services: any[], matrixEnabled: boolean, matrixBroadcast: boolean, matrixNet: string, matrixAddress: string, matrixPort: number, matrixListenPort: number}} */
        this.cfg = {
            host: '',
            apiKey: '',
            user: '',
            password: '',
            interval: 10,
            resend: 60,
            timeout: 5,
            services: [],
            matrixEnabled: true,
            matrixBroadcast: false,
            matrixNet: '',
            matrixAddress: '',
            matrixPort: 7701,
            matrixListenPort: 0,
        };
        /** @type {boolean|null} */
        this.online = null;
        this.failStreak = 0;
        /** letzter Status vom Display */
        /** @type {any} letzter Status vom Display */
        this.last = null;
        this.lastMode = 'auto';
        /** angelegte Kanaele (services.x, sensors.y, ...) */
        /** @type {Set<string>} angelegte Kanaele (services.x, sensors.y, ...) */
        this.known = new Set();
        /** @type {Map<number, number>} Tasterzaehler der letzten Abfrage */
        this.btnCount = new Map();
        /** Datenpunkt -> Dienste */
        /** @type {Map<string, Array<{key: string, mode: string}>>} Datenpunkt -> Dienste */
        this.svcMap = new Map();
        /** Dienstnamen, fuer die "unbekannt" schon gemeldet wurde */
        /** @type {Map<string, string>} Objekt-ID des Slave-Kanals -> Seriennummer */
        this.slaveSerial = new Map();
        /** @type {Set<string>} Dienstnamen, fuer die eine Meldung schon kam */
        this.warnedKeys = new Set();
    }

    /** Konfiguration lesen und pruefen */
    readConfig() {
        const c = /** @type {any} */ (this.config);
        const num = (v, def, min, max) => {
            const n = parseInt(v, 10);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
        };
        this.cfg = {
            host: String(c.host || '').trim(),
            apiKey: String(c.apiKey || '').trim(),
            user: String(c.user || '').trim(),
            password: String(c.password || ''),
            interval: num(c.interval, 10, 2, 3600),
            resend: num(c.resend, 60, 0, 86400),
            timeout: num(c.timeout, 5, 1, 30),
            services: Array.isArray(c.services) ? c.services : [],
            matrixEnabled: c.matrixEnabled !== false,
            matrixBroadcast: !!c.matrixBroadcast,
            matrixNet: String(c.matrixNet || '').trim(),
            matrixAddress: String(c.matrixAddress || '').trim(),
            matrixPort: num(c.matrixPort, 7701, 1, 65535),
            matrixListenPort: num(c.matrixListenPort, 0, 0, 65535),
        };
        this.svcMap.clear();
        for (const row of this.cfg.services) {
            if (!row || row.enabled === false) {
                continue;
            }
            const id = String(row.state || '').trim();
            const key = String(row.service || '').trim();
            if (!id || !key) {
                continue;
            }
            if (!validKey(key)) {
                this.log.warn(
                    `Dienstname "${key}" ungueltig (nur Buchstaben, Ziffern, _ und -, max. 24) - Zeile wird ignoriert`,
                );
                continue;
            }
            const list = this.svcMap.get(id) || [];
            list.push({ key, mode: String(row.mode || 'auto') });
            this.svcMap.set(id, list);
        }
    }

    async onReady() {
        await this.setState('info.connection', false, true);
        this.readConfig();

        for (const [id, obj] of Object.entries(STATIC_OBJECTS)) {
            await this.extendObject(id, /** @type {any} */ (obj));
        }
        const prioBlink = await this.getStateAsync('text.prioBlink');
        if (!prioBlink || prioBlink.val === null) {
            await this.setState('text.prioBlink', false, true);
        }
        // Kanaele fuer Dienste/Sensoren/Slaves legt applyStatus() einmal je Lauf an (extendObject),
        // so bekommen auch vorhandene Kanaele nach einem Update neue Datenpunkte

        // Matrix-Sync geht auch ohne eingetragenes Display (spricht alle Geraete im Netz an)
        this.subscribeStates('matrix.*');
        await this.startMatrix();

        if (!this.cfg.host) {
            this.log.warn('Keine Adresse eingestellt - bitte in den Instanz-Einstellungen eintragen (oder "Suchen")');
            return;
        }
        this.client = new DisplayClient({
            host: this.cfg.host,
            apiKey: this.cfg.apiKey,
            user: this.cfg.user,
            password: this.cfg.password,
            timeout: this.cfg.timeout * 1000,
            resolve: this.resolver,
        });

        this.subscribeStates('display.*');
        this.subscribeStates('text.*');
        this.subscribeStates('alerts.ack');
        this.subscribeStates('alerts.beep');
        this.subscribeStates('alerts.melody');
        this.subscribeStates('waste.ack');
        this.subscribeStates('timer.start');
        this.subscribeStates('timer.name');
        this.subscribeStates('timer.stop');
        this.subscribeStates('timer.ack');
        this.subscribeStates('control.*');
        this.subscribeStates('slaves.*.prio');

        for (const id of this.svcMap.keys()) {
            await this.subscribeForeignStatesAsync(id);
        }
        this.log.info(
            `Display ${this.cfg.host}: Abfrage alle ${this.cfg.interval} s, ${this.svcMap.size} Datenpunkt(e) -> Dienste${
                this.cfg.resend && this.svcMap.size ? `, Wiederholung alle ${this.cfg.resend} s` : ''
            }`,
        );

        await this.poll();
        await this.pushAll();
        if (this.cfg.resend && this.svcMap.size) {
            this.resendTimer = this.setInterval(() => this.pushAll(), this.cfg.resend * 1000);
        }
    }

    // ------------------------------------------------------------------ Matrix-Sync

    /** UDP oeffnen und Ereignisse auf matrix.* abbilden */
    async startMatrix() {
        if (!this.cfg.matrixEnabled) {
            return;
        }
        this.mx = new MatrixSync({
            broadcast: this.cfg.matrixBroadcast,
            address: this.cfg.matrixAddress || undefined,
            port: this.cfg.matrixPort,
            listenPort: this.cfg.matrixListenPort || undefined,
            net: this.cfg.matrixNet,
            src: `iobroker.${this.namespace}`,
            log: m => this.log.debug(`Matrix: ${m}`),
        });
        this.mx.on('start', async p => {
            await this.setState('matrix.active', true, true);
            await this.setState('matrix.source', String(p.src || ''), true);
        });
        const off = async () => this.setState('matrix.active', false, true);
        this.mx.on('stop', off);
        this.mx.on('end', off);
        try {
            await this.mx.open();
            this.log.info(
                `Matrix-Sync: ${this.cfg.matrixBroadcast ? 'Broadcast' : 'Multicast'} ${this.mx.address}:${this.mx.port}${
                    this.cfg.matrixNet ? `, Netz "${this.cfg.matrixNet}"` : ''
                }`,
            );
        } catch (e) {
            this.log.warn(
                `Matrix-Sync: UDP-Port ${this.mx.listenPort} geht nicht (${/** @type {Error} */ (e).message}) - laeuft ioBroker in Docker, braucht es Host-Netzwerk`,
            );
            this.mx = null;
        }
        const a = await this.getStateAsync('matrix.active');
        if (!a || a.val === null) {
            await this.setState('matrix.active', false, true);
        }
    }

    /**
     * matrix.* geschrieben.
     *
     * @param {string} rel Datenpunkt
     * @param {any} val Wert
     * @param {(v: any) => boolean} bool Umwandlung
     * @returns {Promise<any>} Wert fuer ack
     */
    async matrixCommand(rel, val, bool) {
        if (rel !== 'matrix.active') {
            return rel === 'matrix.source' ? undefined : val; // Einstellungen fuer den naechsten Start
        }
        if (!this.mx) {
            throw new Error('Matrix-Sync ist aus oder der UDP-Port ging nicht (Instanz-Einstellungen/Log)');
        }
        if (bool(val)) {
            const get = async (id, def) => {
                const s = await this.getStateAsync(id);
                return s && s.val !== null && s.val !== undefined ? s.val : def;
            };
            const p = this.mx.start({
                dur: Number(await get('matrix.duration', 60)),
                spd: Number(await get('matrix.speed', 100)),
                dens: Number(await get('matrix.density', 60)),
                col: String(await get('matrix.color', '#00ff41')),
                txt: String(await get('matrix.text', '')),
                grp: String(await get('matrix.group', '*')) || '*',
            });
            this.log.info(
                `Matrix: Start ${p.id} (${p.dur ? `${p.dur} s` : 'bis Stopp'}, Tempo ${p.spd} %, Dichte ${p.dens} %)`,
            );
            return undefined; // matrix.active setzt das eigene Startpaket (mit ack)
        }
        this.mx.stop();
        return false;
    }

    // ------------------------------------------------------------------ Abfrage

    /**
     * Status holen; plant sich selbst neu ein.
     *
     * @param {number} [delayNext] Wartezeit bis zur naechsten Abfrage (ms)
     */
    async poll(delayNext) {
        if (this.stopped || !this.client) {
            return;
        }
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
            this.pollTimer = undefined;
        }
        if (this.polling) {
            this.pollAgain = true;
            return;
        }
        this.polling = true;
        try {
            const s = await this.client.status();
            if (!s || typeof s !== 'object' || s.device !== 'statusdisplay') {
                throw new Error('Antwort ist nicht von einem Statusdisplay (Firmware ab 3.16 noetig)');
            }
            await this.applyStatus(s);
            await this.setConnected(true);
        } catch (e) {
            await this.setConnected(false, e);
        } finally {
            this.polling = false;
        }
        if (this.stopped) {
            return;
        }
        if (this.pollAgain) {
            this.pollAgain = false;
            delayNext = 200;
        }
        const base = this.cfg.interval * 1000;
        // bei Ausfall langsamer werden (bis 60 s), damit das Log ruhig bleibt
        const wait =
            delayNext !== undefined
                ? delayNext
                : this.failStreak
                  ? Math.min(60000, base * Math.min(this.failStreak, 6))
                  : base;
        this.pollTimer = this.setTimeout(() => {
            this.pollTimer = undefined;
            this.poll();
        }, wait);
    }

    /**
     * Naechste Abfrage vorziehen
     *
     * @param {number} ms Wartezeit
     */
    pollSoon(ms) {
        if (this.stopped || !this.client) {
            return;
        }
        if (this.polling) {
            this.pollAgain = true;
            return;
        }
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
        }
        this.pollTimer = this.setTimeout(() => {
            this.pollTimer = undefined;
            this.poll();
        }, ms);
    }

    /**
     * @param {boolean} ok verbunden
     * @param {Error} [err] Fehler
     */
    async setConnected(ok, err) {
        if (ok) {
            if (this.online !== true) {
                this.log.info(`Verbunden mit ${this.cfg.host} (Firmware ${this.last && this.last.version})`);
                if (this.failStreak) {
                    // Display war weg: Werte sofort nachschicken, sonst stehen sie bis zur Wiederholung auf "--"
                    this.pushAll();
                }
            }
            this.failStreak = 0;
            this.online = true;
            await this.setStateChangedAsync('info.connection', true, true);
            return;
        }
        this.failStreak++;
        const msg = err && err.message ? err.message : String(err);
        if (this.online !== false) {
            this.log.warn(`Display ${this.cfg.host}: ${msg}`);
        } else {
            this.log.debug(`Display ${this.cfg.host}: ${msg}`);
        }
        this.online = false;
        await this.setStateChangedAsync('info.connection', false, true);
        await this.setStateChangedAsync('info.lastError', msg, true);
    }

    /**
     * Kanal + Datenpunkte anlegen (nur beim ersten Mal)
     *
     * @param {string} ch Kanal-ID relativ, z.B. services.server
     * @param {string} name Kanalname
     * @param {Record<string, ioBroker.SettableStateObject>} defs Datenpunkte
     */
    async ensureChannel(ch, name, defs) {
        if (this.known.has(ch)) {
            return;
        }
        await this.extendObject(ch, { type: 'channel', common: { name }, native: {} });
        for (const [k, obj] of Object.entries(defs)) {
            await this.extendObject(`${ch}.${k}`, /** @type {any} */ (obj));
        }
        this.known.add(ch);
    }

    /**
     * @param {string} id Datenpunkt
     * @param {any} val Wert
     */
    async put(id, val) {
        if (val === undefined) {
            return;
        }
        await this.setStateChangedAsync(id, { val, ack: true });
    }

    /**
     * Status vom Display in Datenpunkte schreiben
     *
     * @param {any} s Antwort von /api/status
     */
    async applyStatus(s) {
        this.last = s;
        if (s.mode && s.mode !== 'off') {
            this.lastMode = s.mode;
        }
        const p = (id, v) => this.put(id, v);
        await p('info.version', s.version);
        await p('info.build', s.build);
        await p('info.ip', s.ip);
        await p('info.host', s.host);
        await p('info.rssi', s.rssi);
        await p('info.uptime', s.uptime);
        await p('info.heap', s.heap);
        await p('info.heapBlock', s.heap_block);
        await p('info.role', s.role);
        await p('info.serial', s.serial);
        await p('info.board', s.board);
        await p('info.load', s.load);
        await p('info.fps', s.fps);
        await p('info.updateAvailable', !!s.fw_latest);
        await p('info.latestVersion', s.fw_latest || '');

        await p('display.mode', s.mode);
        await p('display.power', s.mode !== undefined ? s.mode !== 'off' : undefined);
        await p('display.lit', s.on);
        await p('display.screen', s.screen);
        await p('display.brightness', s.brightness);
        await p('display.brightnessAuto', s.bright_auto);
        await p('display.page', s.page);
        await p('display.scheduleOff', s.sched_off);
        await p('display.scheduleRule', s.sched_rule);
        await p('display.servicesOn', s.services_on);
        await p('display.textOn', s.text_on);
        await p('display.rssOn', s.rss_on);
        await p('display.scrollSpeed', s.scroll_ms);

        await p('text.running', s.ticker || '');
        await p('text.prio', s.prio || '');

        const faults = Array.isArray(s.faults) ? s.faults : [];
        await p('alerts.pending', !!s.faults_pending);
        await p('alerts.count', faults.length);
        await p('alerts.text', faults.map(f => f.text).join(' | '));
        await p('alerts.list', JSON.stringify(faults));
        await p(
            'alerts.alarm',
            faults.some(f => f.alarm),
        );
        await p('sensors.alarm', typeof s.alarm === 'string' ? s.alarm : '');

        for (const sv of Array.isArray(s.services) ? s.services : []) {
            const key = this.cleanId(sv.key);
            if (!key) {
                continue;
            }
            const ch = `services.${key}`;
            await this.ensureChannel(ch, sv.key, SVC_OBJECTS);
            await p(`${ch}.label`, sv.label === undefined ? '' : String(sv.label));
            await p(`${ch}.value`, typeof sv.v === 'number' ? sv.v : null);
            await p(`${ch}.status`, sv.s || '');
            await p(`${ch}.stale`, !!sv.stale);
        }
        for (const d of Array.isArray(s.sensors) ? s.sensors : []) {
            const key = this.cleanId(d.serial);
            if (!key) {
                continue;
            }
            const ch = `sensors.${key}`;
            await this.ensureChannel(ch, d.name || d.serial, SENSOR_OBJECTS);
            for (const [f, id] of Object.entries(SENSOR_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${ch}.${id}`, d[f]);
                }
            }
        }
        const w = s.weather || {};
        const WX = {
            place: 'place',
            temp: 'temperature',
            feels: 'feelsLike',
            hum: 'humidity',
            wind: 'wind',
            gust: 'gusts',
            code: 'code',
            text: 'text',
            icon: 'icon',
            max: 'todayMax',
            min: 'todayMin',
            today_text: 'todayText',
            rain_prob: 'rainProbability',
            rain_mm: 'rain',
            sunrise: 'sunrise',
            sunset: 'sunset',
        };
        for (const [f, id] of Object.entries(WX)) {
            if (w[f] !== undefined) {
                await p(`weather.${id}`, w[f]);
            }
        }
        const ws = s.waste || {};
        await p('waste.next', ws.next || '');
        await p('waste.nextDate', ws.next_date || '');
        await p('waste.days', typeof ws.days === 'number' ? ws.days : null);
        await p('waste.when', ws.when || '');
        await p('waste.reminder', ws.reminder || '');
        await p('waste.reminderActive', !!ws.reminder);
        const tm = s.timer || {};
        await p('timer.running', !!tm.running);
        await p('timer.ringing', !!tm.ringing);
        await p('timer.remaining', tm.left || 0);
        await p('timer.duration', tm.duration || 0);

        for (const b of Array.isArray(s.buttons) ? s.buttons : []) {
            const ch = `buttons.b${b.n}`;
            await this.ensureChannel(ch, b.name, BUTTON_OBJECTS);
            await p(`${ch}.name`, b.name);
            const before = this.btnCount.get(b.n);
            this.btnCount.set(b.n, b.count);
            // neuer Druck seit der letzten Abfrage (nicht beim ersten Mal und nicht nach einem Neustart des Displays)
            if (before !== undefined && b.count > before && b.last) {
                await this.setStateAsync(`${ch}.pressed`, { val: b.last, ack: true });
            }
            await p(`${ch}.count`, b.count);
        }
        for (const d of Array.isArray(s.klipper) ? s.klipper : []) {
            const key = this.cleanId(String(d.name || '').toLowerCase());
            if (!key) {
                continue;
            }
            const ch = `printers.${key}`;
            await this.ensureChannel(ch, d.name, PRINTER_OBJECTS);
            await p(`${ch}.reachable`, !!d.reachable);
            await p(`${ch}.error`, d.error || '');
            await p(`${ch}.printing`, d.state === 'printing');
            for (const [f, id] of Object.entries(PRINTER_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${ch}.${id}`, d[f]);
                }
            }
            if (d.state !== 'printing' && d.state !== 'paused') {
                await p(`${ch}.remain`, '');
            }
        }
        for (const d of Array.isArray(s.slaves) ? s.slaves : []) {
            const key = this.cleanId(d.serial);
            if (!key) {
                continue;
            }
            const ch = `slaves.${key}`;
            this.slaveSerial.set(key, String(d.serial));
            await this.ensureChannel(ch, d.name || d.serial, SLAVE_OBJECTS);
            for (const [f, id] of Object.entries(SLAVE_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${ch}.${id}`, d[f]);
                }
            }
        }
    }

    /**
     * @param {any} s Name vom Display
     * @returns {string} gueltige Objekt-ID
     */
    cleanId(s) {
        return String(s || '')
            .replace(this.FORBIDDEN_CHARS, '_')
            .replace(/[.\s]+/g, '_');
    }

    // ------------------------------------------------------------------ Werte -> Display

    /**
     * Wert eines Datenpunkts an seine Dienste schicken
     *
     * @param {string} id Datenpunkt
     * @param {ioBroker.State|null|undefined} state Zustand
     */
    async pushValue(id, state) {
        const list = this.svcMap.get(id);
        if (!list || !this.client || !state) {
            return;
        }
        for (const { key, mode } of list) {
            const body = toPayload(state.val, mode);
            if (body === null) {
                this.log.debug(
                    `${id}: Wert ${JSON.stringify(state.val)} passt nicht zu Modus "${mode}" - nicht gesendet`,
                );
                continue;
            }
            try {
                const r = await this.client.sendService(key, body);
                if (r && r.msg && !this.warnedKeys.has(key)) {
                    this.warnedKeys.add(key);
                    this.log.warn(`Dienst "${key}": ${r.msg}`);
                }
            } catch (e) {
                this.log.debug(`Dienst "${key}" <- ${id}: ${e.message}`);
            }
        }
    }

    /** alle zugeordneten Datenpunkte (erneut) senden */
    async pushAll() {
        if (!this.client || this.stopped) {
            return;
        }
        for (const id of this.svcMap.keys()) {
            try {
                const state = await this.getForeignStateAsync(id);
                if (state) {
                    await this.pushValue(id, state);
                } else {
                    this.log.debug(`${id}: (noch) kein Wert`);
                }
            } catch (e) {
                this.log.debug(`${id}: ${e.message}`);
            }
        }
    }

    // ------------------------------------------------------------------ Befehle

    /**
     * @param {string} id Datenpunkt
     * @param {ioBroker.State|null|undefined} state Zustand
     */
    async onStateChange(id, state) {
        if (!state) {
            return;
        }
        if (!id.startsWith(`${this.namespace}.`)) {
            await this.pushValue(id, state);
            return;
        }
        if (state.ack) {
            return;
        }
        const rel = id.slice(this.namespace.length + 1);
        try {
            const ackVal = await this.command(rel, state.val);
            if (ackVal !== undefined) {
                await this.setState(rel, { val: ackVal, ack: true });
            }
        } catch (e) {
            const msg = /** @type {Error} */ (e).message;
            this.log.warn(`${rel} = ${JSON.stringify(state.val)}: ${msg}`);
            await this.setStateAsync('info.lastError', `${rel}: ${msg}`, true);
        }
        // Anzeige gleich wieder abholen, damit die Datenpunkte stimmen
        if (rel !== 'control.refresh' && !rel.startsWith('matrix.')) {
            this.pollSoon(300);
        }
    }

    /**
     * Was ein erfolgreicher Befehl geaendert hat, sofort merken - die naechste
     * Abfrage kommt erst gleich, und Folgebefehle (Ein nach Aus, Blinken) brauchen
     * den neuen Stand schon vorher.
     *
     * @param {Record<string, any>} patch geaenderte Felder wie in /api/status
     */
    remember(patch) {
        this.last = { ...(this.last || {}), ...patch };
        if (patch.mode && patch.mode !== 'off') {
            this.lastMode = patch.mode;
        }
    }

    /**
     * Befehl ausfuehren.
     *
     * @param {string} rel Datenpunkt relativ zur Instanz
     * @param {any} val geschriebener Wert
     * @returns {Promise<any>} Wert zum Bestaetigen (undefined = nicht bestaetigen)
     */
    async command(rel, val) {
        const bool = v => v === true || v === 1 || v === 'true' || v === '1' || v === 'on';
        if (rel.startsWith('matrix.')) {
            return this.matrixCommand(rel, val, bool);
        }
        const c = this.client;
        if (!c) {
            throw new Error('keine Verbindung eingerichtet');
        }
        switch (rel) {
            case 'display.power': {
                const on = bool(val);
                const mode = on ? this.lastMode || 'auto' : 'off';
                await c.cmd({ mode });
                this.remember({ mode });
                return on;
            }
            case 'display.mode': {
                const mode = String(val || '').toLowerCase();
                if (!MODES[mode]) {
                    throw new Error(`unbekannter Modus (erlaubt: ${Object.keys(MODES).join(', ')})`);
                }
                await c.cmd({ mode });
                this.remember({ mode });
                return mode;
            }
            case 'display.brightness': {
                const n = Math.round(Number(val));
                if (!Number.isFinite(n)) {
                    throw new Error('Zahl 0..15 erwartet');
                }
                const b = Math.min(15, Math.max(0, n));
                await c.cmd({ brightness: b });
                this.remember({ brightness: b, bright_auto: false });
                return b;
            }
            case 'display.brightnessAuto': {
                if (bool(val)) {
                    await c.cmd({ brightness: -1 });
                } else {
                    const cur = this.last && typeof this.last.brightness === 'number' ? this.last.brightness : 8;
                    await c.cmd({ brightness: cur });
                }
                return bool(val);
            }
            case 'display.servicesOn':
                await c.cmd({ services_on: bool(val) });
                return bool(val);
            case 'display.textOn':
                await c.cmd({ text_on: bool(val) });
                return bool(val);
            case 'display.rssOn':
                await c.cmd({ rss_on: bool(val) });
                return bool(val);
            case 'display.scrollSpeed': {
                const n = Math.round(Number(val));
                if (!Number.isFinite(n)) {
                    throw new Error(`Zahl ${SCROLL_MIN}..${SCROLL_MAX} erwartet (ms pro Pixel)`);
                }
                const v = Math.min(SCROLL_MAX, Math.max(SCROLL_MIN, n));
                await c.cmd({ scroll_ms: v });
                this.remember({ scroll_ms: v });
                return v;
            }
            case 'text.ticker': {
                const t = val === null || val === undefined ? '' : String(val);
                if (t.trim()) {
                    await c.text({ text: t });
                }
                return t;
            }
            case 'text.prio': {
                const t = val === null || val === undefined ? '' : String(val);
                if (t.trim()) {
                    const blink = await this.getStateAsync('text.prioBlink');
                    await c.text({ text: t, prio: true, blink: !!(blink && blink.val) });
                    this.remember({ prio: t, prio_blink: !!(blink && blink.val) });
                } else {
                    await c.cmd({ prio_clear: true });
                    this.remember({ prio: '', prio_blink: false });
                }
                return t;
            }
            case 'text.prioBlink': {
                const b = bool(val);
                // laeuft gerade ein Prioritaetstext, gleich mit der neuen Einstellung zeigen
                if (this.last && this.last.prio) {
                    await c.text({ text: this.last.prio, prio: true, blink: b });
                    this.remember({ prio_blink: b });
                }
                return b;
            }
            case 'text.clear':
                await c.cmd({ clear: true });
                return true;
            case 'alerts.ack':
                await c.beep({ ack: true });
                return true;
            case 'alerts.beep': {
                const name = String(val || '').toLowerCase();
                if (!BEEPS[name]) {
                    throw new Error(`unbekannter Ton (erlaubt: ${Object.keys(BEEPS).join(', ')})`);
                }
                const r = await c.beep({ play: name });
                if (r && r.msg) {
                    this.log.debug(`Ton ${name}: ${r.msg}`);
                }
                return name;
            }
            case 'alerts.melody': {
                const t = val === null || val === undefined ? '' : String(val).trim();
                if (t) {
                    await c.beep({ rtttl: t });
                }
                return t;
            }
            case 'timer.name':
                return val === null || val === undefined ? '' : String(val);
            case 'timer.start': {
                if (val === null || val === undefined || String(val).trim() === '') {
                    return undefined;
                }
                const nm = await this.getStateAsync('timer.name');
                const name = nm && nm.val ? String(nm.val) : '';
                const body = typeof val === 'number' ? { min: val, name } : { time: String(val).trim(), name };
                await c.timer(body);
                return typeof val === 'number' ? String(val) : String(val).trim();
            }
            case 'timer.stop':
                await c.timer({ action: 'stop' });
                return true;
            case 'timer.ack':
                await c.timer({ action: 'ack' });
                return true;
            case 'waste.ack':
                await c.waste({ action: 'ack' });
                return true;
            case 'control.refresh':
                await this.poll();
                return true;
            case 'control.updateCheck':
                await c.online({ action: 'check' });
                return true;
            case 'control.updateInstall': {
                const r = await c.online({ action: 'install' });
                this.log.info(`Firmware-Update: ${(r && r.msg) || 'gestartet'}`);
                return true;
            }
            case 'control.reboot':
                this.log.info('Display wird neu gestartet');
                await c.reboot();
                return true;
            default: {
                const m = /^slaves\.([^.]+)\.prio$/.exec(rel);
                if (m) {
                    // eigener Prio-Text nur fuer diesen Slave
                    const serial = this.slaveSerial.get(m[1]) || m[1];
                    const t = val === null || val === undefined ? '' : String(val);
                    if (t.trim()) {
                        const blink = await this.getStateAsync('text.prioBlink');
                        await c.text({ text: t, prio: true, blink: !!(blink && blink.val), zone: serial });
                    } else {
                        await c.cmd({ prio_clear: serial });
                    }
                    return t;
                }
                this.log.debug(`${rel} ist nicht beschreibbar`);
                return undefined;
            }
        }
    }

    // ------------------------------------------------------------------ Admin-Oberflaeche

    /**
     * @param {ioBroker.Message} obj Nachricht
     */
    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }
        const reply = data => obj.callback && this.sendTo(obj.from, obj.command, data, obj.callback);
        this.log.debug(`Nachricht "${obj.command}" von ${obj.from}`); // Inhalt nicht loggen: enthaelt evtl. den Schluessel
        const msg = /** @type {any} */ (obj.message) || {};
        try {
            switch (obj.command) {
                case 'discover': {
                    const found = await discover(2500);
                    const opts = found.map(f => ({
                        value: f.ip || `${f.host}.local`,
                        label: `${f.host || f.name}${f.ip ? ` (${f.ip})` : ''}${f.version ? ` - Firmware ${f.version}` : ''}`,
                        noTranslation: true,
                    }));
                    // aktuellen Wert immer anbieten, damit er im Feld stehen bleibt
                    if (this.cfg.host && !opts.some(o => o.value === this.cfg.host)) {
                        opts.unshift({ value: this.cfg.host, label: this.cfg.host, noTranslation: true });
                    }
                    reply(opts);
                    break;
                }
                case 'test': {
                    const c = new DisplayClient({
                        host: msg.host || this.cfg.host,
                        apiKey: msg.apiKey !== undefined ? msg.apiKey : this.cfg.apiKey,
                        user: msg.user !== undefined ? msg.user : this.cfg.user,
                        password: msg.password !== undefined ? msg.password : this.cfg.password,
                        timeout: 5000,
                        resolve: this.resolver,
                    });
                    try {
                        const s = await c.status();
                        if (!s || s.device !== 'statusdisplay') {
                            reply({ error: 'Antwort ist nicht von einem Statusdisplay (Firmware ab 3.16 noetig)' });
                        } else {
                            const n = Array.isArray(s.services) ? s.services.length : 0;
                            reply({
                                result: `OK: ${s.host} (${s.ip}), Firmware ${s.version}, ${s.role}, ${n} Dienst(e)`,
                            });
                        }
                    } catch (e) {
                        reply({ error: e.message });
                    }
                    break;
                }
                case 'serviceList': {
                    // Hinweis ueber der Tabelle: welche Dienste gibt es am Display?
                    const s = this.last || (this.client ? await this.client.status().catch(() => null) : null);
                    if (s && Array.isArray(s.services)) {
                        const keys = s.services.map(x => x.key);
                        reply({
                            text: keys.length
                                ? `Dienste am Display: ${keys.join(', ')}`
                                : 'Am Display ist noch kein Dienst angelegt.',
                        });
                    } else {
                        reply({
                            text: 'Dienste am Display: (noch keine Verbindung - Adresse speichern, dann diese Seite neu öffnen)',
                        });
                    }
                    break;
                }
                default:
                    reply({ error: `unbekannter Befehl ${obj.command}` });
            }
        } catch (e) {
            this.log.warn(`${obj.command}: ${e.message}`);
            reply({ error: e.message });
        }
    }

    /**
     * @param {() => void} callback fertig
     */
    onUnload(callback) {
        try {
            this.stopped = true;
            if (this.pollTimer) {
                this.clearTimeout(this.pollTimer);
            }
            if (this.resendTimer) {
                this.clearInterval(this.resendTimer);
            }
            if (this.client) {
                this.client.close();
            }
            if (this.mx) {
                this.mx.close();
            }
            this.setState('info.connection', false, true);
            callback();
        } catch {
            callback();
        }
    }
}

if (require.main !== module) {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Optionen
     */
    module.exports = options => new Statusdisplay(options);
} else {
    new Statusdisplay();
}
