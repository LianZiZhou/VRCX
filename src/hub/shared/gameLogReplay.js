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
 * A queue that runs each piece of work after the previous one has finished,
 * so a backlog that is still being replayed is not overtaken by live lines.
 * A failure is reported and does not hold up what comes after it.
 *
 * @param {(label: string, err: unknown) => void} onError
 * @returns {(label: string, work: () => unknown) => Promise<void>}
 */
export function createOrderedQueue(onError) {
    let tail = Promise.resolve();
    return (label, work) => {
        tail = tail.then(work).then(
            () => {},
            (err) => onError(label, err)
        );
        return tail;
    };
}
