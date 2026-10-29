/**
 * [hub] A friend list retry belongs to the sign-in it was armed for.
 */

import { reactive } from 'vue';

import { createFriendListRetry, FRIEND_RETRY_MIN_MS } from '../server/friendListRetry.js';

describe('friend list retry', () => {
    let retries = [];

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        for (const retry of retries) {
            retry.dispose();
        }
        retries = [];
        vi.useRealTimers();
    });

    /** @param {{ isLoggedIn: boolean, isFriendsLoaded: boolean }} watchState */
    function setup(watchState) {
        // A load that takes its time, as a large friend list does.
        const load = vi.fn(() => new Promise(() => {}));
        const retry = createFriendListRetry({ watchState, load, log: () => {} });
        retries.push(retry);
        return { load, retry };
    }

    it('loads again, backing off, while signed in without friends', async () => {
        const watchState = reactive({ isLoggedIn: true, isFriendsLoaded: false });
        const { load, retry } = setup(watchState);
        retry.retry();
        retry.retry();
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS);
        expect(load).toHaveBeenCalledTimes(1);
        retry.retry();
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS);
        expect(load).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS);
        expect(load).toHaveBeenCalledTimes(2);
    });

    it('does not start a second load next to the one a new sign-in started', async () => {
        const watchState = reactive({ isLoggedIn: true, isFriendsLoaded: false });
        const { load, retry } = setup(watchState);
        retry.retry();
        // Signed out and straight back in; upstream's watcher loads the list.
        watchState.isLoggedIn = false;
        watchState.isLoggedIn = true;
        load();
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS * 4);
        expect(load).toHaveBeenCalledTimes(1);
    });

    it('starts the next sign-in from the shortest delay', async () => {
        const watchState = reactive({ isLoggedIn: true, isFriendsLoaded: false });
        const { load, retry } = setup(watchState);
        retry.retry();
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS);
        expect(load).toHaveBeenCalledTimes(1);
        watchState.isLoggedIn = false;
        watchState.isLoggedIn = true;
        retry.retry();
        await vi.advanceTimersByTimeAsync(FRIEND_RETRY_MIN_MS);
        expect(load).toHaveBeenCalledTimes(2);
    });
});
