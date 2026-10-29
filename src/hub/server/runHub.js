/**
 * [hub] Brings up the whole Hub: data core, transport, status page.
 *
 * Import order matters. `bootstrap/dom.js` must have been evaluated before
 * anything under `src/` is touched, which is why `hub/main.js` imports this
 * module dynamically rather than statically.
 */

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

import { watch } from 'vue';

import { createHubServer } from './wsServer.js';
import { createAdminHandler } from './adminHandler.js';
import { createConfigSync } from './configSync.js';
import { copyDatabaseInChild } from './databaseCopy.js';
import { createGameStateRegistry } from './gameStateRegistry.js';
import { createInteropHandler } from './interopHandler.js';
import { createNativeBridge, shutdownNativeBridge } from './nativeBridge.js';
import { createSqliteGate } from './sqliteGate.js';
import { createStatusServer } from './statusServer.js';
import { logWebApiFailures } from './webApiLog.js';
import { compactConsoleOutput, describeRejection, stampConsoleOutput } from './logFormat.js';
import { auditSessionChanges, sessionCaller } from './sessionAudit.js';
import {
    createClientSessionPolicy,
    createSessionLock,
    answerDialogsHeadlessly,
    createSignInGate,
    governSignIn,
    guardCookieJar
} from './signInAuthority.js';
import { diagnoseVrchatReachability } from './networkCheck.js';
import { EventType } from '../shared/protocol.js';
import { HubMode, setHubMode } from '../shared/mode.js';
import { HUB_USAGE, loadHubConfig, RESTART_EXIT_CODE } from './config.js';
import { applyPendingImport } from './pendingImport.js';
import { EXPECTED_DATABASE_VERSION } from '../shared/schema.js';
import { isEchoedIpc } from '../shared/ipcRouting.js';
import { resolveDatabasePath } from '../migrate/dataDir.js';
import { summarizeDatabase } from '../migrate/snapshot.js';
import { installNativeStubs } from '../bootstrap/nativeStubs.js';
import { setPipelineObserver } from '../shared/pipelineRelay.js';
import { startHubCore, startHubRuntime } from '../bootstrap/core.js';
import { UplinkKind } from '../client/uplink.js';
import { withRequestCoalescing } from './requestCoalescer.js';
import { createOrderedQueue, replayGameLogBacklog, replayGameLogLines } from '../shared/gameLogReplay.js';
import { createProfileWatch } from './profileWatch.js';
import { createFriendListRetry } from './friendListRetry.js';
import { createSessionBroadcast } from './sessionBroadcast.js';
import { observeHubWrites } from '../client/databaseGuard.js';
import { addGameLogEntry, tryLoadPlayerList } from '../../coordinators/gameLogCoordinator';
import { runInitFriendsListFlow } from '../../coordinators/friendSyncCoordinator';
import { applyPublicProfile } from '../../coordinators/userCoordinator';
import { userRequest } from '../../api';
import { dbVars } from '../../services/database';
import { i18n } from '../../plugins/i18n';
import { AppDebug } from '../../services/appConfig';
import { wsState } from '../../services/websocket.js';
import { watchState } from '../../services/watchState.js';

import configRepository from '../../services/config';

// `VERSION` is injected as a build-time define (see vite.hub.config.js).
const HUB_VERSION = typeof VERSION === 'undefined' ? 'VRCX-Hub' : VERSION;

/**
 * The Hub binds the three data-core primitives to real .NET objects and stubs
 * the rest.
 *
 * AppApi, LogWatcher, Discord and AssetBundleManager all describe a desktop
 * machine running VRChat, which a Hub box is not. Stubbing them rather than
 * guarding every call site keeps the upstream diff small: the data core calls
 * them freely and simply gets no-ops.
 *
 * @param {object} natives
 */
function bindNatives(natives) {
    installNativeStubs();
    globalThis.SQLite = natives.SQLite;
    globalThis.WebApi = natives.WebApi;
    globalThis.VRCXStorage = natives.VRCXStorage;
    if (typeof globalThis.window !== 'undefined') {
        globalThis.window.SQLite = natives.SQLite;
        globalThis.window.WebApi = natives.WebApi;
        globalThis.window.VRCXStorage = natives.VRCXStorage;
    }
}

/** How long a shutdown waits for the game log queue; a long backlog is sent again rather than waited out. */
const STOP_DRAIN_MS = 10000;

/**
 * @param {{ argv?: string[], rootDir?: string, startRuntime?: boolean,
 *           installSignalHandlers?: boolean,
 *           onRestartRequest?: ((reason: string) => void) | null }} [options]
 * @returns {Promise<object>} a handle with `stop()`
 */
export async function runHub(options = {}) {
    const {
        argv = process.argv.slice(2),
        rootDir = process.cwd(),
        // Tests embed the Hub and drive it directly, so they opt out of signing
        // in and of taking over the process signals.
        startRuntime = true,
        installSignalHandlers = true,
        // What a restart request does. The default exits with RESTART_EXIT_CODE
        // for the supervisor to act on; an embedded Hub gets a no-op instead of
        // having its test runner killed.
        onRestartRequest = installSignalHandlers ? null : () => {}
    } = options;

    if (argv.includes('--help') || argv.includes('-h')) {
        console.log(HUB_USAGE);
        return { stop: async () => {} };
    }

    const config = loadHubConfig(argv);
    const startedAt = Date.now();

    const log = (message, detail) => {
        if (detail === undefined) {
            console.log(`[hub] ${message}`);
        } else {
            console.log(`[hub] ${message}`, detail);
        }
    };

    if (installSignalHandlers) {
        // Before the first line, so every line has a time.
        compactConsoleOutput();
        stampConsoleOutput();
    }
    log(`Starting ${HUB_VERSION}`);
    log(`Node ${process.versions.node} on ${process.platform}-${process.arch}`);
    log(`Data directory: ${config.configDir}`);

    // --- staged import ----------------------------------------------------
    if (installSignalHandlers) {
        // Node terminates the process on an unhandled rejection by default
        // (v15+). The data core fires plenty of un-awaited API calls from
        // background paths -- a pipeline event triggering a user lookup, say --
        // so a transient VRChat error would otherwise take the Hub down. A
        // 24/7 daemon should log it and keep collecting.
        //
        // Installed here, before the data core boots, and not at the end of
        // start-up as it once was: the start-up sign-in itself forks its
        // request promise (services/request.js merges concurrent GETs), and
        // when that failed the second branch's rejection arrived before the
        // handler existed and killed the process.
        process.on('unhandledRejection', (reason) => {
            log('Unhandled rejection (continuing)', describeRejection(reason));
        });
        // The desktop app runs in a browser, where a throw from a timer or an
        // event callback is logged and life goes on. Give the same code the
        // same treatment here.
        process.on('uncaughtException', (err) => {
            log('Uncaught exception (continuing)', err);
        });
    }

    // Before the .NET side opens the database: an upload from the migration
    // tool waiting in import-pending/ is moved into place here, and the
    // previous file into backups/. See server/pendingImport.js.
    const databasePath = resolveDatabasePath(config.configDir);
    if (!config.dryRun) {
        await applyPendingImport({ configDir: config.configDir, databasePath, log });
    }

    // Where the VRChat sign-in stands: who is waiting for a second factor, and
    // whether a client has just answered it. Fed by sessionAudit.js.
    const signInGate = createSignInGate();
    // Everything that changes the VRChat session runs one at a time.
    const sessionLock = createSessionLock();

    // --- native layer -----------------------------------------------------
    let natives = null;
    if (config.dryRun) {
        log('Dry run: using in-memory stubs, no real database or VRChat session');
        installNativeStubs();
        natives = {
            SQLite: globalThis.SQLite,
            WebApi: globalThis.WebApi,
            VRCXStorage: globalThis.VRCXStorage
        };
    } else {
        natives = await createNativeBridge({
            rootDir,
            configDir: config.configDir,
            version: HUB_VERSION,
            log
        });
        // The one place the .NET side's HTTP failure reason can still be read
        // before upstream code reduces it to `{}`.
        natives.WebApi = logWebApiFailures(natives.WebApi, { log });
        // Who signed in, verified a second factor or touched the cookie jar,
        // and what VRChat said.
        natives.WebApi = auditSessionChanges(natives.WebApi, {
            log,
            onOutcome: signInGate.note
        });
        // Outermost, so every caller goes through it: the jar is never cleared
        // under a request in flight, only moves forward, and a sign-out keeps
        // the two-factor device.
        natives.WebApi = guardCookieJar(natives.WebApi, { log });
    }

    // One connection, many writers: the Hub's own statements and every
    // client's go through the transaction gate, each as its own owner, so a
    // `BEGIN ... COMMIT` from one cannot interleave with another's.
    const sqliteGate = createSqliteGate(natives.SQLite, { log });
    const nativeSQLite = natives.SQLite;
    natives = { ...natives, SQLite: sqliteGate.forOwner('hub') };
    bindNatives(natives);
    if (!config.dryRun) {
        const where = natives.runtime.bundled ? 'bundled' : 'system';
        log(`.NET bridge ready (SQLite, WebApi, VRCXStorage) on ${natives.runtime.description} [${where}]`);
    }

    // --- data core --------------------------------------------------------
    setHubMode(HubMode.HUB);
    const { app, stores } = await startHubCore();
    // The friend list failed to load on a session that still works, and the
    // sign-out upstream would have done was declined: load it again, backing
    // off, until it loads or the Hub is signed out for real.
    const friendListRetry = createFriendListRetry({
        watchState,
        load: () => runInitFriendsListFlow(i18n.global.t),
        log
    });

    // Nobody can answer a dialog on a Hub. Upstream awaits some of them (the
    // primary password before a sign-in), and one that never settled held
    // the session lock for good. Each is answered at once as cancelled.
    answerDialogsHeadlessly(stores.modal, log);

    // One authority over re-logins; see server/signInAuthority.js.
    const signInAuthority = governSignIn(stores.auth, {
        gate: signInGate,
        lock: sessionLock,
        jar: natives.WebApi,
        dropSession: () => natives.WebApi.ClearCookies(),
        log,
        primaryPasswordEnabled: () => stores.advancedSettings?.enablePrimaryPassword === true,
        onSignOutDeclined: () => friendListRetry.retry(),
        isSignedIn: () => watchState.isLoggedIn === true,
        // A user from auth/user, and data from outside it: auth/user alone
        // once answered while everything else said "Missing Credentials".
        // Only a 401 is a "no"; anything else unexpected is "can't tell".
        sessionAnswers: async () => {
            const get = async (path) =>
                JSON.parse(
                    await natives.WebApi.ExecuteJson(
                        JSON.stringify({ url: `${AppDebug.endpointDomain}/${path}`, method: 'GET' })
                    )
                );
            const me = await get('auth/user');
            if (me.status === 401) {
                return 'no';
            }
            if (me.status !== 200) {
                return 'unknown';
            }
            const user = JSON.parse(me.message);
            if (!user?.id || user.requiresTwoFactorAuth) {
                return 'no';
            }
            const friends = await get('auth/user/friends?offline=false&n=1');
            if (friends.status === 200) {
                return 'yes';
            }
            return friends.status === 401 ? 'no' : 'unknown';
        }
    });
    log(`Data core up: ${Object.keys(stores).length} stores`);

    // --- transport --------------------------------------------------------
    /**
     * A view per link, owned by the clientId: the lease follows the client
     * across a reconnect (onConnect abandons it), but a statement left waiting
     * by a link that closed is refused rather than run.
     *
     * @type {WeakMap<object, object>} socket -> that link's view of SQLite
     */
    const clientSqliteViews = new WeakMap();
    const anonymousSqlite = sqliteGate.forOwner('anonymous');
    const sqliteForClient = (client) => {
        if (!client) {
            return anonymousSqlite;
        }
        let view = clientSqliteViews.get(client);
        if (!view) {
            view = sqliteGate.forOwner(client.clientId ?? 'anonymous', {
                live: () => server.clientList.includes(client)
            });
            clientSqliteViews.set(client, view);
        }
        return view;
    };

    let signInWake = () => {};
    const configSync = createConfigSync({
        stores,
        configRepository,
        log,
        verbose: config.verbose,
        onSignInHint: () => signInWake(),
        // The other clients' stores hold what they read at boot; see client/configFollow.js.
        onClientWrite: (key, writer) => {
            server.broadcast(EventType.CONFIG, { key }, { except: writer ?? undefined }).catch(() => {});
        }
    });

    const interop = createInteropHandler({ SQLite: nativeSQLite, WebApi: natives.WebApi }, { sqliteForClient });
    const coalesced = withRequestCoalescing(interop, { ttlMs: 0 });
    // What a client may do to the session; see signInAuthority.js.
    const clientSessionPolicy = createClientSessionPolicy({
        lock: sessionLock,
        hubSignedIn: () => watchState.isLoggedIn === true,
        gate: signInGate,
        dropSession: () => natives.WebApi.ClearCookies(),
        // Checks first, and is braked: a mirror's 401 cannot start a storm.
        onUnauthorized: () => {
            if (watchState.isLoggedIn) {
                void stores.auth.handleAutoLogin();
            }
        },
        signOut: () => signInAuthority.signOutByPerson(),
        log
    });
    // The bio log; see server/profileWatch.js.
    const profileWatch = createProfileWatch({
        applyProfile: (json) => applyPublicProfile(json),
        fetchProfile: (userId) => userRequest.getPublicProfile({ userId }),
        markFetched: async (userId) => {
            if (!dbVars.userPrefix) {
                return;
            }
            await natives.SQLite.ExecuteNonQuery(
                `UPDATE ${dbVars.userPrefix}_user_profile SET updated_at = @updated_at WHERE user_id = @user_id`,
                new Map([
                    ['@updated_at', new Date().toJSON()],
                    ['@user_id', userId]
                ])
            );
        },
        isFriend: (userId) => stores.friend.friends.has(userId),
        canFetch: () => watchState.isLoggedIn && watchState.isFriendsLoaded,
        log
    });

    const handleCall = async (className, method, args, client) => {
        if (config.verbose) {
            log(`call ${className}.${method} from ${client?.clientName ?? '?'}`);
        }
        if (className === 'SQLite' && (method === 'ExecuteNonQuery' || method === 'ExecuteInsert')) {
            configSync.observe(args?.[0], args?.[1] ?? null, client);
        }
        const result = await sessionCaller.run(client?.clientName ?? 'a client', () =>
            clientSessionPolicy(className, method, args, client, (callArgs) =>
                coalesced(className, method, callArgs, client)
            )
        );
        // After the client has its answer, outside its session context.
        setImmediate(() => profileWatch.observeClientCall(className, method, args, result));
        return result;
    };

    /**
     * Ask the supervisor for a fresh process. `stop` is defined further down;
     * by the time anything can call this it exists.
     *
     * @param {string} reason
     */
    function requestRestart(reason) {
        log(`Restarting: ${reason}`);
        stop()
            .catch((err) => log('Shutdown before restart failed', err))
            .then(() => {
                if (onRestartRequest) {
                    onRestartRequest(reason);
                } else {
                    process.exit(RESTART_EXIT_CODE);
                }
            });
    }

    const adminSqlite = sqliteGate.forOwner('admin');
    const handleAdmin = createAdminHandler({
        configDir: config.configDir,
        databasePath,
        hubVersion: HUB_VERSION,
        expectedSchemaVersion: EXPECTED_DATABASE_VERSION,
        getStatus: () => ({
            loggedIn: watchState.isLoggedIn,
            userId: stores.user.currentUser?.id ?? null,
            displayName: stores.user.currentUser?.displayName ?? null,
            clientCount: server.clientCount
        }),
        requestRestart,
        log,
        // Through the Hub's own connection, as its own gate owner so a
        // client's open transaction is waited for.
        liveDatabase: config.dryRun
            ? null
            : {
                  inspect: () =>
                      summarizeDatabase(async (sql) => {
                          const json = await adminSqlite.ExecuteJson(sql, null);
                          return json ? JSON.parse(json) : [];
                      }, statSync(databasePath).size),
                  // A consistent, self-contained copy, made by another process
                  // so this one keeps answering meanwhile; see databaseCopy.js.
                  copyTo: (destPath) => copyDatabaseInChild(databasePath, destPath)
              }
    });

    // --- game state -------------------------------------------------------
    // Per client, keyed by the stable clientId; the Hub's own game state is
    // the OR over them. See server/gameStateRegistry.js for why.
    const registry = createGameStateRegistry();

    /** What every client and the status page get told about the Hub. */
    function hubState() {
        return {
            pipelineConnected: wsState.connected,
            clientCount: server.clientCount,
            gameState: registry.aggregate(),
            clients: registry.snapshot()
        };
    }

    function broadcastHubState() {
        server.broadcast(EventType.HUB_STATE, hubState()).catch(() => {});
    }

    registry.onChange((state) => {
        log(`Game state: ${state.isGameRunning ? 'running' : 'stopped'} (SteamVR ${state.isSteamVRRunning})`);
        // Behind the game log that arrived before it: a `stopped` must not
        // close the instance ahead of the lines that left it, and a `running`
        // must not rebuild the player list while a `location` is being set.
        inGameLogOrder('game state', () =>
            applyAggregateGameState(state).catch((err) => log('Failed to apply game state', err))
        );
    });

    /**
     * The Hub runs the same game-state flow a desktop does: it is what opens
     * and closes the session the activity views are built on, and what gates
     * the game log handlers (`location` writes a visit only while the game is
     * running). Then everyone is told what the Hub now believes.
     *
     * @param {{ isGameRunning: boolean, isSteamVRRunning: boolean }} state
     */
    async function applyAggregateGameState(state) {
        await stores.game.updateIsGameRunning(state.isGameRunning, state.isSteamVRRunning);
        if (state.isGameRunning && stores.game.isGameRunning && !stores.location.lastLocation.location) {
            // A Hub restarted mid-session has no idea where the player is.
            // Upstream's own hot-reload recovery rebuilds it from the rows
            // already in the database.
            try {
                await tryLoadPlayerList();
            } catch (err) {
                log('Could not restore the player list from the game log', err);
            }
        }
        await server.broadcast(EventType.GAME_STATE, state);
        broadcastHubState();
    }

    // --- session state ----------------------------------------------------
    // Who the Hub is signed in as, sent to each client as it attaches and
    // broadcast on change, so a mirror can re-fetch the user once the Hub has
    // signed back in. The cookies themselves stay here: clients once kept a
    // copy for the offline fallback, but VRChat revokes a session token that
    // a second client uses, and theirs was used for every notification
    // avatar. The fingerprint still follows the jar, by hash. See
    // server/sessionBroadcast.js.

    /** @returns {Promise<{ fingerprint: string, session: object }>} */
    async function currentSession() {
        const cookies = await natives.WebApi.GetCookies();
        const userId = stores.user.currentUser?.id ?? null;
        const jar = createHash('sha256')
            .update(String(cookies ?? ''))
            .digest('hex');
        return {
            fingerprint: `${watchState.isLoggedIn}:${userId}:${jar}`,
            session: {
                loggedIn: watchState.isLoggedIn,
                userId,
                displayName: stores.user.currentUser?.displayName ?? null
            }
        };
    }

    const server = createHubServer({
        port: config.port,
        host: config.host,
        token: config.token,
        tls: config.tls,
        log,
        handleCall,
        describe: () => ({
            hub: HUB_VERSION,
            // Advertises the `admin` frame; the migration tool checks for it.
            admin: true,
            databaseVersion: stores.vrcx.state.databaseVersion ?? 0,
            loggedIn: watchState.isLoggedIn,
            userId: stores.user.currentUser?.id ?? null,
            displayName: stores.user.currentUser?.displayName ?? null,
            // Which HTTP goes through the Hub: `client/remoteInterop.js`.
            endpointDomain: AppDebug.endpointDomain,
            gameState: registry.aggregate(),
            pipelineConnected: wsState.connected
        }),
        onConnect: (client) => {
            // A client back on a new link has failed every call of the old one,
            // so a transaction it had open there is finished with.
            sqliteGate.abandon(client.clientId).catch(() => {});
            registry.attach(client.clientId, client.clientName);
            client.uplinkStats = { gamelog: 0, backlog: 0, ipc: 0, gameState: 0, lastAt: 0 };
            if (stores.user.currentUser?.id) {
                sessionBroadcast.sendTo(client);
            }
            broadcastHubState();
        },
        onUplink: (kind, data, client) => handleUplink(kind, data, client),
        onDisconnect: (client) => {
            // The old link of a client that is already back on a new one can
            // close late; that client has not gone anywhere.
            if (!server.clientList.some((other) => other.clientId === client.clientId)) {
                registry.detach(client.clientId);
                sqliteGate.abandon(client.clientId).catch(() => {});
            }
            broadcastHubState();
        },
        onAdmin: handleAdmin
    });
    const sessionBroadcast = createSessionBroadcast({ server, event: EventType.SESSION, currentSession, log });

    /**
     * Local-machine data from a client. The Hub processes it exactly once,
     * which writes the rows, then echoes it to every other client so their
     * in-memory stores update. Clients have derived writes suppressed, so the
     * echo costs nothing in the database. The sender is not echoed to: it
     * handles its own copy when the uplink is acknowledged, which is once the
     * returned work has settled (`server/wsServer.js`). An echo sent while
     * its link was down was lost to it for good.
     *
     * @param {string} kind
     * @param {any} data
     * @param {object} client - the socket it came from
     * @returns {Promise<void> | undefined} the queued work, for the acknowledgement
     */
    function handleUplink(kind, data, client) {
        const stats = client.uplinkStats;
        if (stats) {
            stats.lastAt = Date.now();
        }
        try {
            switch (kind) {
                case UplinkKind.GAME_LOG:
                    if (stats) {
                        stats.gamelog += data?.length ?? 0;
                    }
                    return inGameLogOrder(kind, async () => {
                        await replayGameLogLines(data, (line) => stores.gameLog.addGameLogEvent(line));
                        await server.broadcast(EventType.GAMELOG, data, { exceptClientId: client.clientId });
                    });

                case UplinkKind.GAME_LOG_BACKLOG:
                    if (stats) {
                        stats.backlog += data?.length ?? 0;
                    }
                    return inGameLogOrder(kind, async () => {
                        await replayGameLogBacklog(Array.isArray(data) ? data : [], addGameLogEntry);
                        await server.broadcast(EventType.GAMELOG_BACKLOG, data, { exceptClientId: client.clientId });
                    });

                case UplinkKind.IPC:
                    if (stats) {
                        stats.ipc += 1;
                    }
                    return inGameLogOrder(kind, async () => {
                        await stores.vrcx.ipcEvent(data);
                        // `Ping`, `MsgPing` and `Event7List` are processed on the
                        // sender as well as here; echoing them would double that.
                        if (isEchoedIpc(data)) {
                            await server.broadcast(EventType.IPC, data, { exceptClientId: client.clientId });
                        }
                    });

                case UplinkKind.GAME_STATE:
                    if (stats) {
                        stats.gameState += 1;
                    }
                    registry.report(client.clientId, data, client.clientName);
                    break;

                default:
                    log(`Ignoring unknown uplink kind: ${kind}`);
            }
        } catch (err) {
            log(`Failed to handle uplink "${kind}"`, err);
        }
    }

    // Game log lines, the start-up backlog, Photon events and game state
    // changes are processed in the order they arrived, each finished before
    // the next starts; see shared/gameLogReplay.js.
    const inGameLogOrder = createOrderedQueue((kind, err) => log(`Failed to handle uplink "${kind}"`, err));

    // Relay every VRChat pipeline message to the connected clients.
    setPipelineObserver((raw) => {
        server.broadcast(EventType.PIPELINE, raw);
        profileWatch.onPipeline(raw);
    });

    // Rows a mirror cannot derive from the pipeline, as the Hub wrote them.
    observeHubWrites((method, entry) => {
        server.broadcast(EventType.FEED, entry).catch(() => {});
    });

    // The status bar on a mirror shows the *Hub's* pipeline, since the mirror
    // has none of its own.
    const stopPipelineWatch = watch(
        () => wsState.connected,
        (connected) => {
            log(`VRChat pipeline ${connected ? 'connected' : 'disconnected'}`);
            broadcastHubState();
        }
    );

    const sessionTimer = setInterval(() => {
        sessionBroadcast.broadcastIfChanged().catch(() => {});
    }, 15000);
    sessionTimer.unref?.();

    await server.start();
    log(`Listening on ${config.host}:${config.port}`);
    log(`Token: ${config.configDir}/hub-token`);

    // --- status page ------------------------------------------------------
    const status = createStatusServer({
        port: config.statusPort,
        host: config.host,
        getStatus: () => ({
            version: HUB_VERSION,
            loggedIn: watchState.isLoggedIn,
            displayName: stores.user.currentUser?.displayName ?? null,
            pipelineConnected: wsState.connected,
            clientCount: server.clientCount,
            databaseVersion: stores.vrcx.state.databaseVersion ?? 0,
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            gameState: registry.aggregate(),
            location: stores.location.lastLocation.location || null,
            clients: server.clientList.map((client) => ({
                clientId: client.clientId,
                name: client.clientName,
                remote: client.remoteLabel,
                connectedAt: client.connectedAt ?? null,
                gameState: registry.snapshot().find((entry) => entry.clientId === client.clientId) ?? null,
                uplink: client.uplinkStats ?? null
            })),
            detached: registry.snapshot().filter((entry) => !entry.attached),
            effectiveSettings: {
                gameLogDisabled: stores.advancedSettings?.gameLogDisabled ?? null,
                autoStateChangeEnabled: stores.generalSettings?.autoStateChangeEnabled ?? null,
                relaunchVRChatAfterCrash: stores.advancedSettings?.relaunchVRChatAfterCrash ?? null
            },
            stats: {
                requests: coalesced.stats,
                transactions: sqliteGate.stats,
                settings: configSync.stats,
                profiles: profileWatch.stats
            }
        })
    });
    await status.start();
    if (config.statusPort) {
        log(`Status page on http://${config.host}:${config.statusPort}/`);
    }

    // --- start collecting -------------------------------------------------
    // Last, so that a client connecting during sign-in already has a socket to
    // connect to and sees the session events as they happen.
    const shutdown = new AbortController();
    if (startRuntime) {
        // A client entered the code: resume that session now, not after the back-off.
        signInGate.onAnswered(() => signInWake());
        const databaseReady = await startHubRuntime(stores, {
            log,
            signal: shutdown.signal,
            signInGate,
            onRetryControls: (controls) => {
                signInWake = controls.wake;
            },
            // A sign-in that fails with no HTTP status never left the .NET
            // side. Say whether the box can reach VRChat at all, since on a
            // headless machine that is the whole question.
            onSignInFailure: async (err) => {
                if (err?.status && err.status > 0) {
                    return;
                }
                const report = await diagnoseVrchatReachability({ configDir: config.configDir });
                log(report.detail);
                for (const line of report.advice) {
                    log(`  ${line}`);
                }
            }
        });
        if (!databaseReady) {
            log('Database did not initialise; the Hub is up but will not collect.');
        }
    }

    let stopping = false;
    /**
     * @returns {Promise<void>}
     */
    async function stop() {
        if (stopping) {
            return;
        }
        stopping = true;
        log('Shutting down');
        shutdown.abort();
        clearInterval(sessionTimer);
        friendListRetry.dispose();
        stopPipelineWatch();
        setPipelineObserver(null);
        observeHubWrites(null);
        profileWatch.dispose();
        registry.dispose();
        // Let what was taken finish while its senders are still attached, so
        // it is written and acknowledged rather than half done. What is not
        // finished in time is not acknowledged, and is sent again to the next
        // Hub. The acknowledgements go out after the work, so they are waited
        // for too; a socket closed first would drop them.
        let drainTimer;
        await Promise.race([
            inGameLogOrder.drain().then(() => server.flushAcks()),
            new Promise((resolve) => {
                drainTimer = setTimeout(resolve, STOP_DRAIN_MS);
            })
        ]);
        clearTimeout(drainTimer);
        await server.stop();
        await status.stop();
        app.unmount();
        if (!config.dryRun) {
            shutdownNativeBridge({ ...natives, SQLite: nativeSQLite });
        }
    }

    for (const signal of installSignalHandlers ? ['SIGINT', 'SIGTERM'] : []) {
        process.on(signal, () => {
            stop()
                .then(() => process.exit(0))
                .catch((err) => {
                    console.error('[hub] Shutdown failed:', err);
                    process.exit(1);
                });
        });
    }

    return { stop, server, status, stores, config, requestRestart, registry, sqliteGate, configSync };
}
