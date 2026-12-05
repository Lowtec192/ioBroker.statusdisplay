'use strict';

/**
 * Nachbildung der REST-API des Statusdisplays (Firmware 3.31) fuer Tests.
 * Verhalten wie Web.cpp: X-API-Key / Basic-Auth, {"ok":false,"msg":..} mit HTTP 400.
 */
const http = require('node:http');

function createMockDisplay(opts = {}) {
    const st = {
        device: 'statusdisplay',
        version: '3.16',
        build: '28.11.2026 08:00',
        host: 'statusdisplay',
        ip: '127.0.0.1',
        rssi: -55,
        uptime: 1234,
        heap: 150000,
        heap_block: 90000,
        role: 'master',
        serial: 'A1B2C3',
        board: 'XIAO ESP32-C6',
        load: 8.5,
        fps: 25,
        scroll_ms: 30,
        fw_latest: '3.30',
        mode: 'auto',
        screen: 'clock',
        brightness: 6,
        bright_auto: true,
        on: true,
        sched_off: false,
        sched_rule: -1,
        page: 1,
        prio: '',
        prio_blink: false,
        ticker: '',
        services_on: true,
        text_on: true,
        rss_on: false,
        services: [
            { key: 'server', label: '--', s: '', stale: true },
            { key: 'temp', label: '--', s: '', stale: true },
        ],
        faults_pending: true,
        faults: [{ key: 'svc:server', text: 'server: Fehler', alarm: false }],
        alarm: '',
        sensors: [{ serial: 'D4E5F6', name: 'Rack', chip: 'BME680', temp: 23.4, hum: 41, press: 1002.3, gas: 120.5, age: 3, alarm: false, warm: true }],
        weather: {
            place: 'Chemnitz',
            temp: 3.4,
            feels: -0.6,
            hum: 87,
            wind: 14.8,
            gust: 33.1,
            code: 61,
            text: 'leichter Regen',
            icon: 'rain',
            max: 4.6,
            min: -1.2,
            rain_prob: 80,
            rain_mm: 3.2,
            today_text: 'Regen',
            sunrise: '07:51',
            sunset: '15:56',
        },
        waste: { reminder: 'Morgen: Gelbe Tonne', next: 'Gelbe Tonne', next_date: '2026-12-06', days: 1, when: 'morgen' },
        buttons: [{ n: 1, name: 'Flur', count: 0 }],
        klipper: [
            {
                name: 'AM8 Heavy',
                reachable: true,
                state: 'printing',
                state_text: 'druckt',
                file: 'halter.gcode',
                progress: 25,
                remain: '1:00 h',
                nozzle: 214.6,
                nozzle_target: 215,
                bed: 60,
                bed_target: 60,
                layer: 12,
                layers: 80,
            },
        ],
        slaves: [{ serial: 'B7C8D9', name: 'Flur', online: true, paired: true, modules: 8, rssi: -60, fw: '3.18', outdated: false, led: 'g', prio: '' }],
    };
    const log = [];
    const svcValues = {};
    let beeps = [];
    const online = [];
    const cfg = { apiKey: opts.apiKey || '', user: opts.user || '', pass: opts.pass || '' };

    const reply = (res, code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
    };
    const ok = (res, msg) => reply(res, 200, msg ? { ok: true, msg } : { ok: true });
    const bad = (res, msg) => reply(res, 400, { ok: false, msg });

    const authOk = req => {
        if (!cfg.apiKey && !cfg.pass) {
            return true;
        }
        if (cfg.apiKey && req.headers['x-api-key'] === cfg.apiKey) {
            return true;
        }
        const a = req.headers.authorization || '';
        if (cfg.pass && a === `Basic ${Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')}`) {
            return true;
        }
        return false;
    };

    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
            const url = new URL(req.url, 'http://x');
            log.push({ method: req.method, path: url.pathname, body, type: req.headers['content-type'] || '' });
            if (server.down) {
                req.socket.destroy();
                return;
            }
            if (!authOk(req)) {
                res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Statusdisplay"', 'Content-Type': 'text/plain' });
                res.end('401');
                return;
            }
            let j = {};
            if (body && body.startsWith('{')) {
                try {
                    j = JSON.parse(body);
                } catch {
                    return bad(res, 'kein JSON');
                }
            }
            const p = url.pathname;
            if (p === '/api/status' && req.method === 'GET') {
                return reply(res, 200, st);
            }
            if (p === '/api/cmd') {
                if (typeof j.mode === 'string' && ['auto', 'clock', 'overview', 'news', 'off'].includes(j.mode)) {
                    st.mode = j.mode;
                    st.on = j.mode !== 'off';
                }
                if (typeof j.brightness === 'number') {
                    if (j.brightness < 0) {
                        st.bright_auto = true;
                    } else {
                        st.bright_auto = false;
                        st.brightness = j.brightness;
                    }
                }
                if (j.clear) {
                    st.ticker = '';
                }
                if (typeof j.prio_clear === 'string') {
                    const sl = st.slaves.find(s => s.serial === j.prio_clear || s.name === j.prio_clear);
                    if (!sl) {
                        return bad(res, `unbekanntes Display: ${j.prio_clear}`);
                    }
                    sl.prio = '';
                } else if (j.prio_clear) {
                    st.prio = '';
                    st.prio_blink = false;
                }
                if (j.scroll_ms !== undefined) {
                    if (typeof j.scroll_ms !== 'number' || j.scroll_ms < 10 || j.scroll_ms > 120) {
                        return bad(res, 'scroll_ms: 10..120 ms pro Pixel');
                    }
                    st.scroll_ms = j.scroll_ms;
                }
                for (const k of ['services_on', 'text_on', 'rss_on']) {
                    if (typeof j[k] === 'boolean') {
                        st[k] = j[k];
                    }
                }
                return ok(res);
            }
            if (p === '/api/text') {
                if (typeof j.text !== 'string' || (!j.text && !j.prio)) {
                    return bad(res, "Feld 'text' fehlt");
                }
                if (j.zone !== undefined) {
                    const sl = st.slaves.find(s => s.serial === String(j.zone) || s.name === j.zone);
                    if (!j.prio) {
                        return bad(res, "'zone' gibt es nur zusammen mit prio:true");
                    }
                    if (!sl) {
                        return bad(res, `unbekanntes Display: ${j.zone}`);
                    }
                    sl.prio = j.text;
                    sl.prio_blink = !!j.blink;
                    return ok(res);
                }
                if (!j.prio && !st.text_on) {
                    return bad(res, "Lauftexte sind ausgeschaltet (Schalter 'aktiv')");
                }
                if (j.prio) {
                    st.prio = j.text;
                    st.prio_blink = !!j.blink;
                } else {
                    st.ticker = j.text;
                }
                return ok(res);
            }
            if (p === '/api/beep') {
                if (j.ack) {
                    st.faults_pending = false;
                    return ok(res, 'quittiert');
                }
                if (typeof j.rtttl === 'string') {
                    if (!/^[^:]*:[^:]*:.+/.test(j.rtttl)) {
                        return bad(res, 'Melodie: Format Name:d=4,o=5,b=120:c,e,g');
                    }
                    beeps.push(`rtttl:${j.rtttl}`);
                    return ok(res, 'GPIO 16');
                }
                if (typeof j.play === 'string') {
                    beeps.push(j.play);
                    return ok(res, 'GPIO 16');
                }
                return bad(res, 'unbekannt');
            }
            if (p === '/api/timer' && req.method === 'POST') {
                if (j.action === 'stop') {
                    delete st.timer;
                    return ok(res);
                }
                if (j.action === 'ack') {
                    if (st.timer) {
                        st.timer.ringing = false;
                    }
                    return ok(res);
                }
                let sec = -1;
                if (typeof j.min === 'number') {
                    sec = Math.round(j.min * 60);
                } else if (typeof j.time === 'string') {
                    const m = /^(\d+)(s|m|h)?$/.exec(j.time.trim());
                    if (m) {
                        sec = +m[1] * (m[2] === 's' ? 1 : m[2] === 'h' ? 3600 : 60);
                    }
                }
                if (sec < 1) {
                    return bad(res, 'Dauer unlesbar (Beispiele: 10, 90s, 5m, 1h, 4:30)');
                }
                st.timer = { running: true, ringing: false, left: sec, duration: sec, name: j.name || '' };
                return ok(res);
            }
            if (p === '/api/waste' && req.method === 'POST') {
                if (j.action === 'ack') {
                    st.waste.reminder = '';
                    return ok(res);
                }
                return ok(res);
            }
            if (p === '/api/online' && req.method === 'POST') {
                online.push(j.action || '');
                if (j.action === 'check') {
                    return ok(res, 'wird geprueft');
                }
                if (j.action === 'install') {
                    return ok(res, `Update auf ${st.fw_latest} startet - das Geraet startet danach neu`);
                }
                return bad(res, 'action: check / install');
            }
            if (p === '/api/reboot') {
                return ok(res);
            }
            if (p.startsWith('/api/svc/')) {
                const key = decodeURIComponent(p.slice(9));
                svcValues[key] = body;
                const sv = st.services.find(s => s.key === key);
                if (!sv) {
                    return ok(res, 'empfangen, aber kein Dienst mit diesem Namen (siehe Einstellungen -> Empfangene Werte)');
                }
                sv.stale = false;
                if (/^-?\d+(\.\d+)?$/.test(body)) {
                    sv.v = parseFloat(body);
                    sv.label = body;
                    sv.s = '';
                } else if (['ok', 'warn', 'err'].includes(body)) {
                    sv.s = body;
                    sv.label = body;
                    delete sv.v;
                } else {
                    sv.label = body.startsWith('{') ? JSON.parse(body).t : body;
                    sv.s = '';
                    delete sv.v;
                }
                return ok(res);
            }
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('nicht gefunden');
        });
    });
    server.down = false;

    return {
        state: st,
        log,
        svcValues,
        get beeps() {
            return beeps;
        },
        online,
        clearLog() {
            log.length = 0;
            beeps = [];
        },
        setDown(v) {
            server.down = v;
        },
        listen(port = 0) {
            return new Promise(r => server.listen(port, '127.0.0.1', () => r(server.address().port)));
        },
        close() {
            return new Promise(r => {
                server.closeAllConnections && server.closeAllConnections();
                server.close(() => r());
            });
        },
    };
}

module.exports = { createMockDisplay };

// Einzeln starten: node test/lib/mockDisplay.js 8099 [apikey]
if (require.main === module) {
    const m = createMockDisplay({ apiKey: process.argv[3] || '' });
    m.listen(parseInt(process.argv[2] || '8099', 10)).then(p => console.log(`Mock-Display auf http://127.0.0.1:${p}`));
}
