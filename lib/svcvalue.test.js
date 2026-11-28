'use strict';

const { expect } = require('chai');
const { toPayload, toStatus, validKey } = require('./svcvalue');

describe('svcvalue', () => {
    it('auto: Zahl, bool, Text', () => {
        expect(toPayload(21.5)).to.equal('21.5');
        expect(toPayload(0)).to.equal('0');
        expect(toPayload(true)).to.equal('ok');
        expect(toPayload(false)).to.equal('err');
        expect(toPayload('Hallo')).to.equal('Hallo');
        expect(toPayload('')).to.equal('{"t":""}');
        expect(toPayload(null)).to.equal(null);
        expect(toPayload(undefined)).to.equal(null);
        expect(toPayload(NaN)).to.equal(null);
        expect(toPayload({ a: 1 })).to.equal(JSON.stringify({ t: '{"a":1}' }));
    });
    it('value', () => {
        expect(toPayload('12,5 kW', 'value')).to.equal('12');
        expect(toPayload('3.25', 'value')).to.equal('3.25');
        expect(toPayload(true, 'value')).to.equal('1');
        expect(toPayload('abc', 'value')).to.equal(null);
    });
    it('text: auch Zahlen und "ok" bleiben Text', () => {
        expect(toPayload(42, 'text')).to.equal('{"t":"42"}');
        expect(toPayload('ok', 'text')).to.equal('{"t":"ok"}');
        expect(toPayload(null, 'text')).to.equal('{"t":""}');
        expect(toPayload('Ä "x"', 'text')).to.equal(JSON.stringify({ t: 'Ä "x"' }));
    });
    it('status / invert', () => {
        expect(toPayload(true, 'status')).to.equal('ok');
        expect(toPayload(0, 'status')).to.equal('err');
        expect(toPayload(2, 'status')).to.equal('ok');
        expect(toPayload('WARNING', 'status')).to.equal('warn');
        expect(toPayload('Fehler', 'status')).to.equal('err');
        expect(toPayload('irgendwas', 'status')).to.equal(null);
        expect(toPayload(true, 'invert')).to.equal('err');
        expect(toPayload(false, 'invert')).to.equal('ok');
        expect(toPayload('warn', 'invert')).to.equal('warn');
        expect(toStatus('online')).to.equal('ok');
    });
    it('validKey wie Firmware', () => {
        expect(validKey('server')).to.equal(true);
        expect(validKey('Temp_1-a')).to.equal(true);
        expect(validKey('')).to.equal(false);
        expect(validKey('a.b')).to.equal(false);
        expect(validKey('a/b')).to.equal(false);
        expect(validKey('x'.repeat(25))).to.equal(false);
    });
});
