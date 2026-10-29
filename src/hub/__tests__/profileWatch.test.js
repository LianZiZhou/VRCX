/**
 * [hub] The Hub keeps the bio log: it processes the profiles its clients
 * fetch, and refreshes friends' profiles itself.
 */

import { createProfileWatch, presenceUserId, profileUserIdFromRequest } from '../server/profileWatch.js';

const API = 'https://api.vrchat.cloud/api/1';

/** @param {string} type @param {string} userId */
const pipeline = (type, userId) => JSON.stringify({ type, content: JSON.stringify({ userId }) });

/** @param {object} profile */
const profileResult = (profile) => ({ status: 200, message: JSON.stringify(profile) });

function setup(options = {}) {
    let time = 0;
    const applied = [];
    const fetched = [];
    const marked = [];
    const watch = createProfileWatch({
        applyProfile: (json) => applied.push(json),
        fetchProfile: async (userId) => {
            fetched.push(userId);
            if (options.fetchFails) {
                throw new Error('429');
            }
        },
        markFetched: (userId) => marked.push(userId),
        isFriend: options.isFriend ?? ((userId) => userId !== 'usr_stranger'),
        canFetch: () => options.canFetch?.() ?? true,
        refreshMs: 1000,
        spacingMs: 10,
        now: () => time
    });
    return { watch, applied, fetched, marked, advance: (ms) => (time += ms) };
}

describe('profile requests', () => {
    it('recognises a public profile GET and nothing else', () => {
        expect(profileUserIdFromRequest({ url: `${API}/profile/usr_a`, method: 'GET' })).toBe('usr_a');
        expect(profileUserIdFromRequest(JSON.stringify({ url: `${API}/profile/usr_a` }))).toBe('usr_a');
        expect(profileUserIdFromRequest({ url: `${API}/profile/usr_a/private` })).toBeNull();
        expect(profileUserIdFromRequest({ url: `${API}/profile/usr_a`, method: 'PUT' })).toBeNull();
        expect(profileUserIdFromRequest({ url: `${API}/users/usr_a` })).toBeNull();
        expect(profileUserIdFromRequest('not json')).toBeNull();
    });

    it('reads the friend a presence message is about', () => {
        expect(presenceUserId(pipeline('friend-location', 'usr_a'))).toBe('usr_a');
        expect(presenceUserId(pipeline('notification', 'usr_a'))).toBeNull();
        expect(presenceUserId('{')).toBeNull();
    });
});

describe('profile watch', () => {
    it('processes a profile a client fetched, on the Hub, and marks it fetched', () => {
        const { watch, applied, marked } = setup();
        watch.observeClientCall(
            'WebApi',
            'Execute',
            [{ url: `${API}/profile/usr_a`, method: 'GET' }],
            profileResult({ id: 'usr_a', bio: 'new' })
        );
        expect(applied).toHaveLength(1);
        expect(applied[0]).toMatchObject({ id: 'usr_a', bio: 'new' });
        expect(typeof applied[0].$lastFetch).toBe('number');
        expect(marked).toEqual(['usr_a']);
        expect(watch.stats.fromClients).toBe(1);
    });

    it('leaves alone what is not a successful profile answer', () => {
        const { watch, applied } = setup();
        const request = [{ url: `${API}/profile/usr_a`, method: 'GET' }];
        watch.observeClientCall('WebApi', 'Execute', request, { status: 404, message: '{}' });
        watch.observeClientCall('WebApi', 'Execute', request, { status: 200, message: 'not json' });
        // An answer about someone else is not this profile.
        watch.observeClientCall('WebApi', 'Execute', request, profileResult({ id: 'usr_b' }));
        watch.observeClientCall('SQLite', 'Execute', request, profileResult({ id: 'usr_a' }));
        expect(applied).toEqual([]);
    });

    it('refreshes a friend who shows up in the pipeline, at most once per interval, a few at a time', async () => {
        const { watch, fetched, marked, advance } = setup();
        watch.onPipeline(pipeline('friend-online', 'usr_a'));
        watch.onPipeline(pipeline('friend-location', 'usr_a'));
        watch.onPipeline(pipeline('friend-location', 'usr_b'));
        watch.onPipeline(pipeline('friend-location', 'usr_stranger'));
        await vi.waitFor(() => expect(fetched).toEqual(['usr_a', 'usr_b']));
        expect(marked).toEqual(['usr_a', 'usr_b']);

        // Within the interval: not again.
        advance(500);
        watch.onPipeline(pipeline('friend-update', 'usr_a'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(fetched).toEqual(['usr_a', 'usr_b']);

        advance(600);
        watch.onPipeline(pipeline('friend-update', 'usr_a'));
        await vi.waitFor(() => expect(fetched).toEqual(['usr_a', 'usr_b', 'usr_a']));
        watch.dispose();
    });

    it('counts a profile a client fetched as fresh', async () => {
        const { watch, fetched } = setup();
        watch.observeClientCall('WebApi', 'Execute', [{ url: `${API}/profile/usr_a` }], profileResult({ id: 'usr_a' }));
        watch.onPipeline(pipeline('friend-online', 'usr_a'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(fetched).toEqual([]);
    });

    it('does not remember strangers whose profile a client fetched', async () => {
        const friends = new Set();
        const { watch, fetched, marked } = setup({ isFriend: (userId) => friends.has(userId) });
        watch.observeClientCall('WebApi', 'Execute', [{ url: `${API}/profile/usr_s` }], profileResult({ id: 'usr_s' }));
        expect(marked).toEqual(['usr_s']);

        // Had the stranger been remembered, this would not be due yet.
        friends.add('usr_s');
        watch.onPipeline(pipeline('friend-online', 'usr_s'));
        await vi.waitFor(() => expect(fetched).toEqual(['usr_s']));
        watch.dispose();
    });

    it('does not fetch while signed out, and does not mark a failed fetch', async () => {
        const signedOut = setup({ canFetch: () => false });
        signedOut.watch.onPipeline(pipeline('friend-online', 'usr_a'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(signedOut.fetched).toEqual([]);
        signedOut.watch.dispose();

        const failing = setup({ fetchFails: true });
        failing.watch.onPipeline(pipeline('friend-online', 'usr_a'));
        await vi.waitFor(() => expect(failing.fetched).toEqual(['usr_a']));
        expect(failing.marked).toEqual([]);
        expect(failing.watch.stats.failed).toBe(1);
        failing.watch.dispose();
    });
});
