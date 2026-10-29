/**
 * [hub] A mirror's settings follow what another client wrote to `configs`.
 *
 * Every settings store reads `configs` once, at construction, and its setters
 * write the whole value from that copy. With two clients on one database the
 * second to change a setting wrote back what it read at boot and undid the
 * first one's change: a favourite group added on one machine was gone after a
 * rename on the other, and a toggle flipped one machine's switch back.
 *
 * The Hub says which watched key another client wrote (`EventType.CONFIG`)
 * and the mirror re-reads it the way the Hub does (`server/configSync.js`),
 * so its next write starts from the current value. It only reads; the row is
 * already right. Keys outside that table still read once, at boot.
 */

import configRepository, { transformKey } from '../../services/config.js';
import { readWatchedValue, WATCHED_CONFIG_KEYS } from '../server/configSync.js';

/** @type {Map<string, import('../server/configSync.js').WatchedKey>} transformed key -> entry */
const byKey = new Map(WATCHED_CONFIG_KEYS.map((entry) => [transformKey(entry.key), entry]));

/** @type {Map<string, { again: boolean, done: Promise<void> }>} keys being re-read */
const running = new Map();

/**
 * Re-read one watched key onto this client's store. One re-read per key at a
 * time; writes that arrive meanwhile get one more after it.
 *
 * @param {string} key - as the `configs` table stores it
 * @param {{ stores?: object, repository?: object, log?: (message: string, detail?: any) => void }} [options]
 * @returns {Promise<void>} never rejects
 */
export function followConfigWrite(key, options = {}) {
    const { stores = globalThis.$pinia, repository = configRepository, log = console.warn } = options;
    const entry = byKey.get(key);
    // Before the stores exist there is nothing to update: they read it at boot.
    if (!entry || !stores?.[entry.store]) {
        return Promise.resolve();
    }
    const current = running.get(key);
    if (current) {
        current.again = true;
        return current.done;
    }
    const state = { again: false, done: Promise.resolve() };
    running.set(key, state);
    state.done = (async () => {
        try {
            do {
                state.again = false;
                const value = await readWatchedValue(repository, entry);
                stores[entry.store][entry.prop] = value;
                entry.after?.(stores, value);
            } while (state.again);
        } catch (err) {
            log(`[hub] Could not re-read setting ${entry.key}`, err);
        } finally {
            running.delete(key);
        }
    })();
    return state.done;
}
