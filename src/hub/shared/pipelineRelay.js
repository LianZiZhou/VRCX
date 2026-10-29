/**
 * [hub] Relay point for VRChat pipeline messages.
 *
 * The Hub holds the one and only pipeline socket. Mirror clients do not open
 * their own — partly because the user asked for collection to be centralised,
 * partly so a single VRChat session is not carrying N sockets.
 *
 * Two directions meet here, and keeping them in one dependency-free module is
 * what avoids an import cycle with `services/websocket.js`:
 *
 *   Hub:    `services/websocket.js` calls `emitPipelineMessage(raw)` for every
 *           message it receives; the Hub registers an observer and broadcasts.
 *   Mirror: the Hub connection calls `injectPipelineMessage(raw)`, which hands
 *           the message to the same `handlePipeline` the socket would have.
 *
 * `services/websocket.js` registers its own `handlePipeline` as the injector at
 * module scope, so this module never imports it back.
 */

import * as workerTimers from 'worker-timers';

import { recordSocketMessage, SocketChannel } from '../client/socketInspector.js';
import { watchState } from '../../services/watchState.js';

/** @type {((raw: string) => void) | null} */
let observer = null;

/** @type {((args: {json: any}) => void) | null} */
let injector = null;

/**
 * Registered by the Hub. Receives raw pipeline payloads exactly as VRChat sent
 * them, after the socket's duplicate-message check.
 *
 * @param {((raw: string) => void) | null} fn
 */
export function setPipelineObserver(fn) {
    observer = fn;
}

/**
 * Registered by `services/websocket.js` so relayed messages can be dispatched
 * through the same handler a live socket would use.
 *
 * @param {((args: {json: any}) => void) | null} fn
 */
export function setPipelineInjector(fn) {
    injector = fn;
}

/**
 * @param {string} raw
 */
export function emitPipelineMessage(raw) {
    recordSocketMessage(SocketChannel.VRCHAT, 'in', raw);
    if (!observer) {
        return;
    }
    try {
        observer(raw);
    } catch (err) {
        console.error('[hub] Pipeline observer failed:', err);
    }
}

/**
 * Feed a relayed pipeline message into the local stores.
 *
 * Parsing mirrors `services/websocket.js#connectWebSocket` exactly, including
 * the double parse of `content`, so a mirror client sees byte-identical input
 * to what a directly-connected client would have seen.
 *
 * @param {string} raw
 */
export function injectPipelineMessage(raw) {
    recordSocketMessage(SocketChannel.VRCHAT, 'in', raw, { via: 'hub' });
    if (!injector) {
        return;
    }
    let json;
    try {
        json = JSON.parse(raw);
        json.content = JSON.parse(json.content);
    } catch {
        // Matches upstream: a content field that is not JSON is left as-is.
    }
    try {
        injector({ json });
    } catch (err) {
        console.error('[hub] Failed to handle a relayed pipeline message:', err);
    }
}

/** @returns {boolean} */
export function hasPipelineObserver() {
    return observer !== null;
}

/** The first retry of a failed pipeline token fetch, and the longest gap. */
const INIT_RETRY_MIN_MS = 5000;
const INIT_RETRY_MAX_MS = 5 * 60 * 1000;
/** A failure this long after the previous one starts the back-off over. */
const INIT_RETRY_RESET_MS = 10 * 60 * 1000;

let initRetryTimer = null;
let initRetryDelay = INIT_RETRY_MIN_MS;
let lastInitFailureAt = -Infinity;

/**
 * `services/websocket.js` calls this when fetching the pipeline token failed.
 * One retry at a time, doubling: a fixed five-second retry started from every
 * caller of `initWebsocket()` (the watchdog, a friend refresh, a socket
 * close) stacked into parallel chains during an outage, each one more
 * request every five seconds.
 *
 * @param {() => void} init - `initWebsocket`
 * @param {() => boolean} stillWanted - whether a pipeline is wanted at all (signed in)
 */
export function retryPipelineInit(init, stillWanted) {
    const now = Date.now();
    if (now - lastInitFailureAt > INIT_RETRY_RESET_MS) {
        initRetryDelay = INIT_RETRY_MIN_MS;
    }
    lastInitFailureAt = now;
    if (initRetryTimer) {
        return;
    }
    const delay = initRetryDelay;
    initRetryDelay = Math.min(initRetryDelay * 2, INIT_RETRY_MAX_MS);
    initRetryTimer = setTimeout(() => {
        initRetryTimer = null;
        if (stillWanted()) {
            init();
        }
    }, delay);
    initRetryTimer.unref?.();
}

/** A socket that lasted this long was not flapping, so the next reconnect is quick again. */
const RECONNECT_STABLE_MS = 2 * 60 * 1000;

let reconnectTimer = null;
let reconnectDelay = INIT_RETRY_MIN_MS;
let lastReconnectAt = -Infinity;

/**
 * `services/websocket.js` calls this when the pipeline socket closed. Upstream
 * reconnected after a fixed five seconds, so a pipeline host that refused
 * every socket, or accepted each one and dropped it, was retried 720 times an
 * hour, and every reopen after an abnormal close refreshed every friend. One
 * reconnect at a time now (a Chromium socket error closes twice), doubling
 * while sockets keep closing soon after the last reconnect.
 *
 * Worker timers, like the fixed retry it replaces: a hidden desktop window
 * throttles plain timers to once a minute.
 *
 * @param {() => void} init - `initWebsocket`
 * @param {() => boolean} noSocket - whether nothing has opened another socket meanwhile
 */
export function retryPipelineReconnect(init, noSocket) {
    // Not a truthiness test: a worker timer's id can be 0.
    if (reconnectTimer !== null) {
        return;
    }
    if (Date.now() - lastReconnectAt > RECONNECT_STABLE_MS) {
        reconnectDelay = INIT_RETRY_MIN_MS;
    }
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, INIT_RETRY_MAX_MS);
    reconnectTimer = workerTimers.setTimeout(() => {
        reconnectTimer = null;
        if (watchState.isLoggedIn && watchState.isFriendsLoaded && noSocket()) {
            lastReconnectAt = Date.now();
            init();
        }
    }, delay);
}

/**
 * Whether a reconnect after a close is waiting out its back-off. The Hub's
 * watchdog stands down meanwhile: its own reconnect would skip the back-off,
 * and every reopen after an abnormal close refreshes every friend.
 *
 * @returns {boolean}
 */
export function pipelineReconnectPending() {
    return reconnectTimer !== null;
}
