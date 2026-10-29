/**
 * [hub] Every mirror hears when the Hub signs in or out, however the clients
 * come and go in between.
 */

import { createSessionBroadcast } from '../server/sessionBroadcast.js';

/**
 * @param {{ loggedIn: boolean, userId: string | null }} state - what the Hub's session is now
 */
function setup(state) {
    const broadcasts = [];
    const sent = [];
    const server = {
        clientCount: 2,
        broadcast: async (event, data) => broadcasts.push([event, data]),
        sendTo: async (client, event, data) => sent.push([client.clientName, event, data])
    };
    const sessions = createSessionBroadcast({
        server,
        event: 'session',
        currentSession: async () => ({
            fingerprint: `${state.loggedIn}:${state.userId}:jar`,
            session: { loggedIn: state.loggedIn, userId: state.userId, displayName: null }
        }),
        log: () => {}
    });
    return { sessions, broadcasts, sent, server };
}

describe('session broadcast', () => {
    it('reaches every mirror when a client attaches just after the Hub signed back in', async () => {
        const state = { loggedIn: false, userId: 'usr_x' };
        const { sessions, broadcasts, sent } = setup(state);
        await sessions.broadcastIfChanged();
        expect(broadcasts).toEqual([['session', { loggedIn: false, userId: 'usr_x', displayName: null }]]);

        // Signed back in; mirror C's link comes back before the next tick.
        state.loggedIn = true;
        await sessions.sendTo({ clientName: 'C' });
        expect(sent).toEqual([['C', 'session', { loggedIn: true, userId: 'usr_x', displayName: null }]]);

        // The tick still tells A and B.
        await sessions.broadcastIfChanged();
        expect(broadcasts.at(-1)).toEqual(['session', { loggedIn: true, userId: 'usr_x', displayName: null }]);
    });

    it('says nothing when nothing changed, or nobody is there', async () => {
        const state = { loggedIn: true, userId: 'usr_x' };
        const { sessions, broadcasts, server } = setup(state);
        await sessions.broadcastIfChanged();
        await sessions.broadcastIfChanged();
        expect(broadcasts).toHaveLength(1);
        server.clientCount = 0;
        state.loggedIn = false;
        await sessions.broadcastIfChanged();
        expect(broadcasts).toHaveLength(1);
    });
});
