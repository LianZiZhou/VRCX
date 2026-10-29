/**
 * [hub] Mirror-client side of the Hub link.
 *
 * Runs inside the VRCX renderer (CefSharp or Electron) and, in tests, in Node.
 * All three provide a global `WebSocket` and Web Crypto, so this module uses
 * those rather than any Node-specific library — nothing here may pull in a Node
 * builtin, or it would break the browser bundle.
 *
 * Handshake (see `shared/secureChannel.js` for why it is done this way):
 *
 *   -> hello      plaintext, protocol version + our random nonce
 *   <- challenge  plaintext, the Hub's random nonce
 *      ...both sides now derive per-direction AES-GCM keys from the token...
 *   -> auth       sealed; being able to produce it is the proof we hold the token
 *   <- welcome    sealed; Hub identity and database schema version
 *
 * After that every frame in both directions is sealed.
 */

import { decodeFrame, encodeFrame, FrameType, PROTOCOL_VERSION } from '../shared/protocol.js';
import { recordLinkFrame } from './socketInspector.js';
import {
    buildAuthProof,
    ChannelSecurityError,
    createOpener,
    createSealer,
    deriveChannelKeys,
    randomNonce
} from '../shared/secureChannel.js';

/** How long a single interop call may take before it is abandoned. */
const CALL_TIMEOUT_MS = 30000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
/**
 * The Hub's own heartbeat is a WebSocket-level ping, which a browser answers
 * without telling the page, so the page cannot tell a quiet link from a dead
 * one. A link whose TCP connection vanished (Wi-Fi gone, the Hub's box off)
 * stayed "ready" until TCP gave up, and everything sent meanwhile was lost.
 * So the client pings too, and a link it has heard nothing on for
 * `LIVENESS_TIMEOUT_MS` is treated as closed.
 */
const PING_INTERVAL_MS = 10000;
const LIVENESS_TIMEOUT_MS = 30000;
/** Uplinks kept for re-sending until the Hub acknowledges them; oldest dropped beyond this. */
const UNACKED_UPLINK_LIMIT = 5000;

/**
 * One id per client process, sent in every `hello`. The Hub keys per-client
 * state (game state, uplink counters) on it, so a reconnect after a link blip
 * is recognised as the same machine rather than a new one.
 */
export const CLIENT_ID = randomNonce();

/** Uplink numbers, per process like `CLIENT_ID`, which the Hub tracks them by. */
let uplinkNumber = 0;

export const ConnectionState = {
    IDLE: 'idle',
    CONNECTING: 'connecting',
    READY: 'ready',
    CLOSED: 'closed',
    REJECTED: 'rejected'
};

export class HubRejectedError extends Error {
    /**
     * @param {string} reason - one of `RejectReason`
     */
    constructor(reason) {
        super(`Hub rejected the connection: ${reason}`);
        this.name = 'HubRejectedError';
        this.reason = reason;
    }
}

/**
 * @typedef {object} HubConnectionOptions
 * @property {string} url
 * @property {string} token
 * @property {string} [clientName]
 * @property {(event: string, data: any) => void} [onEvent]
 * @property {(kind: string, data: any) => void} [onUplinkHandled] - the Hub has handled one of our
 *   uplinks; it echoes uplinks to every client but the sender, so this is where the sender handles its own
 * @property {(state: string, detail?: any) => void} [onStateChange]
 * @property {boolean} [autoReconnect]
 * @property {typeof WebSocket} [WebSocketImpl]
 * @property {number} [pingIntervalMs]
 * @property {number} [livenessTimeoutMs]
 * @property {string} [clientId] - defaults to `CLIENT_ID`; tests stand in for a second machine with it
 */

/**
 * @param {HubConnectionOptions} options
 */
export function createHubConnection(options) {
    const {
        url,
        token,
        clientName = 'vrcx-client',
        onEvent = () => {},
        onUplinkHandled = () => {},
        onStateChange = () => {},
        autoReconnect = true,
        WebSocketImpl = globalThis.WebSocket,
        pingIntervalMs = PING_INTERVAL_MS,
        livenessTimeoutMs = LIVENESS_TIMEOUT_MS,
        clientId = CLIENT_ID
    } = options;

    /** @type {WebSocket | null} */
    let socket = null;
    let state = ConnectionState.IDLE;
    let seq = 0;
    let reconnectAttempts = 0;
    let reconnectTimer = null;
    let handshakeTimer = null;
    let closedByUs = false;

    let sealer = null;
    let opener = null;
    let clientNonce = null;

    /** Where the Hub is, for error messages that would otherwise read as local. */
    let hostLabel = url;
    try {
        hostLabel = new URL(url).host || url;
    } catch {
        // Keep the raw URL; it is only used in a message.
    }

    /** @type {Map<number, {resolve: Function, reject: Function, timer: any}>} */
    const pending = new Map();
    /** @type {Map<number, {kind: string, data: any}>} sent, in order, not yet acknowledged */
    const unackedUplinks = new Map();
    /** Whether `unackedUplinks` has gone out again on the current link. */
    let unackedResent = true;
    let pingTimer = null;
    let lastHeardAt = 0;
    /** Resolved once the current attempt reaches `welcome`. */
    let handshake = null;
    let welcomeInfo = null;

    /**
     * @param {string} next
     * @param {any} [detail]
     */
    function setState(next, detail) {
        state = next;
        onStateChange(next, detail);
    }

    /**
     * Fail every in-flight call. Leaving them pending would hang the UI on a
     * dead link.
     *
     * @param {Error} error
     */
    function failPending(error) {
        for (const [, entry] of pending) {
            clearTimeout(entry.timer);
            entry.reject(error);
        }
        pending.clear();
    }

    function clearHandshakeTimer() {
        if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
        }
    }

    function scheduleReconnect() {
        if (!autoReconnect || closedByUs || reconnectTimer) {
            return;
        }
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
        reconnectAttempts++;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect().catch(() => {
                // connect() already reported this through onStateChange.
            });
        }, delay);
    }

    /**
     * @param {object} frame
     * @returns {Promise<void>}
     */
    async function sendSealed(frame) {
        if (!socket || !sealer) {
            throw new Error('Hub channel is not established');
        }
        const bytes = await sealer.seal(frame);
        socket.send(bytes);
        recordLinkFrame('out', frame, bytes.byteLength);
    }

    /**
     * Plaintext handshake frames. Only `challenge` and `reject` are accepted
     * here; anything else means the Hub is not speaking our protocol.
     *
     * @param {string} data
     */
    async function handlePlaintext(data) {
        let frame;
        try {
            frame = decodeFrame(data);
        } catch {
            return;
        }
        recordLinkFrame('in', frame, typeof data === 'string' ? data.length : 0);

        if (frame.t === FrameType.REJECT) {
            const error = new HubRejectedError(frame.p?.reason ?? 'unknown');
            clearHandshakeTimer();
            setState(ConnectionState.REJECTED, error);
            handshake?.reject(error);
            handshake = null;
            // A rejection is a configuration problem (wrong token, version
            // mismatch). Retrying on a timer would just hammer the Hub.
            closedByUs = true;
            return;
        }

        if (frame.t !== FrameType.CHALLENGE || typeof frame.p?.serverNonce !== 'string') {
            return;
        }
        if (sealer) {
            // A second challenge on an established channel is not legitimate.
            throw new ChannelSecurityError('Unexpected challenge frame');
        }

        const serverNonce = frame.p.serverNonce;
        const keys = await deriveChannelKeys(token, clientNonce, serverNonce);
        sealer = createSealer(keys.clientToServer);
        opener = createOpener(keys.serverToClient);
        await sendSealed({ t: FrameType.AUTH, p: buildAuthProof(clientNonce, serverNonce) });
    }

    /**
     * @param {ArrayBuffer} data
     */
    async function handleSealed(data) {
        if (!opener) {
            throw new ChannelSecurityError('Sealed frame before the channel was established');
        }
        const frame = await opener.open(data);
        recordLinkFrame('in', frame, data?.byteLength ?? data?.length ?? 0);

        switch (frame.t) {
            case FrameType.WELCOME:
                welcomeInfo = frame.p ?? {};
                reconnectAttempts = 0;
                clearHandshakeTimer();
                unackedResent = false;
                startPinging();
                // The listener may re-send what is unacknowledged at the
                // point it chooses (`client/uplink.js#notifyUplinkReady`)...
                setState(ConnectionState.READY, welcomeInfo);
                // ...and if it did not, it goes now.
                resendUnacked();
                handshake?.resolve(welcomeInfo);
                handshake = null;
                break;

            case FrameType.RESULT: {
                const entry = pending.get(frame.i);
                if (entry) {
                    pending.delete(frame.i);
                    clearTimeout(entry.timer);
                    entry.resolve(frame.p);
                }
                break;
            }

            case FrameType.ERROR: {
                const entry = pending.get(frame.i);
                if (entry) {
                    pending.delete(frame.i);
                    clearTimeout(entry.timer);
                    // The message is the Hub's (a full disk, a locked
                    // database). `services/sqlite.js` matches on substrings
                    // and shows a dialog, which must not read as if it were
                    // about this machine's disk.
                    const error = new Error(`Hub (${hostLabel}): ${frame.p?.message ?? 'Hub call failed'}`);
                    error.code = frame.p?.code;
                    error.hubMessage = frame.p?.message;
                    entry.reject(error);
                }
                break;
            }

            case FrameType.EVENT:
                onEvent(frame.p?.event, frame.p?.data);
                break;

            case FrameType.UPLINK_ACK:
                // Sent once the Hub has handled them, which is when this
                // machine handles its own copy: the Hub does not echo them back.
                for (const [number, { kind, data }] of unackedUplinks) {
                    if (number > frame.p?.u) {
                        break;
                    }
                    unackedUplinks.delete(number);
                    try {
                        onUplinkHandled(kind, data);
                    } catch (err) {
                        console.error('[hub] Failed to handle an acknowledged uplink:', err);
                    }
                }
                break;

            default:
                break;
        }
    }

    /**
     * Send again what the Hub has not acknowledged, once per link and before
     * any numbered uplink that is newer: the Hub drops a number lower than
     * one it has already taken.
     */
    function resendUnacked() {
        if (unackedResent) {
            return;
        }
        unackedResent = true;
        for (const [number, { kind, data }] of unackedUplinks) {
            sendSealed({ t: FrameType.UPLINK, p: { kind, data, u: number } }).catch((err) => {
                console.error('[hub] Failed to re-send an uplink:', err);
            });
        }
    }

    function startPinging() {
        stopPinging();
        lastHeardAt = Date.now();
        pingTimer = setInterval(() => {
            if (Date.now() - lastHeardAt > livenessTimeoutMs) {
                console.warn(`[hub] Nothing from the Hub in ${livenessTimeoutMs / 1000} s; reconnecting`);
                abandonSocket(4010, 'liveness-timeout');
                return;
            }
            sendSealed({ i: ++seq, t: FrameType.PING }).catch(() => {
                // A failed send is the dead link the timeout is there to catch.
            });
        }, pingIntervalMs);
    }

    function stopPinging() {
        if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
        }
    }

    /**
     * Give up on the current socket now rather than when it says it closed: a
     * dead TCP connection can take minutes to report that.
     *
     * @param {number} code
     * @param {string} reason
     */
    function abandonSocket(code, reason) {
        const dead = socket;
        if (!dead) {
            return;
        }
        dead.onmessage = null;
        dead.onclose = null;
        try {
            dead.close(code, reason);
        } catch {
            // Closing is a courtesy; the teardown below is what matters.
        }
        teardown();
    }

    /** The current socket is gone: fail what waited on it, and try again. */
    function teardown() {
        socket = null;
        sealer = null;
        opener = null;
        stopPinging();
        clearHandshakeTimer();
        const wasReady = state === ConnectionState.READY;
        if (state !== ConnectionState.REJECTED) {
            setState(ConnectionState.CLOSED);
        }
        const error = new Error('Hub connection closed');
        failPending(error);
        handshake?.reject(error);
        handshake = null;
        if (wasReady || !closedByUs) {
            scheduleReconnect();
        }
    }

    /**
     * @returns {Promise<object>} the `welcome` payload
     */
    function connect() {
        if (state === ConnectionState.CONNECTING || state === ConnectionState.READY) {
            return handshake?.promise ?? Promise.resolve(welcomeInfo);
        }
        closedByUs = false;
        sealer = null;
        opener = null;
        clientNonce = randomNonce();
        setState(ConnectionState.CONNECTING);

        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        // Every caller of connect() handles the rejection, but the socket can
        // close between a caller giving up and the handshake settling; an
        // unobserved rejection must not take a Node host down.
        promise.catch(() => {});
        handshake = { promise, resolve, reject };

        socket = new WebSocketImpl(url);
        socket.binaryType = 'arraybuffer';

        handshakeTimer = setTimeout(() => {
            handshakeTimer = null;
            // A Hub that accepts the socket but never completes the handshake
            // would otherwise leave the client waiting forever.
            socket?.close(4008, 'handshake-timeout');
        }, HANDSHAKE_TIMEOUT_MS);

        socket.onopen = () => {
            const hello = {
                t: FrameType.HELLO,
                p: { protocol: PROTOCOL_VERSION, client: clientName, clientNonce, clientId }
            };
            const encoded = encodeFrame(hello);
            socket.send(encoded);
            recordLinkFrame('out', hello, encoded.length);
        };

        socket.onmessage = (message) => {
            lastHeardAt = Date.now();
            const handler =
                typeof message.data === 'string' ? handlePlaintext(message.data) : handleSealed(message.data);
            handler.catch((err) => {
                if (err instanceof ChannelSecurityError) {
                    setState(ConnectionState.REJECTED, err);
                    handshake?.reject(err);
                    handshake = null;
                    closedByUs = true;
                    socket?.close(4009, 'channel-security');
                    return;
                }
                console.error('[hub] Failed to process a frame:', err);
            });
        };

        socket.onerror = () => {
            // `onclose` always follows; do the teardown there so it happens once.
        };

        socket.onclose = () => {
            teardown();
        };

        return promise;
    }

    return {
        connect,

        /** @returns {string} */
        get state() {
            return state;
        },

        /** @returns {object | null} the `welcome` payload from the current session */
        get info() {
            return welcomeInfo;
        },

        /** @returns {string} this process's stable client id */
        get clientId() {
            return clientId;
        },

        /**
         * Issue an interop call.
         *
         * @param {string} className
         * @param {string} method
         * @param {any[]} args
         * @returns {Promise<any>}
         */
        call(className, method, args = []) {
            if (state !== ConnectionState.READY || !socket) {
                return Promise.reject(new Error('Hub connection is not ready'));
            }
            const id = ++seq;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`Hub call timed out: ${className}.${method}`));
                }, CALL_TIMEOUT_MS);
                pending.set(id, { resolve, reject, timer });
                sendSealed({ i: id, t: FrameType.CALL, p: { c: className, m: method, a: args } }).catch((err) => {
                    pending.delete(id);
                    clearTimeout(timer);
                    reject(err);
                });
            });
        },

        /**
         * Issue a maintenance operation (see `AdminOp` in `shared/protocol.js`).
         *
         * Same correlation as `call`, with a caller-chosen timeout: taking a
         * snapshot of a large database on a Raspberry Pi can legitimately take
         * longer than an interop call ever should.
         *
         * @param {string} op
         * @param {any} [payload]
         * @param {{ timeoutMs?: number }} [options]
         * @returns {Promise<any>}
         */
        admin(op, payload = {}, options = {}) {
            if (state !== ConnectionState.READY || !socket) {
                return Promise.reject(new Error('Hub connection is not ready'));
            }
            const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
            const id = ++seq;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`Hub admin call timed out: ${op}`));
                }, timeoutMs);
                pending.set(id, { resolve, reject, timer });
                sendSealed({ i: id, t: FrameType.ADMIN, p: { op, payload } }).catch((err) => {
                    pending.delete(id);
                    clearTimeout(timer);
                    reject(err);
                });
            });
        },

        /**
         * Push locally-sourced data (gamelog lines, Photon events, game state)
         * to the Hub. The Hub persists it and echoes it back as a broadcast
         * event.
         *
         * Answers synchronously whether the frame was handed to the socket.
         * `client/uplink.js` queues what could not be sent and flushes it on
         * the next `ready`. What was handed over is kept here until the Hub
         * acknowledges it, and sent again after a reconnect, so a link that
         * died under it does not lose it either.
         *
         * `once` sends a frame without a number: not kept, not acknowledged,
         * and taken by the Hub as it comes, so it can go ahead of what is
         * waiting to be re-sent. For a game state that is re-announced on
         * every `ready` anyway.
         *
         * @param {string} kind
         * @param {any} data
         * @param {{ once?: boolean }} [opts]
         * @returns {boolean} false when the link is not ready
         */
        uplink(kind, data, { once = false } = {}) {
            if (state !== ConnectionState.READY || !socket) {
                return false;
            }
            if (once) {
                sendSealed({ t: FrameType.UPLINK, p: { kind, data } }).catch((err) => {
                    console.error('[hub] Failed to uplink:', err);
                });
                return true;
            }
            resendUnacked();
            const number = ++uplinkNumber;
            unackedUplinks.set(number, { kind, data });
            if (unackedUplinks.size > UNACKED_UPLINK_LIMIT) {
                const [oldest] = unackedUplinks.keys();
                unackedUplinks.delete(oldest);
                console.warn('[hub] Too many unacknowledged uplinks; dropped the oldest');
            }
            sendSealed({ t: FrameType.UPLINK, p: { kind, data, u: number } }).catch((err) => {
                console.error('[hub] Failed to uplink:', err);
            });
            return true;
        },

        /** Send again, now, what the Hub has not acknowledged; see `uplink()`. */
        resendUnacked,

        close() {
            closedByUs = true;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            clearHandshakeTimer();
            stopPinging();
            failPending(new Error('Hub connection closed by client'));
            socket?.close(1000, 'client-shutdown');
            socket = null;
            sealer = null;
            opener = null;
            setState(ConnectionState.CLOSED);
        }
    };
}
