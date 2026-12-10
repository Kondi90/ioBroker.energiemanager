'use strict';

/**
 * Pure allocation logic (no ioBroker dependencies, easy to test).
 *
 * consumer fields used here:
 *   key, name, powerW, priority (1 = highest),
 *   allowed   – automatik && freigabe
 *   isOn      – currently switched on
 *   locked    – on and minimum on-time not reached yet (must stay on)
 *   blocked   – off and minimum off-time not reached yet (must stay off)
 *   eligible  – off and on-delay already elapsed (may be switched on now)
 *   forced    – external request (anforderung): on regardless of surplus and release
 *   onMarginW – optional per-device switch-on margin (overrides the general value)
 *
 * mode:
 *   'raw'       – every allowed device may be switched on (used to start on-delay timers)
 *   'effective' – only devices that are on or eligible may be switched on
 *   'onlyOn'    – only devices that are already on (to detect "verdrängt")
 */

/**
 * @typedef {object} AllocItem
 * @property {string} key consumer key
 * @property {number} powerW power in W
 * @property {number} priority 1 = highest
 * @property {boolean} allowed may run
 * @property {string} [reasonNotAllowed] why not allowed
 * @property {boolean} isOn currently on
 * @property {boolean} locked must stay on
 * @property {boolean} blocked must stay off
 * @property {boolean} eligible on-delay elapsed
 * @property {boolean} forced external request
 * @property {number|null} [onMarginW] own switch-on margin
 */

/**
 * Sort by priority (1 first), then bigger consumers first.
 *
 * @param {Array<AllocItem>} list consumers
 * @returns {Array<AllocItem>} sorted copy
 */
function sortConsumers(list) {
    return [...list].sort((a, b) => a.priority - b.priority || b.powerW - a.powerW || a.key.localeCompare(b.key));
}

/**
 * Distribute the budget to the consumers.
 *
 * @param {Array<AllocItem>} consumers consumers (see fields above)
 * @param {number} budgetW available power in W
 * @param {number} toleranceW allowed grid import for running consumers in W
 * @param {'raw'|'effective'|'onlyOn'} mode allocation mode (see above)
 * @param {number} [onMarginW] extra surplus a device that is off needs before it may be switched on (hysteresis)
 * @returns {{result: Record<string, {on: boolean, reason: string}>, remaining: number}} plan per consumer key
 */
function allocate(consumers, budgetW, toleranceW, mode, onMarginW = 0) {
    /** @type {Record<string, {on: boolean, reason: string}>} */
    const result = {};
    let remaining = budgetW;

    // 1) devices that must stay on (minimum on-time) take their share first
    for (const c of consumers) {
        if (c.forced) {
            result[c.key] = { on: true, reason: 'Anforderung' };
            remaining -= c.powerW;
        } else if (c.allowed && c.locked) {
            result[c.key] = { on: true, reason: 'Mindestlaufzeit' };
            remaining -= c.powerW;
        }
    }

    // 2) greedy by priority
    for (const c of sortConsumers(consumers)) {
        if (result[c.key]) {
            continue;
        }
        if (!c.allowed) {
            result[c.key] = { on: false, reason: c.reasonNotAllowed || 'nicht freigegeben' };
            continue;
        }
        if (!c.isOn && c.blocked) {
            result[c.key] = { on: false, reason: 'Mindestpause' };
            continue;
        }
        const considered = mode === 'raw' ? true : mode === 'onlyOn' ? c.isOn : c.isOn || c.eligible;
        // hysteresis: running devices may draw a little from the grid (tolerance),
        // devices that are off need a little more than their power (margin)
        const margin = typeof c.onMarginW === 'number' ? c.onMarginW : onMarginW;
        const available = c.isOn ? remaining + toleranceW : remaining - margin;
        if (!considered) {
            result[c.key] = {
                on: false,
                reason: available >= c.powerW ? 'Einschaltverzögerung' : 'zu wenig Überschuss',
            };
            continue;
        }
        if (available >= c.powerW) {
            result[c.key] = { on: true, reason: 'Überschuss' };
            remaining -= c.powerW;
        } else {
            result[c.key] = { on: false, reason: 'zu wenig Überschuss' };
        }
    }
    return { result, remaining };
}

/**
 * Old 0–8 level from the original JavaScript (kept for compatibility).
 * pvKw = feed-in in kW (positive = export).
 *
 * @param {number} pvKw feed-in in kW
 * @param {number} aktuelleStufe current level
 */
function calcStufe(pvKw, aktuelleStufe) {
    const pv = Number(pvKw);
    let stufe = aktuelleStufe;

    if (pv > 7) {
        stufe = 8;
    } else if (pv > 5 && stufe < 7) {
        stufe = 7;
    } else if (pv > 3 && stufe < 6) {
        stufe = 6;
    } else if (pv > 2 && stufe < 5) {
        stufe = 5;
    } else if (pv > 1.5 && stufe < 4) {
        stufe = 4;
    } else if (pv > 1 && stufe < 3) {
        stufe = 3;
    } else if (pv > 0.5 && stufe < 2) {
        stufe = 2;
    } else if (pv > 0.2 && stufe < 1) {
        stufe = 1;
    }

    if (pv <= 0) {
        stufe = 0;
    } else if (aktuelleStufe === 8 && pv < 0.8) {
        stufe = 7;
    } else if (aktuelleStufe === 7 && pv < 0.5) {
        stufe = 6;
    } else if (aktuelleStufe === 6 && pv < 0.3) {
        stufe = 5;
    } else if (aktuelleStufe === 5 && pv < 0.25) {
        stufe = 4;
    } else if (aktuelleStufe === 4 && pv < 0.2) {
        stufe = 3;
    } else if (aktuelleStufe === 3 && pv < 0.15) {
        stufe = 2;
    } else if (aktuelleStufe === 2 && pv < 0.1) {
        stufe = 1;
    }

    if (stufe > aktuelleStufe) {
        stufe = aktuelleStufe + 1;
    }
    return Math.max(0, Math.min(8, stufe));
}

/**
 * "Heizlüfter Bad" -> "heizluefter_bad"
 *
 * @param {string} name display name
 */
function toKey(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/ä/g, 'ae')
        .replace(/ö/g, 'oe')
        .replace(/ü/g, 'ue')
        .replace(/ß/g, 'ss')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

module.exports = { allocate, calcStufe, toKey, sortConsumers };
