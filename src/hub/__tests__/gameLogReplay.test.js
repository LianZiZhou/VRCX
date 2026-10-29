/**
 * [hub] Game log data is replayed in the order it happened, each entry
 * finished before the next.
 */

import { createOrderedQueue, replayGameLogBacklog } from '../shared/gameLogReplay.js';
import { summarizeDatabase } from '../migrate/snapshot.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('backlog replay', () => {
    it('finishes each entry before the next, with the location it belongs to', async () => {
        const log = [];
        let current = '';
        // Like addGameLogEntry: a `location` takes a while to set up, and a
        // join goes into whatever list is current when it runs.
        const addEntry = async (gameLog, location) => {
            if (gameLog.type === 'location') {
                await tick();
                current = gameLog.location;
                log.push(`at ${current}`);
                return;
            }
            log.push(`${gameLog.displayName} joined ${current} (${location})`);
        };
        await replayGameLogBacklog(
            [
                { type: 'location', location: 'wrld_a' },
                { type: 'player-joined', displayName: 'x' },
                { type: 'location', location: 'wrld_b' },
                { type: 'player-joined', displayName: 'z' }
            ],
            addEntry
        );
        expect(log).toEqual(['at wrld_a', 'x joined wrld_a (wrld_a)', 'at wrld_b', 'z joined wrld_b (wrld_b)']);
    });
});

describe('ordered queue', () => {
    it('runs work one piece after another, and carries on past a failure', async () => {
        const errors = [];
        const done = [];
        const inOrder = createOrderedQueue((label, err) => errors.push([label, err.message]));
        inOrder('backlog', async () => {
            await tick();
            await tick();
            done.push('backlog');
        });
        inOrder('broken', async () => {
            throw new Error('bad line');
        });
        await inOrder('live', () => done.push('live'));
        expect(done).toEqual(['backlog', 'live']);
        expect(errors).toEqual([['broken', 'bad line']]);
    });
});

describe('database summary', () => {
    it('reads rows by position, so the .NET binding can answer as well as node:sqlite', async () => {
        const answers = {
            configs: [
                ['config:vrcx_databaseversion', '18'],
                ['config:lastuserloggedin', 'usr_a']
            ],
            sqlite_master: [['usr1258d2745faa400bad8ff93771a4bd0f_feed_gps']],
            cookies: [[120]],
            journal_mode: [['wal']]
        };
        const query = async (sql) => {
            const key = Object.keys(answers).find((name) => sql.includes(name));
            return answers[key];
        };
        const summary = await summarizeDatabase(query, 4096);
        expect(summary).toEqual({
            bytes: 4096,
            schemaVersion: 18,
            users: ['usr_1258d274-5faa-400b-ad8f-f93771a4bd0f'],
            lastUser: 'usr_a',
            hasCookies: true,
            journalMode: 'wal'
        });
    });

    it('treats a missing table as empty', async () => {
        const summary = await summarizeDatabase(() => {
            throw new Error('no such table');
        }, 0);
        expect(summary).toMatchObject({ schemaVersion: null, users: [], lastUser: null, hasCookies: false });
    });
});
