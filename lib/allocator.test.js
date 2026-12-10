'use strict';

const { expect } = require('chai');
const { allocate, calcStufe, toKey } = require('./allocator');

const mk = (key, powerW, priority, extra = {}) => ({
    key,
    powerW,
    priority,
    allowed: true,
    isOn: false,
    locked: false,
    blocked: false,
    eligible: true,
    ...extra,
});

describe('allocator', () => {
    it('swaps fan heater for immersion heater when surplus is sufficient', () => {
        const list = [mk('heizstab', 2000, 1), mk('heizluefter', 1000, 2, { isOn: true })];
        const r = allocate(list, 2200, 0, 'effective').result;
        expect(r.heizstab.on).to.equal(true);
        expect(r.heizluefter.on).to.equal(false);
        // fan heater would have fitted without the new device -> displaced
        expect(allocate(list, 2200, 0, 'onlyOn').result.heizluefter.on).to.equal(true);
    });

    it('runs the smaller consumer if the big one does not fit', () => {
        const r = allocate([mk('heizstab', 2000, 1), mk('heizluefter', 1000, 2)], 1500, 0, 'effective').result;
        expect(r.heizstab.on).to.equal(false);
        expect(r.heizluefter.on).to.equal(true);
    });

    it('runs all consumers if enough surplus', () => {
        const list = [mk('heizstab', 2000, 1), mk('heizluefter', 1000, 2), mk('dryfy', 300, 3)];
        const r = allocate(list, 3400, 0, 'effective').result;
        expect([r.heizstab.on, r.heizluefter.on, r.dryfy.on]).to.deep.equal([true, true, true]);
    });

    it('switches off without release', () => {
        const r = allocate([mk('heizstab', 2000, 1, { allowed: false })], 5000, 0, 'effective').result;
        expect(r.heizstab.on).to.equal(false);
    });

    it('keeps device on during minimum runtime', () => {
        const r = allocate([mk('heizluefter', 1000, 2, { isOn: true, locked: true })], -500, 0, 'effective').result;
        expect(r.heizluefter.on).to.equal(true);
    });

    it('tolerance keeps running device on with small grid import', () => {
        const list = [mk('heizluefter', 1000, 2, { isOn: true })];
        expect(allocate(list, 900, 200, 'effective').result.heizluefter.on).to.equal(true);
        expect(allocate(list, 700, 200, 'effective').result.heizluefter.on).to.equal(false);
    });

    it('does not switch on before on-delay elapsed', () => {
        const r = allocate([mk('heizstab', 2000, 1, { eligible: false })], 5000, 0, 'effective').result;
        expect(r.heizstab.on).to.equal(false);
        expect(r.heizstab.reason).to.equal('Einschaltverzögerung');
    });
});

describe('calcStufe (compatible with old script)', () => {
    it('counts up by one, drops to 0 on grid import', () => {
        expect(calcStufe(8, 0)).to.equal(1);
        expect(calcStufe(8, 7)).to.equal(8);
        expect(calcStufe(0.6, 8)).to.equal(7);
        expect(calcStufe(-0.1, 5)).to.equal(0);
    });
});

describe('toKey', () => {
    it('converts umlauts and spaces', () => {
        expect(toKey('Heizlüfter Bad')).to.equal('heizluefter_bad');
    });
});

describe('forced request (anforderung)', () => {
    it('switches on regardless of surplus and release', () => {
        const list = [mk('sauger', 60, 3, { forced: true, allowed: false }), mk('heizstab', 2000, 1)];
        const r = allocate(list, -300, 0, 'effective').result;
        expect(r.sauger.on).to.equal(true);
        expect(r.sauger.reason).to.equal('Anforderung');
        expect(r.heizstab.on).to.equal(false);
    });
    it('switch-on margin: off device needs power + margin, running device keeps running', () => {
        expect(allocate([mk('heizluefter', 1000, 1)], 1050, 0, 'effective', 100).result.heizluefter.on).to.equal(false);
        expect(allocate([mk('heizluefter', 1000, 1)], 1100, 0, 'effective', 100).result.heizluefter.on).to.equal(true);
        expect(
            allocate([mk('heizluefter', 1000, 1, { isOn: true })], 1000, 0, 'effective', 100).result.heizluefter.on,
        ).to.equal(true);
    });
    it('per-device switch-on margin overrides the general one', () => {
        const dev = mk('telefon', 20, 1, { onMarginW: 10 });
        expect(allocate([dev], 35, 0, 'effective', 100).result.telefon.on).to.equal(true);
        expect(allocate([mk('telefon', 20, 1)], 35, 0, 'effective', 100).result.telefon.on).to.equal(false);
    });
});
