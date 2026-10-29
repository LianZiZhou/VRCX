/**
 * [hub] Tell the clients who the Hub is signed in as.
 *
 * Sent to each client as it attaches and broadcast when it changes, so a
 * mirror can re-fetch the user once the Hub has signed back in, and a mirror
 * on the login page knows there is a session to take over.
 *
 * The broadcast is deduplicated on a fingerprint of the session; a send to
 * one client does not touch it. It once did, and a client attaching just
 * after the Hub signed back in took the change for itself: the next tick saw
 * nothing new, and every other mirror went on believing the Hub was signed
 * out until its own link reconnected.
 */

/**
 * @typedef {{ fingerprint: string, session: object }} SessionSnapshot
 */

/**
 * @param {object} options
 * @param {{ clientCount: number, broadcast: (event: string, data: any) => Promise<unknown>,
 *           sendTo: (client: object, event: string, data: any) => Promise<unknown> }} options.server
 * @param {string} options.event - `EventType.SESSION`
 * @param {() => Promise<SessionSnapshot>} options.currentSession
 * @param {(message: string, detail?: any) => void} options.log
 * @returns {{ broadcastIfChanged: () => Promise<void>, sendTo: (client: object) => Promise<void> }}
 */
export function createSessionBroadcast({ server, event, currentSession, log }) {
    let lastBroadcast = null;
    return {
        async broadcastIfChanged() {
            if (!server.clientCount) {
                return;
            }
            try {
                const { fingerprint, session } = await currentSession();
                if (fingerprint === lastBroadcast) {
                    return;
                }
                lastBroadcast = fingerprint;
                await server.broadcast(event, session);
            } catch (err) {
                log('Failed to broadcast session state', err);
            }
        },
        async sendTo(client) {
            try {
                const { session } = await currentSession();
                await server.sendTo(client, event, session);
            } catch (err) {
                log('Failed to send session state to a client', err);
            }
        }
    };
}
