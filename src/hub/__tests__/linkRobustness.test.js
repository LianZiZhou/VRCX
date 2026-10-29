/**
 * [hub] The Hub link under the failures it meets on a real network: a peer
 * that vanishes without closing, a socket that never finishes the handshake,
 * and a link that dies with data on it.
 */

import { get } from 'node:http';

import { WebSocket as WsSocket } from 'ws';

import { createHubConnection, ConnectionState } from '../client/connection.js';
import { createHubServer } from '../server/wsServer.js';
import { createInteropHandler } from '../server/interopHandler.js';

const TOKEN = 'test-token-0123456789';

const natives = {
    SQLite: {
        async ExecuteJson() {
            return '[]';
        }
    },
    WebApi: {
        async ExecuteJson() {
            return JSON.stringify({ status: 200, message: '{}' });
        }
    }
};

async function startServer(options = {}) {
    const server = createHubServer({
        port: 0,
        host: '127.0.0.1',
        token: TOKEN,
        handleCall: createInteropHandler(natives),
        describe: () => ({ databaseVersion: 18 }),
        ...options
    });
    await server.start();
    return { server, url: `ws://127.0.0.1:${server.address.port}` };
}

/**
 * A browser-style WebSocket whose traffic can be cut in either direction
 * without closing it, the way a link looks when the network under it went.
 */
function createFlakySocketClass() {
    const sockets = [];
    class FlakySocket {
        constructor(url) {
            this.dropOut = false;
            this.dropIn = false;
            this.inner = new globalThis.WebSocket(url);
            this.inner.onopen = (event) => this.onopen?.(event);
            this.inner.onmessage = (event) => {
                if (!this.dropIn) {
                    this.onmessage?.(event);
                }
            };
            this.inner.onclose = (event) => this.onclose?.(event);
            this.inner.onerror = (event) => this.onerror?.(event);
            sockets.push(this);
        }
        set binaryType(value) {
            this.inner.binaryType = value;
        }
        get binaryType() {
            return this.inner.binaryType;
        }
        send(data) {
            if (!this.dropOut) {
                this.inner.send(data);
            }
        }
        close(code, reason) {
            this.inner.close(code, reason);
        }
    }
    return { FlakySocket, sockets };
}

describe('hub link robustness', () => {
    let server;
    let client;

    afterEach(async () => {
        client?.close();
        client = null;
        await server?.stop();
        server = null;
    });

    it('tells the Hub when the heartbeat gives up on a client', async () => {
        const disconnected = [];
        let url;
        ({ server, url } = await startServer({
            heartbeatMs: 50,
            onDisconnect: (socket) => disconnected.push(socket.clientId)
        }));
        // A peer that has gone without a word: it never answers a ping.
        class Silent extends WsSocket {
            constructor(address) {
                super(address, { autoPong: false });
            }
        }
        client = createHubConnection({ url, token: TOKEN, autoReconnect: false, WebSocketImpl: Silent });
        await client.connect();
        await vi.waitFor(() => expect(disconnected).toEqual([client.clientId]), { timeout: 2000 });
        expect(server.clientCount).toBe(0);
    });

    it('drops a socket that never finishes the handshake', async () => {
        let url;
        ({ server, url } = await startServer({ handshakeTimeoutMs: 100 }));
        const idle = new WsSocket(url);
        const closed = new Promise((resolve) => idle.on('close', resolve));
        await new Promise((resolve) => idle.on('open', resolve));
        await closed;
    });

    it('stops promptly with a half-open socket and a plain HTTP request around', async () => {
        let url;
        ({ server, url } = await startServer());
        const idle = new WsSocket(url);
        await new Promise((resolve) => idle.on('open', resolve));
        // node:http, not fetch: in this environment that is happy-dom's.
        const status = await new Promise((resolve, reject) => {
            get(url.replace('ws:', 'http:'), (response) => {
                response.resume();
                resolve(response.statusCode);
            }).on('error', reject);
        });
        expect(status).toBe(426);

        const started = Date.now();
        await server.stop();
        server = null;
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it('notices a dead link by itself and sends again what it had not had acknowledged', async () => {
        const uplinks = [];
        let url;
        ({ server, url } = await startServer({ onUplink: (kind, data) => uplinks.push([kind, data]) }));
        const { FlakySocket, sockets } = createFlakySocketClass();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        client = createHubConnection({
            url,
            token: TOKEN,
            WebSocketImpl: FlakySocket,
            pingIntervalMs: 50,
            livenessTimeoutMs: 200
        });
        await client.connect();

        // The network goes: what is sent next never arrives.
        sockets[0].dropOut = true;
        sockets[0].dropIn = true;
        expect(client.uplink('gamelog-raw', ['lost on the way'])).toBe(true);

        await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
        await vi.waitFor(() => expect(client.state).toBe(ConnectionState.READY));
        await vi.waitFor(() => expect(uplinks).toEqual([['gamelog-raw', ['lost on the way']]]));
        warn.mockRestore();
    });

    it('does not hand the Hub an uplink twice when only the acknowledgement was lost', async () => {
        const uplinks = [];
        let url;
        ({ server, url } = await startServer({ onUplink: (kind, data) => uplinks.push([kind, data]) }));
        const { FlakySocket, sockets } = createFlakySocketClass();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        client = createHubConnection({
            url,
            token: TOKEN,
            WebSocketImpl: FlakySocket,
            pingIntervalMs: 50,
            livenessTimeoutMs: 200
        });
        await client.connect();

        // It arrives; the answer does not.
        sockets[0].dropIn = true;
        client.uplink('gamelog-raw', ['arrived once']);
        await vi.waitFor(() => expect(uplinks).toHaveLength(1));

        await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
        await vi.waitFor(() => expect(client.state).toBe(ConnectionState.READY));
        client.uplink('gamelog-raw', ['after the reconnect']);
        await vi.waitFor(() => expect(uplinks).toHaveLength(2));
        expect(uplinks).toEqual([
            ['gamelog-raw', ['arrived once']],
            ['gamelog-raw', ['after the reconnect']]
        ]);
        warn.mockRestore();
    });
});
