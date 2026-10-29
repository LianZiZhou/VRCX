/**
 * [hub] Replaying game log data in the order it happened.
 *
 * The Hub processes what clients uplink, and every mirror processes the
 * Hub's echo of it. Both build the current instance from it: a `location`
 * entry starts a new player list, the joins after it fill it. So the entries
 * have to be handled one after another, each finished before the next, which
 * is what upstream's own start-up replay does
 * (`gameLogCoordinator.js#updateGameLog`). Fired without waiting, the joins
 * after a `location` landed in the previous instance's list while the new
 * location was still being set up, and the Hub wrote the wrong rows.
 */

/**
 * @param {object[]} entries - parsed entries, as `gameLogService.getAll()` returns them
 * @param {(gameLog: object, location: string) => Promise<unknown> | unknown} addEntry - `addGameLogEntry`
 * @returns {Promise<void>}
 */
export async function replayGameLogBacklog(entries, addEntry) {
    let location = '';
    for (const gameLog of entries) {
        if (gameLog?.type === 'location') {
            location = gameLog.location;
        }
        await addEntry(gameLog, location);
    }
}

/**
 * Raw game log lines, one finished before the next starts, for the same
 * reason as the backlog: one frame can hold a `location` and the joins after
 * it (a reconnect flushes everything that waited as one frame, and a Linux
 * poll sends a whole tick). Started all at once, the joins went into the
 * previous instance's list and the old instance was closed twice.
 *
 * @param {string[]} lines - raw JSON strings, exactly as LogWatcher produced them
 * @param {(line: string) => Promise<unknown> | unknown} addEvent - `addGameLogEvent`
 * @returns {Promise<void>}
 */
export async function replayGameLogLines(lines, addEvent) {
    for (const line of Array.isArray(lines) ? lines : []) {
        await addEvent(line);
    }
}

/**
 * A queue that runs each piece of work after the previous one has finished,
 * so a backlog that is still being replayed is not overtaken by live lines.
 * A failure is reported and does not hold up what comes after it.
 *
 * `drain()` settles once everything queued so far has, so a shutdown can
 * finish what it took before it goes.
 *
 * @param {(label: string, err: unknown) => void} onError
 * @returns {((label: string, work: () => unknown) => Promise<void>) & { drain: () => Promise<void> }}
 */
export function createOrderedQueue(onError) {
    let tail = Promise.resolve();
    const run = (label, work) => {
        tail = tail.then(work).then(
            () => {},
            (err) => onError(label, err)
        );
        return tail;
    };
    run.drain = () => tail;
    return run;
}
