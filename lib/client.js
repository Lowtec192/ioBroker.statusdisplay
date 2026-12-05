'use strict';

/**
 * Kleiner REST-Client fuer das Statusdisplay.
 *
 * Der Webserver auf dem ESP32 bearbeitet eine Anfrage nach der anderen. Darum
 * laufen hier alle Anfragen nacheinander durch eine Warteschlange; Dienstwerte
 * fuer denselben Namen, die noch warten, werden zusammengefasst (nur der
 * neueste Wert geht raus).
 */

/** Fehler vom oder beim Zugriff auf das Display */
class DisplayError extends Error {
    /**
     * @param {string} message Meldung
     * @param {{status?: number, code?: string}} [info] HTTP-Status / Fehlerart
     */
    constructor(message, info) {
        super(message);
        this.name = 'DisplayError';
        this.status = info && info.status;
        this.code = info && info.code;
    }
}

/** REST-Client mit Warteschlange */
class DisplayClient {
    /**
     * @param {object} opts Optionen
     * @param {string} opts.host IP oder Name (optional mit :port)
     * @param {string} [opts.apiKey] API-Schluessel (Header X-API-Key)
     * @param {string} [opts.user] Benutzer fuer Basic-Auth (wenn kein Schluessel)
     * @param {string} [opts.password] Passwort fuer Basic-Auth
     * @param {number} [opts.timeout] Zeitlimit je Anfrage in ms
     * @param {(host: string) => Promise<string>} [opts.resolve] Namensaufloesung (.local)
     */
    constructor(opts) {
        this.host = String(opts.host || '')
            .trim()
            .replace(/^https?:\/\//i, '')
            .replace(/\/+$/, '');
        this.apiKey = opts.apiKey || '';
        this.user = opts.user || '';
        this.password = opts.password || '';
        this.timeout = opts.timeout || 5000;
        this.resolve = opts.resolve;
        /** @type {Promise<any>} */
        this.chain = Promise.resolve();
        /** wartende Dienstwerte */
        /** @type {Map<string, {body: string, promise?: Promise<any>}>} wartende Dienstwerte */
        this.pendingSvc = new Map();
        this.closed = false;
        this.queued = 0;
    }

    /** keine weiteren Anfragen mehr */
    close() {
        this.closed = true;
    }

    /**
     * Anfrage in die Warteschlange stellen.
     *
     * @param {string} method GET / POST
     * @param {string} path z.B. /api/status
     * @param {any} [body] Objekt (JSON) oder String (text/plain)
     * @returns {Promise<any>} Antwort (JSON oder Text)
     */
    request(method, path, body) {
        this.queued++;
        const run = () => {
            this.queued--;
            return this._send(method, path, body);
        };
        const p = this.chain.then(run, run);
        this.chain = p.catch(() => undefined);
        return p;
    }

    /**
     * Dienstwert senden. Wartet fuer denselben Namen schon ein Wert, wird nur
     * dieser ersetzt (kein Stau, wenn sich ein Datenpunkt schnell aendert).
     *
     * @param {string} key Dienstname auf dem Display
     * @param {string} body Wert
     * @returns {Promise<any>} Antwort
     */
    sendService(key, body) {
        const waiting = this.pendingSvc.get(key);
        if (waiting) {
            waiting.body = body;
            return /** @type {Promise<any>} */ (waiting.promise);
        }
        /** @type {{body: string, promise?: Promise<any>}} */
        const slot = { body };
        slot.promise = this.request('POST', `/api/svc/${encodeURIComponent(key)}`, {
            toString: () => {
                // erst beim Senden lesen: so geht der neueste Wert raus
                this.pendingSvc.delete(key);
                return slot.body;
            },
            lazy: true,
        });
        this.pendingSvc.set(key, slot);
        return slot.promise;
    }

    /** @returns {Promise<any>} GET /api/status */
    status() {
        return this.request('GET', '/api/status');
    }

    /**
     * @param {object} cmd z.B. {mode:"off"} / {brightness:5} / {clear:true}
     */
    cmd(cmd) {
        return this.request('POST', '/api/cmd', cmd);
    }

    /**
     * @param {object} t {text, prio?, blink?}
     */
    text(t) {
        return this.request('POST', '/api/text', t);
    }

    /**
     * @param {object} b {ack:true} / {play:"alarm"}
     */
    beep(b) {
        return this.request('POST', '/api/beep', b);
    }

    /**
     * Online-Update (Firmware 3.23+)
     *
     * @param {object} b {action:"check"} / {action:"install"}
     */
    online(b) {
        return this.request('POST', '/api/online', b);
    }

    /**
     * Kurzzeit-Timer (Firmware 3.30+)
     *
     * @param {object} b {min:10,name:"Tee"} / {time:"4:30"} / {action:"stop"|"ack"}
     */
    timer(b) {
        return this.request('POST', '/api/timer', b);
    }

    /**
     * Muellabfuhr (Firmware 3.30+)
     *
     * @param {object} b {action:"ack"|"refresh"}
     */
    waste(b) {
        return this.request('POST', '/api/waste', b);
    }

    /** @returns {Promise<any>} Neustart */
    reboot() {
        return this.request('POST', '/api/reboot', {});
    }

    /** @returns {Promise<string>} http://<ip> */
    async _base() {
        if (!this.host) {
            throw new DisplayError('Keine Adresse eingestellt', { code: 'NOHOST' });
        }
        let host = this.host;
        if (this.resolve) {
            host = await this.resolve(host);
        }
        return `http://${host}`;
    }

    /**
     * Anfrage senden (ohne Warteschlange)
     *
     * @param {string} method GET / POST
     * @param {string} path Pfad
     * @param {any} [body] Inhalt
     * @returns {Promise<any>} Antwort
     */
    async _send(method, path, body) {
        if (this.closed) {
            throw new DisplayError('beendet', { code: 'CLOSED' });
        }
        const url = (await this._base()) + path;
        /** @type {Record<string, string>} */
        const headers = { Accept: 'application/json' };
        if (this.apiKey) {
            headers['X-API-Key'] = this.apiKey;
        } else if (this.user || this.password) {
            headers.Authorization = `Basic ${Buffer.from(`${this.user}:${this.password}`).toString('base64')}`;
        }
        /** @type {string|undefined} */
        let payload;
        if (body !== undefined && body !== null) {
            if (body.lazy) {
                payload = String(body);
                headers['Content-Type'] = 'text/plain';
            } else if (typeof body === 'string') {
                payload = body;
                headers['Content-Type'] = 'text/plain';
            } else {
                payload = JSON.stringify(body);
                headers['Content-Type'] = 'application/json';
            }
        }
        let res;
        try {
            res = await fetch(url, {
                method,
                headers,
                body: method === 'GET' ? undefined : payload,
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (e) {
            const err = /** @type {any} */ (e);
            const cause = err && err.cause;
            if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
                throw new DisplayError(`keine Antwort nach ${Math.round(this.timeout / 1000)} s`, { code: 'TIMEOUT' });
            }
            const code = (cause && cause.code) || (err && err.code) || 'NET';
            const msg = (cause && cause.message) || (err && err.message) || String(e);
            throw new DisplayError(`nicht erreichbar (${msg})`, { code });
        }
        const text = await res.text();
        /** @type {any} */
        let data = text;
        if ((res.headers.get('content-type') || '').includes('json') && text) {
            try {
                data = JSON.parse(text);
            } catch {
                throw new DisplayError('ungueltige Antwort (kein JSON)', { status: res.status, code: 'BADJSON' });
            }
        }
        if (res.status === 401 || res.status === 403) {
            throw new DisplayError(
                this.apiKey
                    ? 'Zugriff verweigert - API-Schluessel pruefen'
                    : 'Zugriff verweigert - Anmeldung am Display ist an: API-Schluessel eintragen',
                { status: res.status, code: 'AUTH' },
            );
        }
        if (res.status === 404) {
            throw new DisplayError(`${path} gibt es auf dem Display nicht - Firmware zu alt?`, {
                status: 404,
                code: 'NOTFOUND',
            });
        }
        if (!res.ok || (data && typeof data === 'object' && data.ok === false)) {
            const m = data && typeof data === 'object' && data.msg ? data.msg : `HTTP ${res.status}`;
            throw new DisplayError(String(m), { status: res.status, code: 'REJECTED' });
        }
        return data;
    }
}

module.exports = { DisplayClient, DisplayError };
