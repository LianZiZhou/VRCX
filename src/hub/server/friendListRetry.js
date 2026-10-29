/**
 * [hub] Load the friend list again after it failed on a session that still
 * works.
 *
 * Upstream signs out when the friend list fails to load; on the Hub that
 * sign-out is declined unless the session really is gone
 * (`signInAuthority.js`), and the list is loaded again from here, backing off,
 * until it loads or the Hub is signed out for real.
 *
 * A retry belongs to the sign-in it was armed for. Every sign-in starts its
 * own load (upstream's watcher on `isLoggedIn`), and that load has no
 * single-flight guard: a timer left over from before a sign-out and a sign-in
 * fired in the middle of it and fetched the whole friend list a second time
 * at once.
 */

import { watch } from 'vue';

/** The first retry, and the longest gap. */
export const FRIEND_RETRY_MIN_MS = 5000;
export const FRIEND_RETRY_MAX_MS = 120000;

/**
 * @param {object} options
 * @param {{ isLoggedIn: boolean, isFriendsLoaded: boolean }} options.watchState - reactive
 * @param {() => Promise<unknown>} options.load - upstream's `runInitFriendsListFlow`
 * @param {(message: string) => void} options.log
 * @param {number} [options.minMs]
 * @param {number} [options.maxMs]
 * @returns {{ retry: () => void, dispose: () => void }}
 */
export function createFriendListRetry(options) {
    const { watchState, load, log, minMs = FRIEND_RETRY_MIN_MS, maxMs = FRIEND_RETRY_MAX_MS } = options;
    let timer = null;
    let delay = minMs;

    const cancel = () => {
        clearTimeout(timer);
        timer = null;
        delay = minMs;
    };
    // Signed out or back in: that sign-in's own load is the one that counts.
    const stopWatching = watch(() => watchState.isLoggedIn, cancel, { flush: 'sync' });

    return {
        retry() {
            if (timer) {
                return;
            }
            timer = setTimeout(async () => {
                timer = null;
                if (!watchState.isLoggedIn || watchState.isFriendsLoaded) {
                    delay = minMs;
                    return;
                }
                delay = Math.min(delay * 2, maxMs);
                log('Loading the friend list again');
                try {
                    await load();
                } catch {
                    // It reports its own failure, and may ask to sign out again.
                }
            }, delay);
            timer.unref?.();
        },
        dispose() {
            stopWatching();
            cancel();
        }
    };
}
