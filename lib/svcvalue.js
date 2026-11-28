'use strict';

/**
 * Wandelt einen ioBroker-Wert in den Body fuer POST /api/svc/<key> um.
 * Das Display versteht: Zahl ("42.5"), Zustand ("ok" / "warn" / "err"),
 * Text (alles andere) oder JSON {"v":..,"s":..,"t":..}.
 *
 * Modi:
 *   auto   - Zahl bleibt Zahl, true/false wird ok/err, Text bleibt Text
 *   value  - immer als Zahl (Text wird geparst, sonst null)
 *   text   - immer als Text, auch Zahlen ({"t":"21.5"})
 *   status - immer als Zustand: true/Zahl != 0 -> ok, false/0 -> err,
 *            "ok"/"warn"/"err" (auch "warning"/"error") werden durchgereicht
 *   invert - wie status, aber umgekehrt (true -> err), fuer "Stoerung aktiv"-Datenpunkte
 *
 * @param {any} val ioBroker-Wert
 * @param {string} [mode] Modus
 * @returns {string|null} Body oder null, wenn der Wert nicht passt
 */
function toPayload(val, mode) {
    mode = mode || 'auto';
    if (val === undefined) {
        return null;
    }
    if (mode === 'text') {
        return JSON.stringify({ t: val === null ? '' : String(val) });
    }
    if (mode === 'status' || mode === 'invert') {
        let s = toStatus(val);
        if (s === null) {
            return null;
        }
        if (mode === 'invert') {
            s = s === 'ok' ? 'err' : s === 'err' ? 'ok' : s;
        }
        return s;
    }
    if (mode === 'value') {
        const n = typeof val === 'number' ? val : typeof val === 'boolean' ? (val ? 1 : 0) : parseFloat(String(val));
        return Number.isFinite(n) ? String(n) : null;
    }
    // auto
    if (val === null) {
        return null;
    }
    if (typeof val === 'number') {
        return Number.isFinite(val) ? String(val) : null;
    }
    if (typeof val === 'boolean') {
        return val ? 'ok' : 'err';
    }
    if (typeof val === 'object') {
        return JSON.stringify({ t: JSON.stringify(val) });
    }
    const str = String(val);
    // Text, der wie Zahl/Zustand aussieht, aber Text bleiben soll, sauber einpacken
    return str.trim() === '' ? JSON.stringify({ t: '' }) : str;
}

/**
 * @param {any} val Wert
 * @returns {'ok'|'warn'|'err'|null} Zustand
 */
function toStatus(val) {
    if (val === null || val === undefined) {
        return null;
    }
    if (typeof val === 'boolean') {
        return val ? 'ok' : 'err';
    }
    if (typeof val === 'number') {
        return val ? 'ok' : 'err';
    }
    const l = String(val).trim().toLowerCase();
    if (['ok', 'true', 'on', '1', 'an', 'ein', 'online', 'yes', 'ja'].includes(l)) {
        return 'ok';
    }
    if (['warn', 'warning', 'warnung'].includes(l)) {
        return 'warn';
    }
    if (['err', 'error', 'fehler', 'false', 'off', '0', 'aus', 'offline', 'no', 'nein'].includes(l)) {
        return 'err';
    }
    return null;
}

/**
 * Gueltiger Dienstname auf dem Display: Buchstaben, Ziffern, _ und - (max. 24)
 *
 * @param {string} key Name
 * @returns {boolean} gueltig
 */
function validKey(key) {
    return typeof key === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(key);
}

module.exports = { toPayload, toStatus, validKey };
