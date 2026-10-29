/**
 * [hub] Suppresses derived writes when running as a mirror client, and on
 * the Hub passes the rows only it can write on to the mirrors
 * (`shared/derivedWrites.js#HUB_BROADCAST_WRITES`).
 *
 * Wraps the aggregate `database` object at its single export point. Two details
 * make this work, both of which were verified against the real modules:
 *
 *  - **`this` binding is preserved.** Several database modules dispatch to
 *    themselves (`tableAlter.js` fans `upgradeDatabaseVersion` out to fourteen
 *    `this.fix*()` calls; `gameLog.js` and `activityV2.js` do the same). When a
 *    method is invoked as `proxy.foo()`, `this` inside is the proxy, so
 *    `this.bar()` re-enters the trap. One entry in the suppression set
 *    therefore covers a whole fan-out.
 *  - **`dbVars` is not proxied.** Every submodule does
 *    `import { dbVars } from '../database'`, a circular edge back into the
 *    index. It stays a plain export.
 *
 * The mode is read at call time rather than at module init, because the mode is
 * decided during boot after this module has already been imported. The
 * decision itself is read at call time too: some methods are suppressed or
 * allowed depending on their arguments (`shared/derivedWrites.js`).
 */

import { isHubMode, isMirrorMode } from '../shared/mode.js';
import {
    guardedMethods,
    HUB_BROADCAST_WRITES,
    isSuppressedOnMirror,
    MIRROR_ANSWERED_READS,
    PERSISTED_ENTRIES_WRITES,
    PERSISTED_ENTRY_WRITES
} from '../shared/derivedWrites.js';

/**
 * `begin`/`commit` issue bare BEGIN/COMMIT on the shared connection. They have
 * no call sites upstream today. The transactional database modules
 * (`activityV2.js`, `mutualGraph.js`) issue their BEGIN/COMMIT through
 * `sqliteService.executeNonQuery` directly, bypassing this object; those are
 * serialised on the Hub by `server/sqliteGate.js`, one owner at a time.
 */
const TRANSACTION_METHODS = new Set(['begin', 'commit']);

/** Observability: what got suppressed, and how often. */
export const suppressionStats = {
    total: 0,
    /** @type {Map<string, number>} */
    byMethod: new Map()
};

/**
 * @param {string} method
 */
function record(method) {
    suppressionStats.total++;
    suppressionStats.byMethod.set(method, (suppressionStats.byMethod.get(method) ?? 0) + 1);
}

/**
 * Synthetic rowIds for entries a mirror did not write. Far above any real
 * SQLite rowid, so they never collide with a row loaded from the Hub's DB and
 * sort as the newest for a given timestamp.
 */
const SYNTHETIC_ROWID_BASE = 2 ** 50;
let syntheticRowIds = 0;

/**
 * @param {any} entry
 * @returns {any} the entry as the insert would have returned it
 */
function asPersisted(entry) {
    if (!entry || typeof entry !== 'object') {
        return undefined;
    }
    syntheticRowIds++;
    return { ...entry, rowId: SYNTHETIC_ROWID_BASE + syntheticRowIds };
}

/**
 * What a suppressed call resolves to: what a successful write would have, for
 * the inserts whose callers act on the result, and undefined otherwise.
 *
 * @param {string} method
 * @param {any[]} args
 * @returns {any}
 */
function suppressedResult(method, args) {
    if (PERSISTED_ENTRY_WRITES.has(method)) {
        return asPersisted(args[0]);
    }
    if (PERSISTED_ENTRIES_WRITES.has(method)) {
        return Array.isArray(args[0]) ? args[0].map(asPersisted).filter(Boolean) : [];
    }
    return undefined;
}

/**
 * A mirror's answer to `getUserProfile` (see `MIRROR_ANSWERED_READS`): the
 * profile it already holds, unchanged and fetched just now, so upstream's bio
 * diff finds nothing and its refresh does not fire. The diff and the refresh
 * are the Hub's.
 *
 * @param {string} userId
 * @returns {{ userId: string, bio: string, bioLinks: any[], updatedAt: string }}
 */
function mirrorUserProfile(userId) {
    const cached = globalThis.$pinia?.user?.cachedProfiles?.get?.(userId);
    return {
        userId,
        bio: typeof cached?.bio === 'string' ? cached.bio : '',
        bioLinks: Array.isArray(cached?.bioLinks) ? cached.bioLinks : [],
        updatedAt: new Date().toJSON()
    };
}

/** @type {((method: string, entry: object) => void) | null} */
let hubWriteObserver = null;

/**
 * Where the Hub's persisted `HUB_BROADCAST_WRITES` entries go (to the mirrors,
 * as `feed` events; see `server/runHub.js`).
 *
 * @param {((method: string, entry: object) => void) | null} fn
 */
export function observeHubWrites(fn) {
    hubWriteObserver = fn;
}

/**
 * How long the Hub remembers an entry it wrote, to drop a second copy of it,
 * counted from when the write finished. Two diffs of one change land seconds
 * apart; a longer hold drops the same change made again (a bio set back and
 * forth), which is a real row.
 */
const RECENT_ENTRY_MS = 30 * 1000;
/** @type {Map<string, number>} entry key -> when it was written */
const recentEntries = new Map();

/**
 * The same change can be diffed twice at once: upstream's own refresh and a
 * profile a mirror opened can both be in flight when it lands, and each
 * compares against the cache before either has updated it.
 *
 * @param {string} method
 * @param {any} entry
 * @returns {string}
 */
function entryKey(method, entry) {
    return JSON.stringify([
        method,
        entry?.userId,
        entry?.bio,
        entry?.previousBio,
        entry?.bioLinks ?? [],
        entry?.previousBioLinks ?? []
    ]);
}

/**
 * @param {string} key
 * @param {number} at
 * @returns {boolean} whether the same entry was written a moment ago
 */
function seenRecently(key, at) {
    for (const [seen, when] of recentEntries) {
        if (at - when < RECENT_ENTRY_MS) {
            break;
        }
        recentEntries.delete(seen);
    }
    if (recentEntries.has(key)) {
        return true;
    }
    recentEntries.set(key, at);
    return false;
}

/**
 * On the Hub: write a broadcast entry once, and hand the persisted one on.
 *
 * @param {string} method
 * @param {Function} write
 * @param {object} self
 * @param {any[]} args
 * @returns {Promise<any>}
 */
async function hubBroadcastWrite(method, write, self, args) {
    const key = entryKey(method, args[0]);
    if (seenRecently(key, Date.now())) {
        return undefined;
    }
    let persisted;
    try {
        persisted = await Reflect.apply(write, self, args);
    } catch (err) {
        recentEntries.delete(key);
        throw err;
    }
    // Moved to the end, so the map stays in time order for the sweep.
    recentEntries.delete(key);
    recentEntries.set(key, Date.now());
    if (persisted) {
        try {
            hubWriteObserver?.(method, persisted);
        } catch (err) {
            console.error('[hub] Failed to pass on a written entry', err);
        }
    }
    return persisted;
}

/**
 * @param {object} database - the raw aggregate database object
 * @returns {object} the same object in standalone mode, a guarded proxy otherwise
 */
export function guardDatabase(database) {
    const candidates = guardedMethods();

    return new Proxy(database, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function' || typeof prop !== 'string') {
                return value;
            }
            if (!candidates.has(prop) && !TRANSACTION_METHODS.has(prop)) {
                return value;
            }
            if (isHubMode()) {
                if (!HUB_BROADCAST_WRITES.has(prop)) {
                    return value;
                }
                return function broadcastWrite(...args) {
                    return hubBroadcastWrite(prop, value, this, args);
                };
            }
            if (!isMirrorMode()) {
                return value;
            }
            if (MIRROR_ANSWERED_READS.has(prop)) {
                return function answeredRead(userId) {
                    return Promise.resolve(mirrorUserProfile(userId));
                };
            }
            return function guardedWrite(...args) {
                if (!TRANSACTION_METHODS.has(prop) && !isSuppressedOnMirror(prop, args)) {
                    return Reflect.apply(value, this, args);
                }
                record(prop);
                // Callers `await` these; resolve rather than returning
                // undefined so a mirror client behaves like a fast success.
                return Promise.resolve(suppressedResult(prop, args));
            };
        }
    });
}
