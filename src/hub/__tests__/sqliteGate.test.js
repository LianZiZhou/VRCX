/**
 * [hub] One SQLite connection, many writers: a transaction belongs to whoever
 * began it until they end it.
 */

import { classifyStatement, createSqliteGate } from '../server/sqliteGate.js';

/**
 * A native binding that records statements in the order they reached it.
 */
function createFakeNative() {
    const statements = [];
    return {
        statements,
        async ExecuteJson(sql) {
            statements.push(sql);
            return '[]';
        },
        async ExecuteNonQuery(sql) {
            statements.push(sql);
            return 1;
        },
        async ExecuteInsert(sql) {
            statements.push(sql);
            // A C# long, as node-api-dotnet may deliver it.
            return 7n;
        },
        Init() {
            return 'init';
        },
        readOnlyValue: 42
    };
}

/** Let every pending microtask and immediate run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('statement classification', () => {
    it('recognises the transaction keywords and nothing else', () => {
        expect(classifyStatement('BEGIN')).toBe('begin');
        expect(classifyStatement('  begin transaction')).toBe('begin');
        expect(classifyStatement('COMMIT')).toBe('end');
        expect(classifyStatement('rollback')).toBe('end');
        expect(classifyStatement('END TRANSACTION')).toBe('end');
        expect(classifyStatement('SELECT 1')).toBe('other');
        expect(classifyStatement('INSERT INTO beginnings VALUES (1)')).toBe('other');
        expect(classifyStatement(undefined)).toBe('other');
    });
});

describe('sqlite gate', () => {
    it('reads other members through to the native binding', () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        const view = gate.forOwner('hub');
        expect(view.Init()).toBe('init');
        expect(view.readOnlyValue).toBe(42);
        expect('ExecuteJson' in view).toBe(true);
    });

    it('lets single statements from different owners interleave freely', async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        const a = gate.forOwner('a');
        const b = gate.forOwner('b');
        await Promise.all([a.ExecuteJson('SELECT 1'), b.ExecuteNonQuery('INSERT 1'), a.ExecuteJson('SELECT 2')]);
        expect(native.statements).toEqual(['SELECT 1', 'INSERT 1', 'SELECT 2']);
        expect(gate.stats.waits).toBe(0);
    });

    it('holds inserts during a transaction too, and returns their rowid as a number', async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        const a = gate.forOwner('a');
        const hub = gate.forOwner('hub');

        await a.ExecuteNonQuery('BEGIN');
        const insert = hub.ExecuteInsert('INSERT INTO feed VALUES (1)');
        await settle();
        expect(native.statements).toEqual(['BEGIN']);
        await a.ExecuteNonQuery('COMMIT');
        await expect(insert).resolves.toBe(7);
        expect(native.statements).toEqual(['BEGIN', 'COMMIT', 'INSERT INTO feed VALUES (1)']);
    });

    it("holds everyone else's statements until the transaction ends", async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        const a = gate.forOwner('a');
        const b = gate.forOwner('b');
        const hub = gate.forOwner('hub');

        await a.ExecuteNonQuery('BEGIN');
        expect(gate.holder).toBe('a');

        const others = [b.ExecuteNonQuery('DELETE FROM t'), hub.ExecuteJson('SELECT * FROM t')];
        await settle();
        // B and the Hub are waiting; A's own statements keep flowing.
        await a.ExecuteNonQuery('INSERT INTO t VALUES (1)');
        expect(native.statements).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)']);

        await a.ExecuteNonQuery('COMMIT');
        await Promise.all(others);
        expect(native.statements).toEqual([
            'BEGIN',
            'INSERT INTO t VALUES (1)',
            'COMMIT',
            'DELETE FROM t',
            'SELECT * FROM t'
        ]);
        expect(gate.holder).toBeNull();
        expect(gate.stats.waits).toBe(2);
    });

    it('serialises two transactions instead of interleaving them', async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        const a = gate.forOwner('a');
        const b = gate.forOwner('b');

        const first = (async () => {
            await a.ExecuteNonQuery('BEGIN');
            await settle();
            await a.ExecuteNonQuery('DELETE FROM s WHERE user = a');
            await settle();
            await a.ExecuteNonQuery('INSERT INTO s VALUES (a)');
            await a.ExecuteNonQuery('COMMIT');
        })();
        const second = (async () => {
            await b.ExecuteNonQuery('BEGIN');
            await b.ExecuteNonQuery('DELETE FROM s WHERE user = b');
            await b.ExecuteNonQuery('ROLLBACK');
        })();
        await Promise.all([first, second]);

        expect(native.statements).toEqual([
            'BEGIN',
            'DELETE FROM s WHERE user = a',
            'INSERT INTO s VALUES (a)',
            'COMMIT',
            'BEGIN',
            'DELETE FROM s WHERE user = b',
            'ROLLBACK'
        ]);
        expect(gate.stats.leases).toBe(2);
    });

    it('releases the lease when BEGIN itself fails', async () => {
        const native = createFakeNative();
        native.ExecuteNonQuery = async (sql) => {
            if (sql === 'BEGIN') {
                throw new Error('cannot start a transaction within a transaction');
            }
            native.statements.push(sql);
            return 1;
        };
        const gate = createSqliteGate(native);
        await expect(gate.forOwner('a').ExecuteNonQuery('BEGIN')).rejects.toThrow(/within a transaction/);
        expect(gate.holder).toBeNull();
    });

    it('rolls back a lease nobody released', async () => {
        const native = createFakeNative();
        let fire;
        const gate = createSqliteGate(native, {
            leaseTimeoutMs: 1,
            setTimer: (fn) => {
                fire = fn;
                return 1;
            },
            clearTimer: () => {},
            log: () => {}
        });
        const a = gate.forOwner('a');
        const b = gate.forOwner('b');
        await a.ExecuteNonQuery('BEGIN');
        const blocked = b.ExecuteNonQuery('SELECT 1');
        await settle();
        expect(native.statements).toEqual(['BEGIN']);

        await fire();
        await blocked;
        expect(native.statements).toEqual(['BEGIN', 'ROLLBACK', 'SELECT 1']);
        expect(gate.stats.forcedRollbacks).toBe(1);
        expect(gate.holder).toBeNull();
    });

    it('refuses the rest of a transaction the lease timer rolled back', async () => {
        const native = createFakeNative();
        let fire;
        const gate = createSqliteGate(native, {
            setTimer: (fn) => {
                fire = fn;
                return 1;
            },
            clearTimer: () => {},
            log: () => {}
        });
        const m = gate.forOwner('m');
        await m.ExecuteNonQuery('BEGIN', null);
        await m.ExecuteNonQuery('DELETE FROM s WHERE user_id = 1', null);
        // The owner stalled past the lease; its link is still open.
        await fire();

        // Run on their own, these would autocommit over the restored rows.
        await expect(m.ExecuteNonQuery('INSERT OR REPLACE INTO s VALUES (1)', null)).rejects.toThrow(/rolled back/);
        await expect(m.ExecuteNonQuery('COMMIT', null)).rejects.toThrow(/rolled back/);
        expect(native.statements).toEqual(['BEGIN', 'DELETE FROM s WHERE user_id = 1', 'ROLLBACK']);

        // Once told, the owner is back to normal.
        await m.ExecuteNonQuery('INSERT INTO t VALUES (2)', null);
        expect(native.statements.at(-1)).toBe('INSERT INTO t VALUES (2)');
    });

    it("answers the owner's own ROLLBACK after a forced one, and lets a new BEGIN start clean", async () => {
        const native = createFakeNative();
        let fire;
        const gate = createSqliteGate(native, {
            setTimer: (fn) => {
                fire = fn;
                return 1;
            },
            clearTimer: () => {},
            log: () => {}
        });
        const m = gate.forOwner('m');
        await m.ExecuteNonQuery('BEGIN', null);
        await fire();
        await expect(m.ExecuteNonQuery('ROLLBACK', null)).resolves.toBe(0);
        expect(native.statements).toEqual(['BEGIN', 'ROLLBACK']);

        // Rolled back again, and this time the owner simply starts over.
        await m.ExecuteNonQuery('BEGIN', null);
        await fire();
        await m.ExecuteNonQuery('BEGIN', null);
        await m.ExecuteNonQuery('INSERT INTO t VALUES (3)', null);
        expect(gate.holder).toBe('m');
        expect(native.statements).toEqual([
            'BEGIN',
            'ROLLBACK',
            'BEGIN',
            'ROLLBACK',
            'BEGIN',
            'INSERT INTO t VALUES (3)'
        ]);
    });
});

describe('a lease whose owner went away', () => {
    it('is rolled back at once when the owner leaves', async () => {
        const native = createFakeNative();
        const lines = [];
        const gate = createSqliteGate(native, { log: (line) => lines.push(line) });
        const client = gate.forOwner('client-a');
        const hub = gate.forOwner('hub');

        await client.ExecuteNonQuery('BEGIN', null);
        const waiting = hub.ExecuteNonQuery('INSERT INTO hub_rows VALUES (1)', null);
        await settle();
        expect(native.statements).toEqual(['BEGIN']);

        await gate.abandon('client-a');
        await waiting;
        expect(native.statements).toEqual(['BEGIN', 'ROLLBACK', 'INSERT INTO hub_rows VALUES (1)']);
        expect(gate.holder).toBeNull();
        expect(lines.at(-1)).toMatch(/client-a whose link closed/);
    });

    it('leaves another owner alone', async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        await gate.forOwner('client-a').ExecuteNonQuery('BEGIN', null);
        await gate.abandon('client-b');
        expect(gate.holder).toBe('client-a');
        expect(native.statements).toEqual(['BEGIN']);
    });

    it('does not hand the lease to a BEGIN whose caller left while it waited', async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        let cAlive = true;
        const a = gate.forOwner('client-a');
        const c = gate.forOwner('client-c', { live: () => cAlive });

        await a.ExecuteNonQuery('BEGIN', null);
        const staleBegin = c.ExecuteNonQuery('BEGIN', null);
        const staleWrite = c.ExecuteNonQuery('INSERT INTO memos VALUES (1)', null);
        staleBegin.catch(() => {});
        staleWrite.catch(() => {});
        await settle();

        // C's link closes; abandoning it does nothing, since A holds the lease.
        cAlive = false;
        await gate.abandon('client-c');
        expect(gate.holder).toBe('client-a');

        await a.ExecuteNonQuery('COMMIT', null);
        await expect(staleBegin).rejects.toThrow(/went away/);
        await expect(staleWrite).rejects.toThrow(/went away/);
        expect(gate.holder).toBeNull();
        expect(native.statements).toEqual(['BEGIN', 'COMMIT']);
    });

    it("refuses a closed link's statement that wakes inside its own new link's transaction", async () => {
        const native = createFakeNative();
        const gate = createSqliteGate(native);
        let oldLinkAlive = true;
        const a = gate.forOwner('client-a');
        const oldLink = gate.forOwner('client-c', { live: () => oldLinkAlive });
        const newLink = gate.forOwner('client-c');

        await a.ExecuteNonQuery('BEGIN', null);
        const stale = oldLink.ExecuteNonQuery('INSERT INTO memos VALUES (1)', null);
        stale.catch(() => {});
        await settle();
        oldLinkAlive = false;
        // Back on a new link before A finishes: the same owner, a new caller.
        const fresh = newLink.ExecuteNonQuery('BEGIN', null);
        await a.ExecuteNonQuery('COMMIT', null);
        await fresh;

        await expect(stale).rejects.toThrow(/went away/);
        expect(gate.holder).toBe('client-c');
        expect(native.statements).toEqual(['BEGIN', 'COMMIT', 'BEGIN']);
    });

    it('never drops a lease the next owner took after a forced rollback', async () => {
        let rollback;
        const native = createFakeNative();
        native.ExecuteNonQuery = async (sql) => {
            native.statements.push(sql);
            if (sql === 'ROLLBACK') {
                await new Promise((resolve) => {
                    rollback = resolve;
                });
            }
            return 1;
        };
        const timers = [];
        const gate = createSqliteGate(native, {
            setTimer: (fn) => {
                timers.push(fn);
                return timers.length;
            },
            clearTimer: () => {}
        });
        const a = gate.forOwner('a');
        const b = gate.forOwner('b');

        await a.ExecuteNonQuery('BEGIN', null);
        timers[0]();
        await settle();
        // A's own COMMIT lands while the forced rollback is out: it is refused,
        // since the rollback wins, and B waits for the rollback to finish.
        await expect(a.ExecuteNonQuery('COMMIT', null)).rejects.toThrow(/rolled back/);
        const bBegin = b.ExecuteNonQuery('BEGIN', null);
        await settle();
        expect(gate.holder).toBe('a');
        rollback();
        await bBegin;
        expect(gate.holder).toBe('b');
        await settle();
        expect(gate.holder).toBe('b');
    });
});
