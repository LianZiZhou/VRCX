/**
 * [hub] TCP keep-alive on the Hub's WebSockets.
 *
 * happy-dom's WebSocket is a bare `ws` client: no ping, no keep-alive. The
 * VRChat pipeline only ever receives, so when the link dies without a FIN (a
 * NAT mapping expired, the router rebooted, the host slept) no write fails,
 * the socket never closes, and `wsState.connected` stays true. The watchdog
 * only looks at sockets that are down, so the pipeline was silent until the
 * hourly friends refresh happened to reconnect it, and every event in between
 * was lost on the Hub and on every mirror.
 *
 * Chromium turns keep-alive on for every client socket, which is how desktop
 * VRCX notices a dead pipeline within a minute. This does the same, at the TCP
 * level rather than with WebSocket pings, so nothing depends on how VRChat's
 * end answers them. A dead link then closes as 1006 and upstream's own close
 * handler reconnects.
 */

import { PropertySymbol } from 'happy-dom';

/** Idle time before the first keep-alive probe. */
export const SOCKET_KEEPALIVE_MS = 30 * 1000;

/**
 * Replace `target.WebSocket` with a subclass that enables keep-alive once the
 * socket is open. Idempotent.
 *
 * @param {object} [target]
 */
export function installSocketKeepAlive(target = globalThis) {
    const Base = target.WebSocket;
    if (typeof Base !== 'function' || Base.keepAliveMs) {
        return;
    }
    target.WebSocket = class WebSocket extends Base {
        static keepAliveMs = SOCKET_KEEPALIVE_MS;

        constructor(...args) {
            super(...args);
            this.addEventListener(
                'open',
                () => {
                    // The underlying `ws` client and its net.Socket; both are
                    // happy-dom and ws internals, hence the optional chaining.
                    this[PropertySymbol.webSocket]?._socket?.setKeepAlive?.(true, SOCKET_KEEPALIVE_MS);
                },
                { once: true }
            );
        }
    };
}
