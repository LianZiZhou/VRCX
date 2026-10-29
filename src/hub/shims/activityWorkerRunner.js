/**
 * [hub] Stub for `workers/activityWorkerRunner.js`.
 *
 * The real runner starts the activity worker with `new Worker(...)`, which
 * Node does not have. It also files each call's callbacks before it builds the
 * worker, so on the Hub every call left one entry behind and threw a fresh
 * ReferenceError. Sign-in starts the activity cache build, so that happened on
 * every sign-in, once per batch.
 *
 * The Hub has no use for the activity cache: mirrors compute their own. Running
 * the engine in-process instead would block the event loop on a multi-year
 * slice. So every task is refused, with nothing kept and nothing built.
 */

const unavailable = new Error('[hub] The activity worker is not available on the headless Hub');

/**
 * @param {string} _type
 * @param {any} _payload
 * @returns {Promise<never>}
 */
export function runActivityWorkerTask(_type, _payload) {
    return Promise.reject(unavailable);
}
