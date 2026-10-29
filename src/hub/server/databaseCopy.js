/**
 * [hub] A consistent copy of the Hub's own database, made in another process.
 *
 * The Hub cannot make it in its own process. Through the .NET connection the
 * copy is one synchronous call (`VACUUM INTO`), which stops the event loop
 * for as long as the copy takes: no pongs, no frames, no timers, so every
 * link -- the backup's own included -- gives up on a Hub with a large
 * database on slow storage. Through `node:sqlite` it would be a second copy of
 * SQLite in the process that holds the file open, which SQLite documents as a
 * way to corrupt it (see `migrate/snapshot.js`).
 *
 * A child process is neither: it is the same situation as the migration tool
 * beside a running desktop VRCX, and the Hub only waits for it to exit.
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';

/** Beside `main.js` in the bundle; see `src/vite.hub.config.js`. */
export const SNAPSHOT_CHILD_FILE = 'snapshot-child.js';

/** Longer than any real copy takes; a stuck child is killed rather than waited for. */
export const COPY_TIMEOUT_MS = 15 * 60 * 1000;

/** Enough of the child's stderr to say why it failed. */
const MAX_REASON_CHARS = 2000;

/**
 * @param {string} sourcePath - the live database
 * @param {string} destPath - overwritten if present
 * @param {{ entry?: string, timeoutMs?: number }} [options] - `entry` is the
 *   child script; by default the one beside the Hub's own entry point
 * @returns {Promise<void>} resolves once the copy is complete
 */
export function copyDatabaseInChild(sourcePath, destPath, options = {}) {
    const { entry = join(dirname(process.argv[1] ?? ''), SNAPSHOT_CHILD_FILE), timeoutMs = COPY_TIMEOUT_MS } = options;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [entry, sourcePath, destPath], {
            stdio: ['ignore', 'ignore', 'pipe'],
            timeout: timeoutMs,
            windowsHide: true
        });
        let reason = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
            reason = (reason + chunk).slice(0, MAX_REASON_CHARS);
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code === 0) {
                resolve();
                return;
            }
            const how = signal ? `was stopped (${signal})` : `exited with ${code}`;
            reject(new Error(`Database copy ${how}: ${reason.trim() || 'no reason given'}`));
        });
    });
}
