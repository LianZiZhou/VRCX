/**
 * [hub] One `snapshotDatabase()` in a process of its own, for the Hub.
 *
 *   node snapshot-child.js <source> <dest>
 *
 * Exits 0 once the copy is complete; otherwise prints why and exits 1. Built
 * beside `main.js` (see `src/vite.hub.config.js`); the Hub side is
 * `server/databaseCopy.js`, which says why it needs a process.
 */

import { snapshotDatabase } from './snapshot.js';

const [sourcePath, destPath] = process.argv.slice(2);
try {
    if (!sourcePath || !destPath) {
        throw new Error('usage: snapshot-child.js <source> <dest>');
    }
    await snapshotDatabase(sourcePath, destPath);
} catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
}
