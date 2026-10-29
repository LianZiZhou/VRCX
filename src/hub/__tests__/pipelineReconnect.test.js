/**
 * [hub] `initWebsocket()` tries again when the pipeline token fetch fails,
 * and a closed pipeline socket is reopened with a back-off.
 *
 * Upstream gave up after one failed `GET auth`: a network blip that outlasted
 * the five-second close-retry left the pipeline down until the hourly friends
 * refresh, or the person clicking it, called `reconnectWebSocket()`. And that
 * close-retry was a fixed five seconds, for ever. Both the Hub and a
 * standalone desktop client go through this path.
 */

import { vi } from 'vitest';

vi.mock('../../services/request.js', () => ({
    request: vi.fn()
}));

const friendStore = { refreshFriends: vi.fn() };
const notificationStore = { refreshNotifications: vi.fn() };
vi.mock('../../stores', () => ({
    useFriendStore: () => friendStore,
    useNotificationStore: () => notificationStore,
    useUserStore: () => ({ cachedUsers: new Map() }),
    useGalleryStore: () => ({}),
    useGroupStore: () => ({}),
    useInstanceStore: () => ({}),
    useSharedFeedStore: () => ({}),
    useUiStore: () => ({})
}));

import { request } from '../../services/request.js';
import { startHubRuntime } from '../bootstrap/core.js';
import { closeWebSocket, initWebsocket } from '../../services/websocket.js';
import { watchState } from '../../services/watchState.js';

// The back-off lives in module state; a day between tests starts each afresh.
let epoch = Date.now();

beforeEach(() => {
    vi.useFakeTimers();
    epoch += 24 * 60 * 60 * 1000;
    vi.setSystemTime(epoch);
    request.mockReset();
    watchState.isLoggedIn = true;
    watchState.isFriendsLoaded = true;
});

afterEach(async () => {
    // Drain any retry still scheduled so it cannot leak into the next test.
    watchState.isLoggedIn = false;
    watchState.isFriendsLoaded = false;
    closeWebSocket();
    await vi.runOnlyPendingTimersAsync();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('pipeline token fetch', () => {
    it('is retried after a failure, and stops once it goes through', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        request.mockRejectedValueOnce(new Error('Error Message: {}\nEndpoint: "auth"'));
        request.mockRejectedValueOnce(new Error('Error Message: {}\nEndpoint: "auth"'));
        // Not `ok`, so no socket is opened; that is enough to end the chain.
        request.mockResolvedValue({ ok: false });

        await initWebsocket();
        expect(request).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5000);
        expect(request).toHaveBeenCalledTimes(2);

        // Backing off: twice as long the second time.
        await vi.advanceTimersByTimeAsync(5000);
        expect(request).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(5000);
        expect(request).toHaveBeenCalledTimes(3);

        await vi.advanceTimersByTimeAsync(20000);
        expect(request).toHaveBeenCalledTimes(3);
        expect(errors).toHaveBeenCalledTimes(2);
        errors.mockRestore();
    });

    it('is not retried once the user has signed out', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        request.mockRejectedValue(new Error('down'));

        await initWebsocket();
        expect(request).toHaveBeenCalledTimes(1);

        watchState.isLoggedIn = false;
        await vi.advanceTimersByTimeAsync(20000);
        expect(request).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
    });
});

describe('pipeline socket close', () => {
    /**
     * @param {(socket: object) => void} behave - what each socket does once built
     * @returns {object[]} every socket built
     */
    function stubSockets(behave) {
        const built = [];
        vi.stubGlobal(
            'WebSocket',
            class {
                constructor() {
                    built.push(this);
                    behave(this);
                }
                close() {}
            }
        );
        return built;
    }

    beforeEach(() => {
        friendStore.refreshFriends.mockReset();
        notificationStore.refreshNotifications.mockReset();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        request.mockResolvedValue({ ok: true, token: 't' });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('backs off while VRChat keeps accepting sockets and dropping them', async () => {
        const built = stubSockets((socket) => {
            queueMicrotask(() => socket.onopen?.());
            setTimeout(() => socket.onclose?.({ code: 1006, reason: '' }), 1000);
        });

        await initWebsocket();
        await vi.advanceTimersByTimeAsync(120_000);

        // Reopened 5, 10, 20 and 40 s after each drop; a fixed five seconds
        // made twenty sockets, each refreshing every friend.
        expect(built).toHaveLength(5);
        expect(friendStore.refreshFriends).toHaveBeenCalledTimes(4);
    });

    it('is not reopened by the Hub watchdog while it backs off', async () => {
        const built = stubSockets((socket) => {
            queueMicrotask(() => socket.onopen?.());
            setTimeout(() => socket.onclose?.({ code: 1006, reason: '' }), 1000);
        });
        // Just enough store graph for the runtime to start its watchdog.
        const stores = {
            updateLoop: { updateLoop: () => {} },
            vrcx: { waitForDatabaseInit: async () => true },
            user: { currentUser: { id: 'usr_x' } },
            auth: { migrateStoredUsers: async () => {}, autoLoginAfterMounted: async () => {} }
        };
        const shutdown = new AbortController();
        try {
            await startHubRuntime(stores, { signal: shutdown.signal });
            await initWebsocket();
            // Only reopens count; whether the first open refreshes depends on
            // how the previous test's socket closed.
            friendStore.refreshFriends.mockClear();
            await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        } finally {
            shutdown.abort();
        }

        // Reopened 5, 10, 20, 40, 80 and 160 s after each drop, the next due
        // at five minutes. The watchdog reopening it every grace period as
        // well made a friend refresh every minute and a half, for ever.
        expect(built).toHaveLength(7);
        expect(friendStore.refreshFriends).toHaveBeenCalledTimes(6);
    });

    it('reconnects once per error, not once per close it reports', async () => {
        // A Chromium socket error calls `onclose` itself, then closes for real.
        stubSockets((socket) => {
            setTimeout(() => {
                socket.onerror?.();
                socket.onclose?.({ code: 1006, reason: '' });
            }, 0);
        });

        await initWebsocket();
        await vi.advanceTimersByTimeAsync(120_000);

        expect(request).toHaveBeenCalledTimes(5);
    });

    it('is quick again after a socket that lasted', async () => {
        let lifetime = 1000;
        const built = stubSockets((socket) => {
            queueMicrotask(() => socket.onopen?.());
            setTimeout(() => socket.onclose?.({ code: 1006, reason: '' }), lifetime);
        });

        await initWebsocket();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(built).toHaveLength(3);

        // The third one stays up for ten minutes, then drops.
        lifetime = 10 * 60 * 1000;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(built).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(built).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(5000);
        expect(built).toHaveLength(5);
    });
});
