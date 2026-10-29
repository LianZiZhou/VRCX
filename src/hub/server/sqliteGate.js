/**
 * [hub] A transaction lease over the Hub's single SQLite connection.
 *
 * The C# side holds one connection behind one lock, and every statement --
 * the Hub's own and every mirror's -- lands on it. That is fine for single
 * statements: SQLite serialises them. It is not fine for `BEGIN ... COMMIT`
 * sequences issued as separate statements, which is what
 * `services/database/activityV2.js` and `mutualGraph.js` do through
 * `sqliteService.executeNonQuery('BEGIN')`. Two such sequences from two
 * processes interleave: A's `BEGIN`, B's `DELETE`, A's `COMMIT` publishing
 * B's half-done work, or B's `ROLLBACK` discarding A's inserts.
 *
 * The gate gives each *owner* (the Hub itself, or one attached client) a
 * lease: a statement that begins a transaction takes it, other owners'
 * statements wait until it is released by `COMMIT`/`ROLLBACK`/`END`, and a
 * lease that is not released in time is force-rolled-back so a crashed client
 * cannot hold the database forever.
 *
 * Statement text is inspected only for the transaction keywords; nothing else
 * is parsed.
 */

/** A lease older than this is rolled back and released. */
export const DEFAULT_LEASE_TIMEOUT_MS = 30000;

const GATED_METHODS = new Set(['Execute', 'ExecuteJson', 'ExecuteNonQuery', 'ExecuteInsert']);

/**
 * @param {string} sql
 * @returns {'begin' | 'end' | 'other'}
 */
export function classifyStatement(sql) {
    const head = String(sql ?? '')
        .trimStart()
        .slice(0, 12)
        .toUpperCase();
    if (head.startsWith('BEGIN')) {
        return 'begin';
    }
    if (head.startsWith('COMMIT') || head.startsWith('ROLLBACK') || head.startsWith('END')) {
        return 'end';
    }
    return 'other';
}

/**
 * @param {object} native - the SQLite binding (node-api-dotnet proxy or a stub)
 * @param {{ log?: (message: string, detail?: any) => void, leaseTimeoutMs?: number,
 *           setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [options]
 */
export function createSqliteGate(native, options = {}) {
    const {
        log = () => {},
        leaseTimeoutMs = DEFAULT_LEASE_TIMEOUT_MS,
        setTimer = setTimeout,
        clearTimer = clearTimeout
    } = options;

    /** @type {string | null} */
    let holder = null;
    /** @type {Array<() => void>} */
    let waiters = [];
    let leaseTimer = null;
    /**
     * Owners whose transaction the lease timer rolled back while they were
     * still in it. Their next statements belong to a transaction that no
     * longer exists, and run on their own they would autocommit the rest of
     * it over the rows the rollback restored.
     *
     * @type {Set<string>}
     */
    const rolledBack = new Set();

    const stats = { leases: 0, waits: 0, forcedRollbacks: 0 };

    function wakeWaiters() {
        const woken = waiters;
        waiters = [];
        for (const resolve of woken) {
            resolve();
        }
    }

    function release() {
        holder = null;
        if (leaseTimer) {
            clearTimer(leaseTimer);
            leaseTimer = null;
        }
        wakeWaiters();
    }

    /**
     * @param {string} owner
     */
    function take(owner) {
        holder = owner;
        stats.leases++;
        leaseTimer = setTimer(() => {
            leaseTimer = null;
            abandon(owner, `for ${leaseTimeoutMs} ms`, { refuseRest: true }).catch(() => {});
        }, leaseTimeoutMs);
        leaseTimer?.unref?.();
    }

    /**
     * Roll back and release `owner`'s lease, if it holds one.
     *
     * Released only if it still holds it once the rollback is done: its own
     * COMMIT may land meanwhile, and a waiter may already have taken the
     * lease, which must not be dropped from under it.
     *
     * @param {string} owner
     * @param {string} why
     * @param {{ refuseRest?: boolean }} [options] - refuse the rest of the
     *   transaction, for an owner that is still sending it
     * @returns {Promise<void>}
     */
    async function abandon(owner, why, options = {}) {
        if (holder !== owner) {
            return;
        }
        if (options.refuseRest) {
            // Before the rollback is awaited: a statement racing it is refused too.
            rolledBack.add(owner);
        }
        if (leaseTimer) {
            clearTimer(leaseTimer);
            leaseTimer = null;
        }
        stats.forcedRollbacks++;
        log(`Transaction held by ${owner} ${why}; rolling it back`);
        try {
            await native.ExecuteNonQuery('ROLLBACK', null);
        } catch (err) {
            log('Forced rollback failed', err);
        }
        if (holder === owner) {
            release();
        }
    }

    /**
     * @param {string} owner
     * @param {string} method
     * @param {any[]} args
     * @param {() => boolean} live - whether the caller is still there to get the answer
     */
    async function run(owner, method, args, live) {
        const kind = classifyStatement(args[0]);
        // The check and the take must have no await between them: two owners
        // beginning in the same tick would otherwise both see the lease free.
        while (holder !== null && holder !== owner) {
            stats.waits++;
            await new Promise((resolve) => waiters.push(resolve));
        }
        // A caller whose link closed while this waited has been told the call
        // failed; running it now would be a write nobody knows about, and a
        // BEGIN would take a lease nobody will ever end.
        if (!live()) {
            throw new Error('SQLite caller went away while waiting');
        }
        if (rolledBack.has(owner)) {
            if (kind === 'other') {
                throw new Error('Transaction was rolled back by the Hub');
            }
            // A BEGIN starts afresh; the ROLLBACK the owner sends on its own
            // error has nothing left to do; its COMMIT is told the truth.
            rolledBack.delete(owner);
            if (kind === 'end') {
                if (/^\s*ROLLBACK/i.test(args[0])) {
                    return 0;
                }
                throw new Error('Transaction was rolled back by the Hub');
            }
        }
        if (kind === 'begin' && holder === null) {
            take(owner);
            try {
                return await native[method](...args);
            } catch (err) {
                release();
                throw err;
            }
        }
        if (kind === 'end' && holder === owner) {
            try {
                return await native[method](...args);
            } finally {
                release();
            }
        }
        return native[method](...args);
    }

    return {
        /**
         * The binding as seen by one owner. Members outside the three query
         * methods are read through to the native object and bound to it.
         *
         * @param {string} owner
         * @param {{ live?: () => boolean }} [options] - `live` says whether the
         *   caller is still there; a statement whose caller left while it
         *   waited is refused rather than run
         * @returns {object}
         */
        forOwner(owner, options = {}) {
            const { live = () => true } = options;
            // An empty target on purpose: the node-api-dotnet proxy exposes
            // read-only members, and a Proxy over it would be held to their
            // invariants (see server/webApiLog.js).
            return new Proxy(
                {},
                {
                    get(_, prop) {
                        if (prop === 'ExecuteInsert') {
                            // A C# long, which the bridge may hand over as a
                            // BigInt; callers compare rowIds as numbers.
                            return async (...args) => Number(await run(owner, prop, args, live));
                        }
                        if (typeof prop === 'string' && GATED_METHODS.has(prop)) {
                            return (...args) => run(owner, prop, args, live);
                        }
                        const value = native[prop];
                        return typeof value === 'function' ? value.bind(native) : value;
                    },
                    has(_, prop) {
                        return prop in native;
                    }
                }
            );
        },

        /** @returns {string | null} */
        get holder() {
            return holder;
        },

        /**
         * The owner went away (a client whose link closed, or one that came
         * back on a new link): its transaction can never be finished, so it
         * is rolled back now rather than holding everyone else up until the
         * lease times out. A client back within that time used to carry on
         * inside it, and the timeout then rolled back its new writes too.
         *
         * @param {string} owner
         * @returns {Promise<void>}
         */
        abandon(owner) {
            // Its calls on the old link all failed; a statement on the new
            // one starts clean.
            rolledBack.delete(owner);
            return abandon(owner, 'whose link closed');
        },

        stats,

        /** Test seam and shutdown: drop the lease without touching the database. */
        reset() {
            rolledBack.clear();
            release();
        }
    };
}
