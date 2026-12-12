'use strict';

const { expect } = require('chai');
const dgram = require('node:dgram');
const { MatrixSync, startPacket } = require('./matrix');

/** freien UDP-Port holen @returns {Promise<number>} */
function freePort() {
    return new Promise(resolve => {
        const s = dgram.createSocket('udp4');
        s.bind(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
        });
    });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

describe('MatrixSync', () => {
    it('Startpaket nach Protokoll', () => {
        const p = startPacket({ dur: 30, spd: 999, dens: 0, col: 'gruen', txt: 'Ü'.repeat(40), grp: 'rack', src: 'iob', net: 'test', now: 1000 });
        expect(p).to.include({ p: 'mx', v: 1, cmd: 'start', t0: 1500, dur: 30, spd: 400, dens: 1, col: '#00ff41', grp: 'rack', src: 'iob', net: 'test' });
        expect(p.id).to.match(/^[0-9a-f]{8}$/);
        expect(p.seed).to.be.within(0, 0xffffffff);
        expect(Buffer.byteLength(p.txt)).to.be.at.most(32);
        expect(Buffer.byteLength(JSON.stringify(p))).to.be.at.most(512);
    });

    it('Empfang: start/stop, Wiederholungen, fremde id, Netzname', () => {
        const m = new MatrixSync({ net: '' });
        const ev = [];
        m.on('start', p => ev.push(`start ${p.id}`));
        m.on('stop', p => ev.push(`stop ${p.id}`));
        const pkt = o => Buffer.from(JSON.stringify({ p: 'mx', v: 1, ...o }));
        const st = pkt({ cmd: 'start', id: 'aaaa0001', t0: Date.now(), dur: 0 });
        m.handle(st, '1.2.3.4');
        m.handle(st, '1.2.3.4');
        m.handle(pkt({ cmd: 'stop', id: 'bbbbbbbb' }), '1.2.3.4');
        m.handle(pkt({ cmd: 'start', net: 'test', id: 'cccc0001', t0: Date.now() }), '1.2.3.4');
        m.handle(pkt({ cmd: 'start', id: 'dddd0001', t0: Date.now() - 20000, dur: 10 }), '1.2.3.4');
        m.handle(Buffer.from('{"p":"xx","v":1,"cmd":"start","id":"eeee0001"}'), '1.2.3.4');
        expect(ev).to.deep.equal(['start aaaa0001']);
        m.handle(pkt({ cmd: 'stop', id: 'aaaa0001' }), '1.2.3.4');
        m.handle(pkt({ cmd: 'stop', id: 'aaaa0001' }), '1.2.3.4');
        expect(ev).to.deep.equal(['start aaaa0001', 'stop aaaa0001']);
        expect(m.run).to.equal(null);
    });

    it('Dauer abgelaufen -> end', async () => {
        const m = new MatrixSync();
        let ended = false;
        m.on('end', () => (ended = true));
        m.handle(Buffer.from(JSON.stringify({ p: 'mx', v: 1, cmd: 'start', id: 'ffff0001', t0: Date.now() - 900, dur: 1 })), '');
        expect(m.run).to.not.equal(null);
        await wait(250);
        expect(ended).to.equal(true);
        expect(m.run).to.equal(null);
    });

    it('sendet dreimal per UDP und verarbeitet das eigene Paket', async () => {
        const target = await freePort();
        const listen = await freePort();
        const rx = dgram.createSocket('udp4');
        const got = [];
        rx.on('message', b => got.push(JSON.parse(b.toString())));
        await new Promise(r => rx.bind(target, '127.0.0.1', () => r()));
        const m = new MatrixSync({ address: '127.0.0.1', port: target, listenPort: listen, src: 'iobroker.test' });
        await m.open();
        const own = [];
        m.on('start', p => own.push(p));
        const p = m.start({ dur: 0, spd: 150 });
        expect(own).to.have.length(1);
        expect(own[0].own).to.equal(true);
        await wait(450);
        expect(got.filter(x => x.cmd === 'start' && x.id === p.id)).to.have.length(3);
        m.stop(500);
        await wait(450);
        const stops = got.filter(x => x.cmd === 'stop');
        expect(stops).to.have.length(3);
        expect(stops[0]).to.include({ id: p.id, fade: 500 });
        // zurueckkommendes eigenes Paket (Loopback) wird nicht noch einmal gemeldet
        const sock = dgram.createSocket('udp4');
        await new Promise(r => sock.send(JSON.stringify(p), listen, '127.0.0.1', () => r()));
        await wait(100);
        expect(own).to.have.length(1);
        sock.close();
        m.close();
        rx.close();
    });
});
