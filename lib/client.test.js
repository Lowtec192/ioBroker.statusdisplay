'use strict';

const { expect } = require('chai');
const http = require('node:http');
const { DisplayClient } = require('./client');
const { createMockDisplay } = require('../test/lib/mockDisplay');

describe('DisplayClient', () => {
    let mock, port;
    beforeEach(async () => {
        mock = createMockDisplay({ apiKey: 'geheim', user: 'admin', pass: 'pw' });
        port = await mock.listen();
    });
    afterEach(() => mock.close());

    it('Status mit API-Schluessel', async () => {
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'geheim' });
        const s = await c.status();
        expect(s.device).to.equal('statusdisplay');
    });
    it('Basic-Auth ohne Schluessel', async () => {
        const c = new DisplayClient({ host: `http://127.0.0.1:${port}/`, user: 'admin', password: 'pw' });
        expect((await c.status()).version).to.equal('3.16');
    });
    it('falscher Schluessel -> AUTH', async () => {
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'falsch' });
        const e = await c.status().catch(x => x);
        expect(e.code).to.equal('AUTH');
        expect(e.message).to.match(/API-Schluessel pruefen/);
    });
    it('ok:false -> REJECTED mit Meldung des Displays', async () => {
        mock.state.text_on = false;
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'geheim' });
        const e = await c.text({ text: 'x' }).catch(x => x);
        expect(e.code).to.equal('REJECTED');
        expect(e.message).to.match(/ausgeschaltet/);
    });
    it('404 -> Firmware zu alt', async () => {
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'geheim' });
        const e = await c.request('GET', '/api/gibtsnicht').catch(x => x);
        expect(e.code).to.equal('NOTFOUND');
    });
    it('nicht erreichbar / Zeitlimit', async () => {
        const c = new DisplayClient({ host: '127.0.0.1:1', timeout: 1000 });
        const e = await c.status().catch(x => x);
        expect(e.name).to.equal('DisplayError');
        expect(e.message).to.match(/nicht erreichbar/);
        // Server, der nie antwortet
        const hang = http.createServer(() => undefined);
        await new Promise(r => hang.listen(0, '127.0.0.1', () => r(undefined)));
        const hp = /** @type {any} */ (hang.address()).port;
        const c2 = new DisplayClient({ host: `127.0.0.1:${hp}`, timeout: 300 });
        const e2 = await c2.status().catch(x => x);
        expect(e2.code).to.equal('TIMEOUT');
        hang.closeAllConnections();
        hang.close();
    });
    it('Dienstwert als text/plain, Warteschlange fasst gleiche Namen zusammen', async () => {
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'geheim' });
        // erst eine langsame Anfrage, damit die folgenden warten
        const p0 = c.status();
        const p1 = c.sendService('temp', '20');
        const p2 = c.sendService('temp', '21');
        const p3 = c.sendService('temp', '22.5');
        const p4 = c.sendService('server', 'ok');
        await Promise.all([p0, p1, p2, p3, p4]);
        const svc = mock.log.filter(l => l.path.startsWith('/api/svc/'));
        expect(svc.map(l => `${l.path}=${l.body}`)).to.deep.equal(['/api/svc/temp=22.5', '/api/svc/server=ok']);
        expect(svc[0].type).to.equal('text/plain');
        expect(mock.state.services[1].v).to.equal(22.5);
        // nach dem Senden wieder neu einreihen
        await c.sendService('temp', '23');
        expect(mock.svcValues.temp).to.equal('23');
    });
    it('Anfragen laufen nacheinander, Fehler blockieren die Schlange nicht', async () => {
        const c = new DisplayClient({ host: `127.0.0.1:${port}`, apiKey: 'geheim' });
        const r = await Promise.allSettled([c.cmd({ mode: 'off' }), c.request('GET', '/x'), c.cmd({ mode: 'clock' })]);
        expect(r.map(x => x.status)).to.deep.equal(['fulfilled', 'rejected', 'fulfilled']);
        expect(mock.state.mode).to.equal('clock');
    });
    it('Namensaufloesung wird benutzt', async () => {
        const c = new DisplayClient({ host: 'display.local', apiKey: 'geheim', resolve: async () => `127.0.0.1:${port}` });
        expect((await c.status()).serial).to.equal('A1B2C3');
    });
});
