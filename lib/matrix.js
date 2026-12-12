'use strict';

/**
 * Matrix-Sync ("digitaler Regen"), Protokoll Version 1 - siehe docs/matrix-sync.md.
 *
 * Der Adapter sendet start/stop selbst per UDP (je dreimal, 0/150/300 ms) und hoert mit, damit
 * matrix.active auch dann stimmt, wenn ein Geraet den Regen startet oder stoppt.
 */
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GROUP = '239.255.77.1';
const PORT = 7701;

/**
 * Zahl begrenzen.
 *
 * @param {any} v Wert
 * @param {number} min untere Grenze
 * @param {number} max obere Grenze
 * @param {number} def Ersatz, wenn keine Zahl
 * @returns {number} Ergebnis
 */
function clamp(v, min, max, def) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

/**
 * Startpaket bauen.
 *
 * @param {object} o Optionen
 * @param {number} [o.dur] Dauer in s, 0 = bis stop
 * @param {number} [o.spd] Tempo in % (25-400)
 * @param {number} [o.dens] Dichte in % (1-100)
 * @param {string} [o.col] Farbe #rrggbb
 * @param {string} [o.txt] Text (max. 32 Byte)
 * @param {string} [o.grp] Gruppe, * = alle
 * @param {string} [o.src] Absender
 * @param {string} [o.net] Netzname
 * @param {number} [o.now] Zeit (ms, fuer Tests)
 * @returns {Record<string, any>} Paket
 */
function startPacket(o) {
    const p = /** @type {Record<string, any>} */ ({ p: 'mx', v: 1, cmd: 'start' });
    if (o.net) {
        p.net = o.net;
    }
    let txt = String(o.txt || '');
    while (Buffer.byteLength(txt) > 32) {
        txt = txt.slice(0, -1);
    }
    const col = /^#[0-9a-fA-F]{6}$/.test(String(o.col || '')) ? String(o.col) : '#00ff41';
    Object.assign(p, {
        id: crypto.randomBytes(4).toString('hex'),
        t0: (o.now || Date.now()) + 500,
        dur: clamp(o.dur, 0, 86400, 60),
        seed: crypto.randomBytes(4).readUInt32BE(0),
        spd: clamp(o.spd, 25, 400, 100),
        dens: clamp(o.dens, 1, 100, 60),
        col,
        txt,
        grp: String(o.grp || '*'),
        src: String(o.src || 'iobroker'),
    });
    return p;
}

/** Senden und Empfangen von start/stop (Protokoll Version 1) */
class MatrixSync extends EventEmitter {
    /**
     * @param {object} opt Einstellungen
     * @param {string} [opt.address] Ziel (Multicast-Gruppe, Broadcast- oder Einzeladresse)
     * @param {number} [opt.port] Zielport
     * @param {number} [opt.listenPort] Empfangsport (Standard = port)
     * @param {boolean} [opt.broadcast] Broadcast statt Multicast
     * @param {string} [opt.net] Netzname
     * @param {string} [opt.src] eigener Name
     * @param {(msg: string) => void} [opt.log] Debug-Ausgabe
     */
    constructor(opt = {}) {
        super();
        this.broadcast = !!opt.broadcast;
        this.address = opt.address || (this.broadcast ? '255.255.255.255' : GROUP);
        this.port = opt.port || PORT;
        this.listenPort = opt.listenPort || this.port;
        this.net = opt.net || '';
        this.src = opt.src || 'iobroker';
        this.log = opt.log || (() => {});
        /** @type {dgram.Socket | null} */
        this.sock = null;
        /** @type {{id: string, src: string, until: number} | null} laufender Durchlauf */
        this.run = null;
        /** @type {string[]} zuletzt gesehene ids */
        this.seenStart = [];
        /** @type {string[]} */
        this.seenStop = [];
        /** @type {NodeJS.Timeout[]} */
        this.timers = [];
        /** @type {NodeJS.Timeout | null} */
        this.endTimer = null;
    }

    /**
     * Socket oeffnen.
     *
     * @returns {Promise<void>} fertig
     */
    open() {
        return new Promise((resolve, reject) => {
            const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            s.on('error', err => {
                this.log(`UDP-Fehler: ${err.message}`);
                reject(err);
            });
            s.on('message', (buf, rinfo) => this.handle(buf, rinfo.address));
            s.bind(this.listenPort, () => {
                try {
                    if (this.broadcast) {
                        s.setBroadcast(true);
                    } else if (/^2(2[4-9]|3\d)\./.test(this.address)) {
                        s.addMembership(this.address);
                        s.setMulticastTTL(1);
                        s.setMulticastLoopback(true);
                    }
                } catch (e) {
                    this.log(`Multicast/Broadcast: ${/** @type {Error} */ (e).message}`);
                }
                this.sock = s;
                resolve();
            });
        });
    }

    /** Socket und Wiederholungen beenden */
    close() {
        for (const t of this.timers) {
            clearTimeout(t);
        }
        this.timers = [];
        if (this.endTimer) {
            clearTimeout(this.endTimer);
        }
        if (this.sock) {
            try {
                this.sock.close();
            } catch {
                // schon zu
            }
        }
        this.sock = null;
    }

    /**
     * Paket dreimal senden (0/150/300 ms) und selbst verarbeiten.
     *
     * @param {Record<string, any>} p Paket
     */
    send3(p) {
        const buf = Buffer.from(JSON.stringify(p));
        this.handle(buf, '', true);
        for (const ms of [0, 150, 300]) {
            const t = setTimeout(() => {
                this.timers = this.timers.filter(x => x !== t);
                if (this.sock) {
                    this.sock.send(buf, this.port, this.address, err => err && this.log(`Senden: ${err.message}`));
                }
            }, ms);
            this.timers.push(t);
        }
    }

    /**
     * Regen starten.
     *
     * @param {object} o siehe startPacket
     * @returns {Record<string, any>} gesendetes Paket
     */
    start(o) {
        const p = startPacket({ ...o, net: this.net, src: this.src });
        this.send3(p);
        return p;
    }

    /**
     * Regen stoppen (laufenden Durchlauf, sonst alle).
     *
     * @param {number} [fade] Ausblenden in ms
     * @returns {Record<string, any>} gesendetes Paket
     */
    stop(fade = 1000) {
        const p = /** @type {Record<string, any>} */ ({ p: 'mx', v: 1, cmd: 'stop' });
        if (this.net) {
            p.net = this.net;
        }
        p.id = this.run ? this.run.id : '*';
        p.fade = clamp(fade, 0, 10000, 1000);
        this.send3(p);
        return p;
    }

    /**
     * Empfangenes Paket.
     *
     * @param {Buffer} buf Daten
     * @param {string} from Absender-IP ('' = selbst)
     * @param {boolean} [own] eigenes Paket
     */
    handle(buf, from, own = false) {
        if (buf.length > 512) {
            return;
        }
        let p;
        try {
            p = JSON.parse(buf.toString('utf8'));
        } catch {
            return;
        }
        if (!p || p.p !== 'mx' || p.v !== 1 || (p.net || '') !== this.net) {
            return;
        }
        const id = String(p.id || '');
        if (p.cmd === 'hello') {
            this.emit('hello', { ...p, ip: from });
            return;
        }
        if (!id || id.length > 8) {
            return;
        }
        if (p.cmd === 'start') {
            if (this.seenStart.includes(id)) {
                return;
            }
            this.seenStart = [id, ...this.seenStart].slice(0, 8);
            const dur = clamp(p.dur, 0, 86400, 60);
            const t0 = Number(p.t0) || Date.now();
            if (dur && Date.now() - t0 > dur * 1000) {
                return; // schon vorbei
            }
            this.run = { id, src: String(p.src || ''), until: dur ? t0 + dur * 1000 : 0 };
            if (this.endTimer) {
                clearTimeout(this.endTimer);
                this.endTimer = null;
            }
            if (dur) {
                this.endTimer = setTimeout(() => this.end(id), Math.max(0, t0 + dur * 1000 - Date.now()));
            }
            this.emit('start', { ...p, own, ip: from });
        } else if (p.cmd === 'stop') {
            if (id !== '*' && (!this.run || this.run.id !== id)) {
                return;
            }
            if (this.seenStop.includes(id)) {
                return;
            }
            this.seenStop = [id, ...this.seenStop].slice(0, 8);
            if (!this.run) {
                return;
            }
            this.run = null;
            this.emit('stop', { ...p, own, ip: from });
        }
    }

    /** @param {string} id Durchlauf, der zu Ende ist */
    end(id) {
        this.endTimer = null;
        if (this.run && this.run.id === id) {
            this.run = null;
            this.emit('end', { id });
        }
    }
}

module.exports = { MatrixSync, startPacket, GROUP, PORT };
