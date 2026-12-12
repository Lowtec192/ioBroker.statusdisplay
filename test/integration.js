'use strict';

const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const { createMockDisplay } = require('./lib/mockDisplay');
const dgram = require('node:dgram');

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Wartet, bis cond() wahr ist (oder bricht nach ms ab)
 *
 * @param {() => Promise<boolean>} cond Bedingung
 * @param {number} ms Zeitlimit
 */
async function until(cond, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (await cond()) {
            return;
        }
        await wait(100);
    }
    throw new Error(`Zeitlimit: ${cond.toString().slice(0, 200)}`);
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('gegen ein nachgebildetes Display', getHarness => {
            let harness, mock, port, udpRx, udpPort, mxListen;
            const udpGot = [];
            const NS = 'statusdisplay.0';
            const get = async id => {
                const s = await harness.states.getStateAsync(`${NS}.${id}`);
                return s && s.val;
            };
            const getS = id => harness.states.getStateAsync(`${NS}.${id}`);
            const set = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(60000);
                mock = createMockDisplay();
                port = await mock.listen();
                // Matrix-Sync: Adapter sendet an udpPort (hier empfangen), hoert auf mxListen
                udpRx = dgram.createSocket('udp4');
                udpRx.on('message', b => udpGot.push(JSON.parse(b.toString())));
                await new Promise(r => udpRx.bind(0, '127.0.0.1', () => r()));
                udpPort = udpRx.address().port;
                mxListen = udpPort + 1;
                harness = getHarness();
                // fremde Datenpunkte, die ans Display gehen sollen
                for (const [id, type] of [
                    ['0_userdata.0.temp', 'number'],
                    ['0_userdata.0.server', 'boolean'],
                    ['0_userdata.0.stoerung', 'boolean'],
                ]) {
                    await harness.objects.setObjectAsync(id, {
                        type: 'state',
                        common: { name: id, type, role: 'state', read: true, write: true },
                        native: {},
                    });
                }
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 21.5, ack: true });
                await harness.states.setStateAsync('0_userdata.0.server', { val: true, ack: true });
                await harness.states.setStateAsync('0_userdata.0.stoerung', { val: true, ack: true });
                await harness.changeAdapterConfig('statusdisplay', {
                    native: {
                        host: `127.0.0.1:${port}`,
                        apiKey: '',
                        user: '',
                        password: '',
                        interval: 2,
                        resend: 3,
                        timeout: 2,
                        matrixEnabled: true,
                        matrixAddress: '127.0.0.1',
                        matrixPort: udpPort,
                        matrixListenPort: mxListen,
                        services: [
                            { enabled: true, state: '0_userdata.0.temp', service: 'temp', mode: 'auto' },
                            { enabled: true, state: '0_userdata.0.server', service: 'server', mode: 'status' },
                            { enabled: true, state: '0_userdata.0.stoerung', service: 'rack', mode: 'invert' },
                            { enabled: false, state: '0_userdata.0.temp', service: 'aus', mode: 'auto' },
                            { enabled: true, state: '0_userdata.0.temp', service: 'un.gueltig', mode: 'auto' },
                        ],
                    },
                });
                await harness.startAdapterAndWait(true);
            });
            after(() => {
                if (mock) {
                    mock.close();
                }
                if (udpRx) {
                    udpRx.close();
                }
            });

            it('liest den Status und legt Datenpunkte an', async function () {
                this.timeout(20000);
                await until(async () => (await get('info.version')) === '3.16');
                expect(await get('info.connection')).to.equal(true);
                expect(await get('info.role')).to.equal('master');
                expect(await get('display.mode')).to.equal('auto');
                expect(await get('display.power')).to.equal(true);
                expect(await get('display.brightness')).to.equal(6);
                expect(await get('alerts.pending')).to.equal(true);
                expect(await get('alerts.count')).to.equal(1);
                expect(await get('alerts.text')).to.equal('server: Fehler');
                expect(JSON.parse(await get('alerts.list'))[0].key).to.equal('svc:server');
                expect(await get('sensors.D4E5F6.temperature')).to.equal(23.4);
                expect(await get('sensors.D4E5F6.smell')).to.equal(false);
                expect(await get('slaves.B7C8D9.led')).to.equal('g');
                expect(await get('slaves.B7C8D9.online')).to.equal(true);
                const o = await harness.objects.getObjectAsync(`${NS}.display.mode`);
                expect(o.common.write).to.equal(true);
                expect(o.common.states.off).to.equal('Aus');
                const s = await getS('display.mode');
                expect(s.ack).to.equal(true);
                expect(await get('info.board')).to.equal('XIAO ESP32-C6');
                expect(await get('info.load')).to.equal(8.5);
                expect(await get('info.updateAvailable')).to.equal(true);
                expect(await get('info.latestVersion')).to.equal('3.30');
                expect(await get('display.scrollSpeed')).to.equal(30);
            });

            it('Klipper-Drucker', async function () {
                this.timeout(20000);
                await until(async () => (await get('printers.am8_heavy.progress')) === 25);
                expect(await get('printers.am8_heavy.state')).to.equal('printing');
                expect(await get('printers.am8_heavy.printing')).to.equal(true);
                expect(await get('printers.am8_heavy.remain')).to.equal('1:00 h');
                expect(await get('printers.am8_heavy.nozzle')).to.equal(214.6);
                expect(await get('printers.am8_heavy.error')).to.equal('');
                const ch = await harness.objects.getObjectAsync(`${NS}.printers.am8_heavy`);
                expect(ch.common.name).to.equal('AM8 Heavy');
                mock.state.klipper[0].state = 'complete';
                mock.state.klipper[0].progress = 100;
                delete mock.state.klipper[0].remain;
                await until(async () => (await get('printers.am8_heavy.printing')) === false);
                expect(await get('printers.am8_heavy.remain')).to.equal('');
            });

            it('Wetter, Muellabfuhr, Timer', async function () {
                this.timeout(20000);
                await until(async () => (await get('weather.temperature')) === 3.4);
                expect(await get('weather.text')).to.equal('leichter Regen');
                expect(await get('weather.rainProbability')).to.equal(80);
                expect(await get('weather.sunset')).to.equal('15:56');
                expect(await get('waste.next')).to.equal('Gelbe Tonne');
                expect(await get('waste.days')).to.equal(1);
                expect(await get('waste.reminderActive')).to.equal(true);
                await set('waste.ack', true);
                await until(async () => (await get('waste.reminderActive')) === false);
                expect(await get('timer.running')).to.equal(false);
                await set('timer.name', 'Tee');
                await until(async () => (await getS('timer.name')).ack === true);
                await set('timer.start', 4);
                await until(async () => (await get('timer.running')) === true);
                expect(await get('timer.remaining')).to.equal(240);
                expect(mock.state.timer.name).to.equal('Tee');
                await set('timer.start', '90s');
                await until(async () => (await get('timer.remaining')) === 90);
                await harness.states.setStateAsync(`${NS}.info.lastError`, { val: '', ack: true });
                await set('timer.start', 'irgendwann');
                await until(async () => /Dauer unlesbar/.test(String(await get('info.lastError'))));
                await set('timer.stop', true);
                await until(async () => (await get('timer.running')) === false);
            });

            it('Matrix-Sync: Start/Stopp senden und von Geraeten uebernehmen', async function () {
                this.timeout(20000);
                await until(async () => (await get('matrix.active')) === false);
                await set('matrix.duration', 0);
                await set('matrix.speed', 150);
                await until(async () => (await getS('matrix.speed')).ack === true);
                await set('matrix.active', true);
                await until(async () => udpGot.filter(p => p.cmd === 'start').length === 3);
                const st = udpGot.find(p => p.cmd === 'start');
                expect(st).to.include({ p: 'mx', v: 1, dur: 0, spd: 150, dens: 60, grp: '*', src: `iobroker.${NS}` });
                expect(st.t0).to.be.within(Date.now() - 3000, Date.now() + 600);
                await until(async () => (await getS('matrix.active')).ack === true && (await get('matrix.active')) === true);
                await set('matrix.active', false);
                await until(async () => udpGot.filter(p => p.cmd === 'stop' && p.id === st.id).length === 3);
                await until(async () => (await getS('matrix.active')).ack === true && (await get('matrix.active')) === false);
                // ein Geraet startet und stoppt
                const tx = dgram.createSocket('udp4');
                const send = o => new Promise(r => tx.send(JSON.stringify({ p: 'mx', v: 1, ...o }), mxListen, '127.0.0.1', () => r()));
                await send({ cmd: 'start', id: 'abcd1234', t0: Date.now(), dur: 0, seed: 1, src: 'bedienteil' });
                await until(async () => (await get('matrix.active')) === true && (await get('matrix.source')) === 'bedienteil');
                await send({ cmd: 'stop', id: 'abcd1234' });
                await until(async () => (await get('matrix.active')) === false);
                tx.close();
            });

            it('Taster', async function () {
                this.timeout(20000);
                await until(async () => (await get('buttons.b1.name')) === 'Flur');
                const before = await getS('buttons.b1.pressed');
                expect(before ? before.val : null).to.not.equal('long');
                mock.state.buttons[0].count = 1;
                mock.state.buttons[0].last = 'long';
                await until(async () => (await get('buttons.b1.pressed')) === 'long');
                const t1 = (await getS('buttons.b1.pressed')).ts;
                mock.state.buttons[0].count = 2;
                await until(async () => (await getS('buttons.b1.pressed')).ts > t1);
                expect(await get('buttons.b1.count')).to.equal(2);
            });

            it('Lauftext-Tempo, Melodie, Firmware-Update', async function () {
                this.timeout(20000);
                await set('display.scrollSpeed', 5);
                await until(async () => mock.state.scroll_ms === 10);
                await until(async () => (await getS('display.scrollSpeed')).ack === true);
                await set('alerts.melody', 'Pling:d=16,o=6,b=200:c,e,g');
                await until(async () => mock.beeps.includes('rtttl:Pling:d=16,o=6,b=200:c,e,g'));
                await harness.states.setStateAsync(`${NS}.info.lastError`, { val: '', ack: true });
                await set('alerts.melody', 'kaputt');
                await until(async () => /Melodie/.test(String(await get('info.lastError'))));
                await set('control.updateCheck', true);
                await until(async () => mock.online.includes('check'));
                await set('control.updateInstall', true);
                await until(async () => mock.online.includes('install'));
            });

            it('schickt zugeordnete Werte beim Start (mit Modus)', async function () {
                this.timeout(20000);
                await until(async () => mock.svcValues.temp === '21.5' && mock.svcValues.server === 'ok');
                expect(mock.svcValues.rack).to.equal('err'); // invert: Stoerung true -> err
                expect(mock.svcValues.aus).to.equal(undefined);
                expect(Object.keys(mock.svcValues)).to.not.include('un.gueltig');
                await until(async () => (await get('services.temp.value')) === 21.5);
                expect(await get('services.temp.stale')).to.equal(false);
                expect(await get('services.server.status')).to.equal('ok');
            });

            it('schickt Aenderungen sofort', async function () {
                this.timeout(20000);
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 19, ack: true });
                await until(async () => mock.svcValues.temp === '19', 3000);
                await harness.states.setStateAsync('0_userdata.0.server', { val: false, ack: true });
                await until(async () => mock.svcValues.server === 'err', 3000);
            });

            it('wiederholt alle Werte (resend)', async function () {
                this.timeout(20000);
                mock.clearLog();
                await wait(3600);
                const n = mock.log.filter(l => l.path === '/api/svc/temp').length;
                expect(n).to.be.greaterThan(0);
            });

            it('Modus, Ein/Aus und Helligkeit', async function () {
                this.timeout(20000);
                await set('display.mode', 'clock');
                await until(async () => mock.state.mode === 'clock');
                await until(async () => (await getS('display.mode')).ack === true);
                await set('display.power', false);
                await until(async () => mock.state.mode === 'off');
                await until(async () => (await get('display.power')) === false && (await get('display.lit')) === false);
                await set('display.power', true);
                // letzter Modus vor "Aus" kommt zurueck
                await until(async () => mock.state.mode === 'clock');
                await set('display.brightness', 22);
                await until(async () => mock.state.brightness === 15 && mock.state.bright_auto === false);
                await until(async () => (await get('display.brightnessAuto')) === false);
                await set('display.brightnessAuto', true);
                await until(async () => mock.state.bright_auto === true);
                await set('display.textOn', false);
                await until(async () => mock.state.text_on === false);
            });

            it('Texte: abgelehnter Lauftext, Prioritaet mit Blinken, Loeschen', async function () {
                this.timeout(20000);
                mock.state.text_on = false;
                await harness.states.setStateAsync(`${NS}.info.lastError`, { val: '', ack: true });
                await set('text.ticker', 'Hallo');
                await until(async () => /ausgeschaltet/.test(String(await get('info.lastError'))));
                const t = await getS('text.ticker');
                expect(t.ack).to.equal(false); // nicht bestaetigt
                mock.state.text_on = true;
                await set('text.ticker', 'Hallo Welt');
                await until(async () => mock.state.ticker === 'Hallo Welt');
                await until(async () => (await getS('text.ticker')).ack === true);

                await set('text.prioBlink', true);
                await until(async () => (await getS('text.prioBlink')).ack === true);
                await set('text.prio', 'ALARM');
                await until(async () => mock.state.prio === 'ALARM' && mock.state.prio_blink === true);
                await set('text.prioBlink', false);
                await until(async () => mock.state.prio_blink === false && mock.state.prio === 'ALARM');
                await set('text.prio', '');
                await until(async () => mock.state.prio === '');
                await until(async () => (await get('text.prio')) === '');
                await set('text.clear', true);
                await until(async () => mock.log.some(l => l.path === '/api/cmd' && JSON.parse(l.body).clear === true));
            });

            it('Stoerung quittieren und Ton', async function () {
                this.timeout(20000);
                await set('alerts.ack', true);
                await until(async () => (await get('alerts.pending')) === false);
                await set('alerts.beep', 'alarm');
                await until(async () => mock.beeps.includes('alarm'));
                await harness.states.setStateAsync(`${NS}.info.lastError`, { val: '', ack: true });
                await set('alerts.beep', 'quak');
                await until(async () => /unbekannter Ton/.test(String(await get('info.lastError'))));
            });

            it('eigener Prio-Text je Slave', async function () {
                this.timeout(20000);
                await until(async () => (await getS('slaves.B7C8D9.prio')) !== null);
                await set('text.prioBlink', true);
                await set('slaves.B7C8D9.prio', 'Paket da');
                await until(async () => mock.state.slaves[0].prio === 'Paket da' && mock.state.slaves[0].prio_blink === true);
                const cmdLog = mock.log.filter(l => l.path === '/api/text').pop();
                expect(JSON.parse(cmdLog.body).zone).to.equal('B7C8D9');
                await until(async () => (await getS('slaves.B7C8D9.prio')).ack === true);
                await set('slaves.B7C8D9.prio', '');
                await until(async () => mock.state.slaves[0].prio === '');
                expect(mock.state.prio).to.equal(''); // gemeinsamer Prio-Text unberuehrt
                await set('text.prioBlink', false);
            });

            it('neue Dienste/Slaves werden nachtraeglich angelegt', async function () {
                this.timeout(20000);
                mock.state.services.push({ key: 'neu-1', label: 'x', s: 'warn', stale: false });
                mock.state.slaves.push({ serial: 'EEFF00', name: 'Küche', online: false, paired: true, modules: 4, rssi: -80, fw: '3.15', outdated: true, led: 'b' });
                await until(async () => (await get('services.neu-1.status')) === 'warn');
                await until(async () => (await get('slaves.EEFF00.outdated')) === true);
                const ch = await harness.objects.getObjectAsync(`${NS}.slaves.EEFF00`);
                expect(ch.common.name).to.equal('Küche');
            });

            it('Admin: Verbindung testen und Dienstnamen', async function () {
                this.timeout(15000);
                await harness.enableSendTo();
                const ask = (cmd, msg) => new Promise(r => harness.sendTo(NS, cmd, msg, r));
                const ok = await ask('test', { host: `127.0.0.1:${port}` });
                expect(ok.result).to.match(/^OK: statusdisplay/);
                const bad = await ask('test', { host: '127.0.0.1:1' });
                expect(bad.error).to.match(/nicht erreichbar/);
                const names = await ask('serviceList', {});
                expect(names.text).to.match(/server, temp/);
            });

            it('Display weg -> info.connection false, danach wieder da', async function () {
                this.timeout(30000);
                mock.setDown(true);
                await until(async () => (await get('info.connection')) === false, 10000);
                mock.setDown(false);
                mock.clearLog();
                await until(async () => (await get('info.connection')) === true, 20000);
                // nach der Rueckkehr sofort alle Werte nachgeschickt
                await until(async () => mock.log.some(l => l.path === '/api/svc/temp'), 5000);
            });
        });
    },
});
