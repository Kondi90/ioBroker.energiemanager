'use strict';

const utils = require('@iobroker/adapter-core');
const { allocate, toKey } = require('./lib/allocator');

/** after switching on, the nominal power counts as minimum draw for this long (measured values often lag) */
const SWITCH_GRACE_MS = 60000;

/**
 * @typedef {object} ConsumerCfg
 * @property {string} key state key
 * @property {string} name display name
 * @property {string} switchId foreign switch state
 * @property {string} powerId optional measured power state
 * @property {string} onlineId optional state: false = device offline/unplugged
 * @property {number} powerW nominal power in W
 * @property {number} priority 1 = highest
 * @property {number} minOnMs minimum runtime
 * @property {number} minOffMs minimum pause
 * @property {number} maxPerDayMs maximum runtime per day (0 = unlimited)
 * @property {number|null} onMarginW own switch-on margin in W (null = general value)
 * @property {boolean} requestIgnoresLimit a request (anforderung) runs even if the daily limit is reached
 * @property {boolean} onlyWhenPresent surplus automation only if someone is at home
 */
/**
 * @typedef {object} ConsumerRt
 * @property {ConsumerCfg} cfg configuration
 * @property {boolean} automatik automatic mode
 * @property {boolean} freigabe release from scripts
 * @property {boolean} isOn current switch state
 * @property {number|null} measuredW measured power
 * @property {number} changedAt last switch time
 * @property {number|null} pendingOnSince on-delay start
 * @property {number|null} pendingOffSince off-delay start
 * @property {number} onTodayMs runtime today
 * @property {number} switchesToday switch-on count today
 * @property {string} grund current reason
 * @property {boolean} anforderung external request (forced on)
 * @property {boolean} online value of onlineId (true if not configured)
 * @property {number} anforderungBis end of a timed request (ms, 0 = none)
 * @property {number} maxPerDayMs current daily limit (ms, 0 = unlimited), changeable via state
 */

class Energiemanager extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'energiemanager' });
        this.cfg = buildCfg({});
        /**
         * Runtime info per consumer key
         *
         * @type {Map<string, ConsumerRt>}
         */
        this.consumers = new Map();
        /** @type {number|null} */
        this.feedInW = null;
        this.batteryW = 0; // positive = charging
        /** @type {number|null} */
        this.batterySoc = null;
        this.evaluating = false;
        this.lastTick = Date.now();
        this.day = dayOf(Date.now());
        this.lastMeterTs = 0;
        this.present = true;
        /** @type {Array<{ts: number, v: number}>} */
        this.meterSamples = [];
        this.timer = null;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ------------------------------------------------------------------ setup

    async onReady() {
        this.cfg = buildCfg(this.config);
        this.batteryW = 0; // positive = charging
        this.batterySoc = null;

        await this.setStateAsync('info.connection', false, true);
        if (!this.cfg.meterId) {
            this.log.error('Kein Zähler-Datenpunkt konfiguriert.');
            return;
        }

        await this.createGlobalStates();
        await this.setupConsumers(Array.isArray(this.config.consumers) ? this.config.consumers : []);

        // removed in 0.6.2
        await this.delObjectAsync('stufe').catch(() => undefined);

        this.subscribeForeignStates(this.cfg.meterId);
        this.subscribeStates('verbraucher.*.automatik');
        this.subscribeStates('verbraucher.*.freigabe');
        this.subscribeStates('verbraucher.*.anforderung');
        this.subscribeStates('verbraucher.*.anforderungMinuten');
        this.subscribeStates('verbraucher.*.maxLaufzeitHeute');

        if (this.cfg.presenceId) {
            this.subscribeForeignStates(this.cfg.presenceId);
            const p = await this.getForeignStateAsync(this.cfg.presenceId);
            this.present = p ? isTruthy(p.val) : true;
        }
        if (this.cfg.batteryPowerId) {
            this.subscribeForeignStates(this.cfg.batteryPowerId);
            const b = await this.getForeignStateAsync(this.cfg.batteryPowerId);
            if (b) {
                this.handleBattery(b);
            }
        }
        if (this.cfg.batterySocId) {
            this.subscribeForeignStates(this.cfg.batterySocId);
            const s = await this.getForeignStateAsync(this.cfg.batterySocId);
            if (s) {
                this.batterySoc = Number(s.val);
            }
        }

        const meter = await this.getForeignStateAsync(this.cfg.meterId);
        if (meter) {
            this.handleMeter(meter);
        }

        this.timer = this.setInterval(() => this.evaluate(), this.cfg.intervalMs);
        this.log.info(`Gestartet mit ${this.consumers.size} Verbraucher(n), Zähler ${this.cfg.meterId}`);
    }

    async createGlobalStates() {
        const defs = {
            ueberschuss: { name: 'Einspeisung laut Zähler', type: 'number', unit: 'W', role: 'value.power' },
            verfuegbar: {
                name: 'Verteilbares Budget (inkl. laufender Verbraucher)',
                type: 'number',
                unit: 'W',
                role: 'value.power',
            },
            rest: { name: 'Nach Verteilung übrig', type: 'number', unit: 'W', role: 'value.power' },
            verteilt: {
                name: 'Leistung der vom Energiemanager eingeschalteten Verbraucher',
                type: 'number',
                unit: 'W',
                role: 'value.power.consumption',
            },
            anzahlAktiv: { name: 'Anzahl eingeschalteter Verbraucher', type: 'number', role: 'value' },
            uebersicht: { name: 'Alle Verbraucher als JSON (für VIS-Tabellen)', type: 'string', role: 'json' },
            letzteAktion: { name: 'Letzte Schaltaktion', type: 'string', role: 'text' },
        };
        for (const [id, common] of Object.entries(defs)) {
            await this.extendObjectAsync(id, {
                type: 'state',
                common: /** @type {ioBroker.StateCommon} */ ({ ...common, read: true, write: false }),
                native: {},
            });
        }
    }

    async setupConsumers(list) {
        const used = new Set();
        let rowIndex = 0;
        for (const raw of list) {
            rowIndex++; // row order in the admin table = priority (1 = top row)
            if (!raw || raw.enabled === false) {
                continue;
            }
            const key = toKey(raw.name);
            if (!key || used.has(key)) {
                this.log.warn(`Verbraucher "${raw.name}" übersprungen (Name leer oder doppelt).`);
                continue;
            }
            if (!raw.switchId) {
                this.log.warn(`Verbraucher "${raw.name}" hat keinen Schalt-Datenpunkt.`);
                continue;
            }
            used.add(key);
            const cfg = {
                key,
                name: String(raw.name),
                switchId: String(raw.switchId).trim(),
                powerId: raw.powerId ? String(raw.powerId).trim() : '',
                onlineId: raw.onlineId ? String(raw.onlineId).trim() : '',
                powerW: num(raw.powerW, 0),
                priority: rowIndex,
                minOnMs: Math.max(0, num(raw.minOnSec, 0)) * 1000,
                minOffMs: Math.max(0, num(raw.minOffSec, 0)) * 1000,
                maxPerDayMs: Math.max(0, num(raw.maxLaufzeitMin, 0)) * 60000,
                onMarginW:
                    raw.onMarginW === undefined || raw.onMarginW === null || raw.onMarginW === ''
                        ? null
                        : Math.max(0, num(raw.onMarginW, 0)),
                requestIgnoresLimit: raw.requestIgnoresLimit === true,
                onlyWhenPresent: raw.onlyWhenPresent === true,
            };
            const maxMin = await this.createConsumerObjects(cfg);

            const auto = await this.getStateAsync(`verbraucher.${key}.automatik`);
            const frei = await this.getStateAsync(`verbraucher.${key}.freigabe`);
            const sw = await this.getForeignStateAsync(cfg.switchId);
            const pw = cfg.powerId ? await this.getForeignStateAsync(cfg.powerId) : null;
            const anf = await this.getStateAsync(`verbraucher.${key}.anforderung`);
            const onl = cfg.onlineId ? await this.getForeignStateAsync(cfg.onlineId) : null;
            const bis = await this.getStateAsync(`verbraucher.${key}.anforderungBis`);

            this.consumers.set(key, {
                cfg,
                automatik: auto ? !!auto.val : false,
                freigabe: frei ? frei.val !== false : true,
                isOn: sw ? isTruthy(sw.val) : false,
                measuredW: pw && pw.val != null ? Number(pw.val) : null,
                changedAt: 0, // unknown -> no min on/off lock after restart
                onTodayMs: await this.restoreToday(`verbraucher.${key}.laufzeitHeute`, 1000),
                grund: '',
                switchesToday: await this.restoreToday(`verbraucher.${key}.einschaltungenHeute`, 1),
                pendingOnSince: null,
                pendingOffSince: null,
                anforderung: anf ? !!anf.val : false,
                online: onl ? isOnline(onl.val) : true,
                anforderungBis: anf && anf.val && bis && typeof bis.val === 'number' ? bis.val : 0,
                maxPerDayMs: maxMin * 60000,
            });
            this.subscribeForeignStates(cfg.switchId);
            if (cfg.powerId) {
                this.subscribeForeignStates(cfg.powerId);
            }
            if (cfg.onlineId) {
                this.subscribeForeignStates(cfg.onlineId);
            }
        }

        // remove objects of consumers that were deleted from the config
        const channels = await this.getChannelsOfAsync('verbraucher').catch(() => []);
        for (const ch of channels || []) {
            const key = ch._id.split('.').pop();
            if (!used.has(key)) {
                this.log.info(`Entferne Datenpunkte von gelöschtem Verbraucher "${key}"`);
                await this.delObjectAsync(`verbraucher.${key}`, { recursive: true });
            }
        }
    }

    /**
     * Restore a daily counter if it was written today.
     *
     * @param {string} id own state id
     * @param {number} factor multiply stored value
     * @returns {Promise<number>} restored value
     */
    async restoreToday(id, factor) {
        const st = await this.getStateAsync(id);
        if (st && typeof st.val === 'number' && dayOf(st.ts) === dayOf(Date.now())) {
            return st.val * factor;
        }
        return 0;
    }

    /**
     * Create the states of a consumer.
     *
     * @param {ConsumerCfg} cfg consumer configuration
     * @returns {Promise<number>} current daily limit in minutes
     */
    async createConsumerObjects(cfg) {
        const base = `verbraucher.${cfg.key}`;
        await this.setObjectNotExistsAsync('verbraucher', {
            type: 'folder',
            common: { name: 'Verbraucher' },
            native: {},
        });
        await this.extendObjectAsync(base, { type: 'channel', common: { name: cfg.name }, native: {} });
        const defs = {
            automatik: {
                name: 'Automatik (vom Energiemanager steuern)',
                type: 'boolean',
                role: 'switch.mode.auto',
                read: true,
                write: true,
                def: false,
            },
            freigabe: {
                name: 'Freigabe (von Scripts: Bedingungen erfüllt)',
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                def: true,
            },
            anforderung: {
                name: 'Anforderung (sofort einschalten, unabhängig vom Überschuss)',
                type: 'boolean',
                role: 'switch',
                read: true,
                write: true,
                def: false,
            },
            anforderungMinuten: {
                name: 'Anforderung für X Minuten (0 = Anforderung beenden)',
                type: 'number',
                role: 'level',
                unit: 'min',
                min: 0,
                read: true,
                write: true,
                def: 0,
            },
            anforderungBis: {
                name: 'Zeitgesteuerte Anforderung endet um (0 = ohne Ende)',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false,
                def: 0,
            },
            maxLaufzeitHeute: {
                name: 'Max. Laufzeit pro Tag (0 = unbegrenzt), änderbar per Script/VIS',
                type: 'number',
                role: 'level',
                unit: 'min',
                min: 0,
                read: true,
                write: true,
            },
            aktiv: {
                name: 'Vom Energiemanager eingeschaltet',
                type: 'boolean',
                role: 'indicator.working',
                read: true,
                write: false,
            },
            grund: { name: 'Grund für aktuellen Zustand', type: 'string', role: 'text', read: true, write: false },
            letzteAktion: {
                name: 'Letzte Schaltaktion des Energiemanagers für dieses Gerät',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            status: {
                name: 'Status als Zahl für VIS',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                states: STATUS,
            },
            leistung: {
                name: 'Leistung laut Konfiguration',
                type: 'number',
                role: 'value.power',
                unit: 'W',
                read: true,
                write: false,
            },
            prioritaet: {
                name: 'Priorität (1 = höchste, = Zeile in der Tabelle)',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
            },
            leistungAktuell: {
                name: 'Aktuelle Leistung (gemessen, sonst laut Konfiguration)',
                type: 'number',
                role: 'value.power',
                unit: 'W',
                read: true,
                write: false,
            },
            laufzeitHeute: {
                name: 'Laufzeit heute',
                type: 'number',
                role: 'value.interval',
                unit: 's',
                read: true,
                write: false,
            },
            einschaltungenHeute: {
                name: 'Einschaltungen heute',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
            },
        };
        for (const [id, common] of Object.entries(defs)) {
            await this.extendObjectAsync(`${base}.${id}`, {
                type: 'state',
                common: /** @type {ioBroker.StateCommon} */ (common),
                native: {},
            });
        }
        await this.setStateAsync(`${base}.leistung`, cfg.powerW, true);
        await this.setStateAsync(`${base}.prioritaet`, cfg.priority, true);
        const frei = await this.getStateAsync(`${base}.freigabe`);
        if (!frei || frei.val === null) {
            await this.setStateAsync(`${base}.freigabe`, true, true);
        }
        const anf = await this.getStateAsync(`${base}.anforderung`);
        if (!anf || anf.val === null) {
            await this.setStateAsync(`${base}.anforderung`, false, true);
        }
        const auto = await this.getStateAsync(`${base}.automatik`);
        if (!auto || auto.val === null) {
            await this.setStateAsync(`${base}.automatik`, false, true);
        }
        return this.initMaxLaufzeit(cfg);
    }

    /**
     * Daily limit: the table value applies on first start and whenever it is changed in the table.
     * In between, a value written by a script/VIS to maxLaufzeitHeute wins (also after restarts).
     *
     * @param {ConsumerCfg} cfg consumer configuration
     * @returns {Promise<number>} current limit in minutes (0 = unlimited)
     */
    async initMaxLaufzeit(cfg) {
        const id = `verbraucher.${cfg.key}.maxLaufzeitHeute`;
        const tableMin = Math.round(cfg.maxPerDayMs / 60000);
        const obj = await this.getObjectAsync(id);
        const st = await this.getStateAsync(id);
        const lastTable = obj && obj.native ? obj.native.tableMin : undefined;
        // migrate from <= 0.6.x (value was in seconds, not writable)
        const valid = st && typeof st.val === 'number' && obj && obj.native && 'tableMin' in obj.native;
        if (!valid || lastTable !== tableMin) {
            await this.extendObjectAsync(id, { native: { tableMin } });
            await this.setStateAsync(id, tableMin, true);
            return tableMin;
        }
        return Math.max(0, num(st.val, 0));
    }

    // ------------------------------------------------------------------ events

    onStateChange(id, state) {
        if (!state) {
            return;
        }

        if (id === this.cfg.meterId) {
            this.handleMeter(state);
            this.evaluate();
            return;
        }

        if (this.cfg.batteryPowerId && id === this.cfg.batteryPowerId) {
            this.handleBattery(state);
            return;
        }
        if (this.cfg.batterySocId && id === this.cfg.batterySocId) {
            this.batterySoc = Number(state.val);
            return;
        }
        if (this.cfg.presenceId && id === this.cfg.presenceId) {
            const was = this.present;
            this.present = isTruthy(state.val);
            if (was !== this.present) {
                this.log.info(`Anwesenheit: ${this.present ? 'jemand zu Hause' : 'niemand zu Hause'}`);
                this.evaluate();
            }
            return;
        }

        if (id.startsWith(`${this.namespace}.verbraucher.`)) {
            const [, , , key, field] = id.split('.');
            const c = this.consumers.get(key);
            if (!c) {
                return;
            }
            if (field === 'automatik') {
                const was = c.automatik;
                c.automatik = !!state.val;
                // switched off by the user: turn the device off once, then hands off
                if (was && !c.automatik && c.isOn) {
                    this.switchConsumer(c, false, 'Automatik ausgeschaltet').catch(e =>
                        this.log.error(`Ausschalten fehlgeschlagen: ${e.message}`),
                    );
                }
            }
            if (field === 'freigabe') {
                c.freigabe = state.val !== false;
            }
            if (field === 'anforderung') {
                const was = c.anforderung;
                c.anforderung = !!state.val;
                // written by a user/script: plain request without end time, or request cancelled
                if (!state.ack && (c.anforderungBis || !c.anforderung)) {
                    c.anforderungBis = 0;
                    this.setState(`verbraucher.${key}.anforderungBis`, 0, true);
                    if (!c.anforderung) {
                        this.setState(`verbraucher.${key}.anforderungMinuten`, 0, true);
                    }
                }
                // request ended: switch off once; surplus logic may switch on again later
                if (was && !c.anforderung) {
                    this.endRequestOff(c, 'Anforderung beendet');
                }
            }
            if (field === 'maxLaufzeitHeute') {
                if (state.ack) {
                    return;
                }
                const min = Math.max(0, num(state.val, 0));
                c.maxPerDayMs = min * 60000;
                this.log.info(`${c.cfg.name}: max. Laufzeit pro Tag = ${min ? `${min} min` : 'unbegrenzt'}`);
                this.setState(id, min, true);
                this.evaluate();
                return;
            }
            if (field === 'anforderungMinuten') {
                if (state.ack) {
                    return;
                }
                const min = Number(state.val);
                if (Number.isFinite(min) && min > 0) {
                    this.startTimedRequest(c, min);
                } else {
                    this.endRequest(c, 'Anforderung beendet');
                }
            }
            if (!state.ack) {
                this.setState(id, state.val, true);
            }
            this.evaluate();
            return;
        }

        for (const c of this.consumers.values()) {
            if (id === c.cfg.switchId) {
                const on = isTruthy(state.val);
                if (on !== c.isOn) {
                    c.isOn = on;
                    c.changedAt = Date.now();
                    c.pendingOnSince = null;
                    c.pendingOffSince = null;
                }
            }
            if (c.cfg.onlineId && id === c.cfg.onlineId) {
                c.online = isOnline(state.val);
            }
            if (c.cfg.powerId && id === c.cfg.powerId) {
                c.measuredW = state.val != null ? Number(state.val) : null;
            }
        }
    }

    /**
     * Start a request that ends by itself after some minutes (survives restarts).
     *
     * @param {ConsumerRt} c consumer
     * @param {number} minutes duration
     */
    startTimedRequest(c, minutes) {
        const base = `verbraucher.${c.cfg.key}`;
        c.anforderung = true;
        c.anforderungBis = Date.now() + Math.round(minutes * 60000);
        this.setState(`${base}.anforderung`, true, true);
        this.setState(`${base}.anforderungBis`, c.anforderungBis, true);
        const bis = new Date(c.anforderungBis).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        this.log.info(`${c.cfg.name}: Anforderung für ${minutes} min (bis ${bis})`);
    }

    /**
     * End a request (timed or not) and switch the device off once.
     *
     * @param {ConsumerRt} c consumer
     * @param {string} reason log text
     */
    endRequest(c, reason) {
        const base = `verbraucher.${c.cfg.key}`;
        const was = c.anforderung;
        c.anforderung = false;
        c.anforderungBis = 0;
        this.setState(`${base}.anforderung`, false, true);
        this.setState(`${base}.anforderungBis`, 0, true);
        this.setState(`${base}.anforderungMinuten`, 0, true);
        if (was) {
            this.endRequestOff(c, reason);
        }
    }

    /**
     * Switch off once after a request ended; surplus logic may switch on again later.
     *
     * @param {ConsumerRt} c consumer
     * @param {string} reason reason
     */
    endRequestOff(c, reason) {
        if (c.isOn && c.automatik) {
            this.switchConsumer(c, false, reason).catch(e =>
                this.log.error(`Ausschalten fehlgeschlagen: ${e.message}`),
            );
        }
    }

    /**
     * True if the daily runtime limit is reached.
     *
     * @param {ConsumerRt} c consumer
     * @returns {boolean} limit reached
     */
    limitReached(c) {
        return c.maxPerDayMs > 0 && c.onTodayMs >= c.maxPerDayMs;
    }

    handleMeter(state) {
        let v = Number(state.val);
        if (!Number.isFinite(v)) {
            return;
        }
        if (this.cfg.meterUnit === 'kW') {
            v *= 1000;
        }
        if (this.cfg.meterSign === 'positiveImport') {
            v = -v;
        }
        this.feedInW = v;
        this.lastMeterTs = state.ts || Date.now();
        this.meterSamples.push({ ts: this.lastMeterTs, v });
        const keep = this.lastMeterTs - this.cfg.smoothMs;
        while (this.meterSamples.length > 1 && this.meterSamples[0].ts < keep) {
            this.meterSamples.shift();
        }
    }

    /**
     * Feed-in averaged over the smoothing window (time-weighted), so short clouds don't cause switching.
     *
     * @param {number} now current time
     * @returns {number} feed-in in W
     */
    smoothedFeedIn(now) {
        const last = this.feedInW ?? 0;
        if (this.cfg.smoothMs <= 0 || this.meterSamples.length < 2) {
            return last;
        }
        const from = now - this.cfg.smoothMs;
        let sum = 0;
        let dur = 0;
        for (let k = 0; k < this.meterSamples.length; k++) {
            const s = this.meterSamples[k];
            const start = Math.max(s.ts, from);
            const end = k + 1 < this.meterSamples.length ? this.meterSamples[k + 1].ts : now;
            if (end > start) {
                sum += s.v * (end - start);
                dur += end - start;
            }
        }
        return dur > 0 ? sum / dur : last;
    }

    handleBattery(state) {
        let v = Number(state.val);
        if (!Number.isFinite(v)) {
            return;
        }
        if (this.cfg.batteryUnit === 'kW') {
            v *= 1000;
        }
        if (this.cfg.batterySign === 'positiveDischarge') {
            v = -v;
        }
        this.batteryW = v;
    }

    /** Correction of the budget caused by the battery (W). */
    batteryCorrection() {
        if (!this.cfg.batteryPowerId) {
            return 0;
        }
        const b = this.batteryW;
        // discharging: never run consumers from the battery
        if (b < 0) {
            return b;
        }
        // charging: only usable if consumers have priority and SoC is high enough
        if (b > 0 && this.cfg.batteryMode === 'consumersFirst') {
            const socOk =
                !this.cfg.batterySocId ||
                (this.batterySoc !== null &&
                    Number.isFinite(this.batterySoc) &&
                    this.batterySoc >= this.cfg.batteryMinSoc);
            if (socOk) {
                return b;
            }
        }
        return 0;
    }

    // ------------------------------------------------------------------ core

    async evaluate() {
        if (this.evaluating) {
            return;
        }
        this.evaluating = true;
        try {
            await this.doEvaluate();
        } catch (e) {
            this.log.error(`Fehler bei der Auswertung: ${e.message}`);
        } finally {
            this.evaluating = false;
        }
    }

    async doEvaluate() {
        const now = Date.now();
        const today = dayOf(now);
        for (const c of this.consumers.values()) {
            if (today !== this.day) {
                c.onTodayMs = 0;
                c.switchesToday = 0;
            } else if (c.isOn) {
                c.onTodayMs += now - this.lastTick;
            }
        }
        this.day = today;
        this.lastTick = now;

        // timed requests that expired / requests stopped by the daily limit
        for (const c of this.consumers.values()) {
            if (c.anforderung && c.anforderungBis && now >= c.anforderungBis) {
                this.endRequest(c, 'Anforderungsdauer abgelaufen');
            } else if (c.anforderung && this.limitReached(c) && !c.cfg.requestIgnoresLimit) {
                this.endRequest(c, 'Tageslimit erreicht');
            }
        }
        const stale = this.feedInW === null || (this.cfg.staleMs > 0 && now - this.lastMeterTs > this.cfg.staleMs);
        await this.setStateChangedAsync('info.connection', !stale, true);

        // budget = feed-in + what our own running devices draw - reserve
        const feedIn = this.smoothedFeedIn(now);
        let budget = stale ? -Infinity : feedIn;
        for (const c of this.consumers.values()) {
            if (c.automatik && c.isOn && c.online) {
                budget += this.drawOf(c);
            }
        }
        budget += this.batteryCorrection();
        budget -= this.cfg.reserveW;

        // build input for allocator
        const list = [];
        for (const c of this.consumers.values()) {
            if (!c.automatik) {
                continue;
            }
            const sinceChange = now - c.changedAt;
            const limit = this.limitReached(c);
            const absent = c.cfg.onlyWhenPresent && !this.present;
            list.push({
                key: c.cfg.key,
                powerW: c.cfg.powerW,
                priority: c.cfg.priority,
                allowed: c.freigabe && c.online && !stale && !limit && !absent,
                reasonNotAllowed: !c.online
                    ? 'offline'
                    : stale
                      ? 'Zählerwert veraltet'
                      : limit
                        ? 'Tageslimit erreicht'
                        : absent
                          ? 'niemand zu Hause'
                          : 'keine Freigabe',
                isOn: c.isOn,
                locked: c.isOn && c.freigabe && c.online && !stale && !limit && !absent && sinceChange < c.cfg.minOnMs,
                blocked: !c.isOn && sinceChange < c.cfg.minOffMs,
                eligible: !c.isOn && c.pendingOnSince !== null && now - c.pendingOnSince >= this.cfg.onDelayMs,
                forced: c.anforderung && c.online && (!limit || c.cfg.requestIgnoresLimit),
                onMarginW: c.cfg.onMarginW,
            });
        }

        const tol = this.cfg.toleranceW;
        const margin = this.cfg.onMarginW;
        const raw = allocate(list, budget, tol, 'raw', margin).result;
        // start / reset on-delay timers
        for (const item of list) {
            const c = this.rt(item.key);
            if (!c.isOn) {
                if (raw[item.key].on) {
                    c.pendingOnSince = c.pendingOnSince ?? now;
                } else {
                    c.pendingOnSince = null;
                }
                item.eligible = c.pendingOnSince !== null && now - c.pendingOnSince >= this.cfg.onDelayMs;
            }
        }
        const eff = allocate(list, budget, tol, 'effective', margin);
        const onlyOn = allocate(list, budget, tol, 'onlyOn', margin).result;

        /** @type {Array<[ConsumerRt, string]>} */
        const toOff = [];
        /** @type {Array<[ConsumerRt, string]>} */
        const toOn = [];
        for (const item of list) {
            const c = this.rt(item.key);
            if (!c.automatik) {
                continue; // automatic mode was switched off during this evaluation: hands off
            }
            const want = eff.result[item.key];
            if (want.on && !c.isOn) {
                toOn.push([c, want.reason]);
            } else if (!want.on && c.isOn) {
                if (!item.allowed) {
                    toOff.push([c, want.reason]);
                } else if (onlyOn[item.key].on) {
                    toOff.push([c, 'verdrängt durch Verbraucher mit höherer Priorität']);
                } else {
                    c.pendingOffSince = c.pendingOffSince ?? now;
                    if (now - c.pendingOffSince >= this.cfg.offDelayMs) {
                        toOff.push([c, want.reason]);
                    } else {
                        await this.setGrund(c, 'Ausschaltverzögerung');
                    }
                }
            } else {
                if (want.on) {
                    c.pendingOffSince = null;
                }
                let reason = want.reason;
                if (!want.on && c.pendingOnSince !== null && item.allowed && raw[item.key].on) {
                    const left = Math.ceil((this.cfg.onDelayMs - (now - c.pendingOnSince)) / 1000);
                    reason = `Einschaltverzögerung (${left} s)`;
                }
                await this.setGrund(c, reason);
                await this.setStateChangedAsync(`verbraucher.${c.cfg.key}.aktiv`, c.isOn, true);
            }
        }

        // switch off first, then on (avoids short over-consumption on swaps)
        for (const [c, reason] of toOff) {
            await this.switchConsumer(c, false, reason);
        }
        for (const [c, reason] of toOn) {
            if (!c.automatik) {
                continue; // automatic mode was switched off while other devices were switched
            }
            await this.switchConsumer(c, true, reason);
        }

        for (const c of this.consumers.values()) {
            if (!c.automatik) {
                await this.setGrund(c, 'Automatik aus');
                await this.setStateChangedAsync(`verbraucher.${c.cfg.key}.aktiv`, false, true);
            }
        }

        if (!stale) {
            await this.setStateChangedAsync('ueberschuss', Math.round(feedIn), true);
            await this.setStateChangedAsync('verfuegbar', Math.round(budget), true);
            await this.setStateChangedAsync('rest', Math.round(eff.remaining), true);
        }
        await this.writeSummary();
    }

    /**
     * Store and write the reason of a consumer.
     *
     * @param {ConsumerRt} c consumer
     * @param {string} text reason
     */
    async setGrund(c, text) {
        c.grund = text;
        await this.setStateChangedAsync(`verbraucher.${c.cfg.key}.grund`, text, true);
    }

    /**
     * Numeric status for VIS (see STATUS).
     *
     * @param {ConsumerRt} c consumer
     * @returns {number} status
     */
    statusOf(c) {
        if (!c.automatik) {
            return 0;
        }
        if (!c.online) {
            return 3;
        }
        if (c.isOn) {
            return c.anforderung ? 7 : 1;
        }
        if (c.cfg.onlyWhenPresent && !this.present) {
            return 4;
        }
        if (this.limitReached(c)) {
            return 5;
        }
        if (!c.freigabe) {
            return 6;
        }
        return 2;
    }

    /** Write VIS-friendly summary states. */
    async writeSummary() {
        let verteilt = 0;
        let anzahl = 0;
        const rows = [];
        for (const c of this.consumers.values()) {
            const managedOn = c.automatik && c.isOn;
            const draw = c.isOn ? this.drawOf(c) : 0;
            if (managedOn) {
                verteilt += draw;
                anzahl++;
            }
            const base = `verbraucher.${c.cfg.key}`;
            await this.setStateChangedAsync(`${base}.leistungAktuell`, Math.round(draw), true);
            const status = this.statusOf(c);
            await this.setStateChangedAsync(`${base}.status`, status, true);
            await this.setStateChangedAsync(`${base}.laufzeitHeute`, Math.floor(c.onTodayMs / 1000), true);
            await this.setStateChangedAsync(`${base}.einschaltungenHeute`, c.switchesToday, true);
            rows.push({
                name: c.cfg.name,
                prioritaet: c.cfg.priority,
                leistung: c.cfg.powerW,
                leistungAktuell: Math.round(draw),
                automatik: c.automatik,
                freigabe: c.freigabe,
                anforderung: c.anforderung,
                anforderungBis: c.anforderungBis,
                online: c.online,
                an: c.isOn,
                grund: c.grund,
                status,
                laufzeitHeute: Math.floor(c.onTodayMs / 1000),
                maxLaufzeitHeute: Math.round(c.maxPerDayMs / 60000),
            });
        }
        rows.sort((a, b) => a.prioritaet - b.prioritaet);
        await this.setStateChangedAsync('verteilt', Math.round(verteilt), true);
        await this.setStateChangedAsync('anzahlAktiv', anzahl, true);
        await this.setStateChangedAsync('uebersicht', JSON.stringify(rows), true);
    }

    /**
     * Runtime info of a consumer that is known to exist.
     *
     * @param {string} key consumer key
     * @returns {ConsumerRt} runtime info
     */
    rt(key) {
        return /** @type {ConsumerRt} */ (this.consumers.get(key));
    }

    /**
     * Power a running consumer draws. Right after switching on, the measured value often lags
     * (still 0 W), so the nominal power is used as a minimum during a short grace period.
     *
     * @param {ConsumerRt} c consumer
     * @returns {number} power in W
     */
    drawOf(c) {
        if (c.cfg.powerId && Number.isFinite(c.measuredW)) {
            const measured = /** @type {number} */ (c.measuredW);
            if (c.isOn && Date.now() - c.changedAt < SWITCH_GRACE_MS) {
                return Math.max(measured, c.cfg.powerW);
            }
            return measured;
        }
        return c.cfg.powerW;
    }

    /**
     * Correct the stored meter samples after an own switching action, so the smoothed
     * feed-in does not count the consumer twice (on) or miss it (off).
     *
     * @param {number} deltaW change of the feed-in caused by the switching (negative = less feed-in)
     */
    shiftMeterSamples(deltaW) {
        if (!deltaW) {
            return;
        }
        for (const s of this.meterSamples) {
            s.v += deltaW;
        }
        if (this.feedInW !== null) {
            this.feedInW += deltaW;
        }
    }

    async switchConsumer(c, on, reason) {
        this.log.info(`${c.cfg.name}: ${on ? 'EIN' : 'AUS'} (${reason})`);
        if (c.automatik && c.online && c.isOn !== on) {
            this.shiftMeterSamples(on ? -c.cfg.powerW : this.drawOf(c));
        }
        c.isOn = on;
        c.changedAt = Date.now();
        c.pendingOnSince = null;
        c.pendingOffSince = null;
        if (on) {
            c.switchesToday++;
        }
        const now = new Date();
        const time = now.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
        const date = now.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
        const action = `${on ? 'EIN' : 'AUS'} (${reason})`;
        await this.setStateAsync('letzteAktion', `${time} ${c.cfg.name} ${action}`, true);
        await this.setForeignStateAsync(c.cfg.switchId, on, false);
        await this.setStateAsync(`verbraucher.${c.cfg.key}.letzteAktion`, `${date} ${time} ${action}`, true);
        await this.setStateAsync(`verbraucher.${c.cfg.key}.aktiv`, on, true);
        await this.setGrund(c, reason);
    }

    onUnload(callback) {
        try {
            if (this.timer) {
                this.clearInterval(this.timer);
            }
        } finally {
            callback();
        }
    }
}

/** Values of verbraucher.<name>.status */
const STATUS = {
    0: 'Automatik aus',
    1: 'Läuft (Überschuss)',
    2: 'Wartet auf Überschuss',
    3: 'Offline',
    4: 'Niemand zu Hause',
    5: 'Tageslimit erreicht',
    6: 'Keine Freigabe',
    7: 'Läuft (Anforderung)',
};

/**
 * Normalize the instance configuration.
 *
 * @param {Record<string, unknown>} c native config
 */
function buildCfg(c) {
    return {
        meterId: String(c.meterId || '').trim(),
        meterUnit: c.meterUnit === 'W' ? 'W' : 'kW',
        meterSign: c.meterSign === 'positiveImport' ? 'positiveImport' : 'positiveFeedIn',
        reserveW: num(c.reserveW, 0),
        toleranceW: num(c.toleranceW, 0),
        onMarginW: Math.max(0, num(c.onMarginW, 100)),
        smoothMs: Math.max(0, num(c.smoothSec, 60)) * 1000,
        onDelayMs: num(c.onDelaySec, 60) * 1000,
        offDelayMs: num(c.offDelaySec, 30) * 1000,
        intervalMs: Math.max(1, num(c.intervalSec, 5)) * 1000,
        staleMs: num(c.staleSec, 300) * 1000,
        presenceId: String(c.presenceId || '').trim(),
        batteryPowerId: String(c.batteryPowerId || '').trim(),
        batteryUnit: c.batteryUnit === 'W' ? 'W' : 'kW',
        batterySign: c.batterySign === 'positiveDischarge' ? 'positiveDischarge' : 'positiveCharge',
        batteryMode: c.batteryMode === 'consumersFirst' ? 'consumersFirst' : 'batteryFirst',
        batterySocId: String(c.batterySocId || '').trim(),
        batteryMinSoc: num(c.batteryMinSoc, 80),
    };
}

/**
 * Local date as YYYY-MM-DD.
 *
 * @param {number} ts timestamp
 * @returns {string} day
 */
function dayOf(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * Number with default.
 *
 * @param {unknown} v value
 * @param {number} def default
 * @returns {number} number
 */
function num(v, def) {
    const n = Number(v);
    return v === '' || v === null || v === undefined || !Number.isFinite(n) ? def : n;
}

/**
 * Online value: false/0/'false'/'offline' = offline, everything else online.
 *
 * @param {unknown} v state value
 * @returns {boolean} online
 */
function isOnline(v) {
    return !(v === false || v === 0 || v === 'false' || v === 'offline' || v === 'OFFLINE');
}

function isTruthy(v) {
    return v === true || v === 1 || v === 'true' || v === 'on' || v === 'ON';
}

if (require.main !== module) {
    module.exports = options => new Energiemanager(options);
} else {
    new Energiemanager();
}
