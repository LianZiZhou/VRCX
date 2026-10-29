/**
 * [hub] The Hub's WebSockets use TCP keep-alive, so a VRChat pipeline that
 * died without a FIN closes and reconnects instead of looking connected until
 * the hourly friends refresh.
 */

import { once } from 'node:events';
import net from 'node:net';

import { PropertySymbol } from 'happy-dom';
import { WebSocketServer } from 'ws';

import { SOCKET_KEEPALIVE_MS } from '../bootstrap/socketKeepAlive.js';

describe('socket keep-alive', () => {
    let server = null;

    beforeEach(async () => {
        server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await once(server, 'listening');
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        server.close();
    });

    it('is turned on once a socket opens', async () => {
        const setKeepAlive = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
        const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/`);
        await new Promise((resolve, reject) => {
            socket.onopen = resolve;
            socket.onerror = reject;
        });

        const tcp = socket[PropertySymbol.webSocket]._socket;
        const onClient = setKeepAlive.mock.calls.filter((_, i) => setKeepAlive.mock.contexts[i] === tcp);
        expect(onClient).toEqual([[true, SOCKET_KEEPALIVE_MS]]);
        // Still the WebSocket upstream expects.
        expect(socket.readyState).toBe(WebSocket.OPEN);

        const closed = new Promise((resolve) => (socket.onclose = resolve));
        socket.close();
        await closed;
    });
});
