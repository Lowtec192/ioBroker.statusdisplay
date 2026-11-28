'use strict';

const { expect } = require('chai');
const { EventEmitter } = require('node:events');
const { discover, makeResolver, parseTxt, queryA } = require('./mdns');

/** Ersatz fuer multicast-dns: antwortet auf Anfragen mit vorbereiteten Paketen */
function fakeMdns(responses) {
    return () => {
        const e = new EventEmitter();
        e.query = q => {
            e.queries = (e.queries || 0) + 1;
            setTimeout(() => {
                for (const r of responses(q)) {
                    e.emit('response', r);
                }
            }, 10);
        };
        e.destroy = () => undefined;
        return e;
    };
}

describe('mdns', () => {
    it('parseTxt', () => {
        expect(parseTxt([Buffer.from('device=statusdisplay'), Buffer.from('Version=3.16')])).to.deep.equal({
            device: 'statusdisplay',
            version: '3.16',
        });
        expect(parseTxt(undefined)).to.deep.equal({});
    });

    it('discover findet nur Statusdisplays', async () => {
        const f = fakeMdns(() => [
            {
                answers: [
                    { name: '_http._tcp.local', type: 'PTR', data: 'statusdisplay._http._tcp.local' },
                    { name: '_http._tcp.local', type: 'PTR', data: 'drucker._http._tcp.local' },
                ],
                additionals: [
                    { name: 'statusdisplay._http._tcp.local', type: 'SRV', data: { target: 'flur-display.local', port: 80 } },
                    { name: 'statusdisplay._http._tcp.local', type: 'TXT', data: [Buffer.from('device=statusdisplay'), Buffer.from('version=3.16')] },
                    { name: 'flur-display.local', type: 'A', data: '192.168.1.50' },
                    { name: 'drucker._http._tcp.local', type: 'SRV', data: { target: 'drucker.local', port: 80 } },
                    { name: 'drucker.local', type: 'A', data: '192.168.1.9' },
                ],
            },
            // Altes Display ohne TXT, aber mit typischem Namen
            {
                answers: [{ name: '_http._tcp.local', type: 'PTR', data: 'statusdisplay-2._http._tcp.local' }],
                additionals: [
                    { name: 'statusdisplay-2._http._tcp.local', type: 'SRV', data: { target: 'statusdisplay-2.local', port: 80 } },
                ],
            },
        ]);
        const found = await discover(150, f);
        expect(found).to.deep.equal([
            { name: 'statusdisplay', host: 'flur-display', ip: '192.168.1.50', version: '3.16' },
            { name: 'statusdisplay-2', host: 'statusdisplay-2', ip: '', version: '' },
        ]);
    });

    it('queryA', async () => {
        const f = fakeMdns(q =>
            q.questions[0].name === 'statusdisplay.local' ? [{ answers: [{ name: 'statusdisplay.local', type: 'A', data: '10.0.0.7' }] }] : [],
        );
        expect(await queryA('StatusDisplay.local', 200, f)).to.equal('10.0.0.7');
        expect(await queryA('anders.local', 100, f)).to.equal('');
    });

    it('Resolver: IP durch, .local per mDNS mit Merken', async () => {
        let mdnsCalls = 0;
        const r = makeResolver({
            lookup: async () => '',
            mdns: async h => {
                mdnsCalls++;
                return h === 'statusdisplay.local' ? '10.0.0.7' : '';
            },
        });
        expect(await r('192.168.1.5')).to.equal('192.168.1.5');
        expect(await r('192.168.1.5:8080')).to.equal('192.168.1.5:8080');
        expect(await r('display.fritz.box')).to.equal('display.fritz.box');
        expect(await r('statusdisplay.local')).to.equal('10.0.0.7');
        expect(await r('statusdisplay.local:81')).to.equal('10.0.0.7:81');
        expect(mdnsCalls).to.equal(1);
        const e = await r('weg.local').catch(x => x);
        expect(e.code).to.equal('MDNS');
    });
});
