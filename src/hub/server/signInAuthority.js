/**
 * [hub] One authority over the Hub's VRChat session.
 *
 * Upstream's recovery from a 401 assumes one user in one window. On the Hub,
 * where the data core and every mirror share one cookie jar, it destroyed
 * every new session within seconds (2026-10-06; four independent code audits
 * agreed):
 *
 *   1. `WebApi.ClearCookies()` (C#) does not empty the jar: it installs a new
 *      `CookieContainer` and a new `HttpClient`. A request already in flight
 *      keeps the old client, so the `Set-Cookie` of a sign-in that is in flight
 *      when the jar is cleared lands in the container nothing reads any more.
 *      The sign-in says 200 and "Hello there"; everything after it carries no
 *      `auth` and VRChat answers "Missing Credentials".
 *   2. One failing request starts two recoveries at once: `services/request.js`
 *      calls `handleAutoLogin()` (a password sign-in) and
 *      `friendSyncCoordinator.js` calls `handleLogoutEvent()` (which clears the
 *      jar, without awaiting it). They overlap, which is (1); and the sign-out
 *      resets the auto-login counter, so upstream's three-per-hour stop never
 *      comes.
 *   3. Every 401 still in flight with the dead token starts another round;
 *      re-logins restored the cookies saved at the previous sign-in over the
 *      fresh ones; the Hub's own retry signed in with the password while a
 *      person was entering an OTP for another session; and clients could clear
 *      or replace the jar, or sign in, over the link at any moment.
 *
 * So, on the Hub:
 *
 *   - everything that changes the session -- a re-login, a sign-out, clearing
 *     or setting cookies, a client's sign-in or two-factor verification -- runs
 *     one at a time under `createSessionLock()`, and the lock is not released
 *     until work started inside it has finished (upstream's un-awaited
 *     `clearCookies()` included);
 *   - clearing the jar first waits for the requests in flight, so no response
 *     can land in a discarded container, and it keeps the `twoFactorAuth`
 *     device cookie;
 *   - a 401 or an automatic sign-out acts only if the session really is gone,
 *     checked with `auth/user` *and* an endpoint outside it, once per burst;
 *   - saved cookies never overwrite the jar;
 *   - while VRChat waits for a second factor, nothing signs in with the
 *     password; once someone answers it, the Hub resumes that session.
 */

import { sessionCaller } from './sessionAudit.js';

/** A pending second factor older than this no longer holds off a password sign-in. */
export const SECOND_FACTOR_WAIT_MS = 10 * 60 * 1000;

/** A successful session check covers 401s arriving within this window. */
export const SESSION_CHECK_TTL_MS = 10 * 1000;

/**
 * The Hub's own password sign-ins: at most this many per hour, this far
 * apart. On 2026-10-07 a session that died for good got eleven in eleven
 * seconds, and VRChat answered the twelfth with 401. A person can always sign
 * in from a client; the Hub just stops trying.
 */
export const MAX_SIGN_INS_PER_HOUR = 3;
export const MIN_SIGN_IN_GAP_MS = 60 * 1000;

/**
 * After VRChat would not say whether the session works (a 429, a 5xx, no
 * connection), the next check waits this long, doubling up to the cap. Every
 * 401 used to ask again at once, at an `auth/user` that was already being
 * rate-limited.
 */
export const UNDECIDED_RECHECK_MIN_MS = 15 * 1000;
export const UNDECIDED_RECHECK_MAX_MS = 5 * 60 * 1000;

/** How long a jar clear waits for the requests in flight before going ahead anyway. */
export const DRAIN_TIMEOUT_MS = 15 * 1000;

const DEVICE_COOKIE = 'twoFactorAuth';

/**
 * WebApi's cookie blob: base64 of a JSON array of .NET `Cookie` objects.
 *
 * @param {string | null | undefined} blob
 * @returns {Array<{ Name: string }>}
 */
export function decodeCookies(blob) {
    if (!blob) {
        return [];
    }
    try {
        const list = JSON.parse(Buffer.from(String(blob), 'base64').toString('utf8'));
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

/**
 * @param {Array<object>} cookies
 * @returns {string}
 */
export function encodeCookies(cookies) {
    return Buffer.from(JSON.stringify(cookies), 'utf8').toString('base64');
}

/**
 * @param {object} cookie
 * @returns {string}
 */
function cookieKey(cookie) {
    return `${String(cookie?.Domain ?? '').replace(/^\./, '')}|${cookie?.Path ?? '/'}|${cookie?.Name}`;
}

/**
 * @param {string | null | undefined} blob
 * @returns {string} the same jar with only the two-factor device cookie in it
 */
export function deviceCookiesOnly(blob) {
    return encodeCookies(decodeCookies(blob).filter((cookie) => cookie?.Name === DEVICE_COOKIE));
}

/**
 * A FIFO mutex for session changes.
 *
 * Deliberately not re-entrant. An earlier version told nested calls apart with
 * AsyncLocalStorage, and that context leaks: every timer and request started
 * inside a locked task inherits it, so the friend-list retry scheduled from a
 * declined sign-out, or a 401 from the burst a sign-in starts, looked
 * "nested", skipped the queue, and ran a re-login next to the check it was
 * meant to wait for. Instead, nothing that runs under the lock calls into the
 * lock again: the Hub's own re-login does not go through upstream's
 * auto-login flow (which signs out from inside), and jar clears do not take
 * the lock -- a task that may have caused one waits for it with
 * `jar.whenSettled()` before it lets go.
 *
 * @returns {{ run: <T>(task: () => Promise<T> | T) => Promise<T>, readonly held: boolean }}
 */
export function createSessionLock() {
    let tail = Promise.resolve();
    let held = false;
    return {
        run(task) {
            const result = tail.then(async () => {
                held = true;
                try {
                    return await task();
                } finally {
                    held = false;
                }
            });
            tail = result.catch(() => {});
            return result;
        },
        get held() {
            return held;
        }
    };
}

/**
 * Keeps track of where the Hub's sign-in stands, from what `sessionAudit.js`
 * sees go past.
 *
 * @param {{ now?: () => number }} [options]
 */
export function createSignInGate(options = {}) {
    const { now = Date.now } = options;
    let secondFactorSince = null;
    let answeredSinceSignIn = false;
    let signedOutByPerson = false;
    let signIns = 0;
    const answeredListeners = new Set();
    const signedOutListeners = new Set();

    /** @param {boolean} value */
    const setSignedOutByPerson = (value) => {
        if (signedOutByPerson === value) {
            return;
        }
        signedOutByPerson = value;
        for (const listener of signedOutListeners) {
            listener(value);
        }
    };

    return {
        /**
         * @param {'sign-in' | 'two-factor verification'} kind
         * @param {import('./sessionAudit.js').SessionOutcome} outcome
         */
        note(kind, outcome) {
            if (kind === 'sign-in' && outcome.status === 200) {
                secondFactorSince = outcome.secondFactor.length > 0 ? now() : null;
                answeredSinceSignIn = false;
                if (outcome.secondFactor.length === 0) {
                    signIns += 1;
                }
                setSignedOutByPerson(false);
            } else if (kind === 'two-factor verification' && outcome.status === 200 && !outcome.unverified) {
                secondFactorSince = null;
                answeredSinceSignIn = true;
                signIns += 1;
                for (const listener of answeredListeners) {
                    listener();
                }
            }
        },
        /** @returns {boolean} whether VRChat is waiting for someone to enter a code */
        secondFactorPending() {
            return secondFactorSince !== null && now() - secondFactorSince < SECOND_FACTOR_WAIT_MS;
        },
        /** @returns {boolean} whether the jar holds a session a client has just verified */
        secondFactorAnswered() {
            return answeredSinceSignIn;
        },
        /**
         * How many sign-ins, by anyone, have left a usable session in the jar:
         * a password sign-in VRChat answered with a user, or an answered second
         * factor. It changes exactly when the jar gets a new session, which
         * `lastUserLoggedIn` does not tell: every mirror that stays signed in
         * writes it again from its update loop, with no sign-in behind it.
         *
         * @returns {number}
         */
        signInCount() {
            return signIns;
        },
        /** The Hub is signed in, or its session checked out; whatever was pending is settled. */
        settled() {
            secondFactorSince = null;
            answeredSinceSignIn = false;
            setSignedOutByPerson(false);
        },
        /** Someone signed the Hub out from a client; it stays out until someone signs in. */
        noteSignOutByPerson() {
            setSignedOutByPerson(true);
        },
        /** @returns {boolean} whether the Hub was signed out on purpose and nobody has signed in since */
        signedOutByPerson() {
            return signedOutByPerson;
        },
        /** @param {() => void} listener */
        onAnswered(listener) {
            answeredListeners.add(listener);
            return () => answeredListeners.delete(listener);
        },
        /**
         * @param {(signedOut: boolean) => void} listener - told whenever `signedOutByPerson()` changes,
         *   so the session keeper can keep it across a restart
         */
        onSignedOutByPerson(listener) {
            signedOutListeners.add(listener);
            return () => signedOutListeners.delete(listener);
        }
    };
}

/**
 * Wrap the WebApi binding so the cookie jar only ever moves forward and is
 * never cleared under a request in flight. Same Proxy-over-empty-target shape
 * as `webApiLog.js`.
 *
 * @param {object} WebApi
 * @param {object} options
 * @param {(message: string) => void} options.log
 * @param {number} [options.drainTimeoutMs]
 * @returns {object} the wrapped binding, plus `whenSettled()`: resolves once no jar clear is pending
 */
export function guardCookieJar(WebApi, options) {
    const { log, drainTimeoutMs = DRAIN_TIMEOUT_MS } = options;
    let inFlight = 0;
    /** @type {Set<Promise<void>>} */
    const clearing = new Set();
    /** @type {Set<() => void>} */
    const idleWaiters = new Set();

    function settleOne() {
        inFlight -= 1;
        if (inFlight === 0) {
            for (const wake of idleWaiters) {
                wake();
            }
            idleWaiters.clear();
        }
    }

    /** @returns {Promise<boolean>} whether the requests in flight finished in time */
    function drained() {
        if (inFlight === 0) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                idleWaiters.delete(wake);
                resolve(false);
            }, drainTimeoutMs);
            const wake = () => {
                clearTimeout(timer);
                resolve(true);
            };
            idleWaiters.add(wake);
        });
    }

    const wrapped = {
        async ExecuteJson(requestJson) {
            inFlight += 1;
            try {
                return await WebApi.ExecuteJson(requestJson);
            } finally {
                settleOne();
            }
        },
        SetCookies(blob) {
            const current = new Set(decodeCookies(WebApi.GetCookies()).map(cookieKey));
            const incoming = decodeCookies(blob);
            const missing = incoming.filter((cookie) => !current.has(cookieKey(cookie)));
            if (missing.length < incoming.length) {
                const kept = incoming.length - missing.length;
                log(`Kept the Hub's own VRChat cookies over ${kept} older cop${kept === 1 ? 'y' : 'ies'}`);
            }
            if (missing.length > 0) {
                WebApi.SetCookies(encodeCookies(missing));
            }
        },
        ClearCookies() {
            const clear = (async () => {
                if (!(await drained())) {
                    log(`Clearing the VRChat cookies with ${inFlight} request(s) still out after waiting`);
                }
                // Synchronous from here on: nothing can start in between.
                const device = deviceCookiesOnly(WebApi.GetCookies());
                WebApi.ClearCookies();
                if (decodeCookies(device).length > 0) {
                    WebApi.SetCookies(device);
                    log('Kept the remembered two-factor device across the sign-out');
                }
            })();
            clearing.add(clear);
            clear.finally(() => clearing.delete(clear)).catch(() => {});
            return clear;
        },
        async whenSettled() {
            while (clearing.size > 0) {
                await Promise.allSettled([...clearing]);
            }
        }
    };

    return new Proxy(
        {},
        {
            get(_, prop) {
                if (Object.hasOwn(wrapped, prop)) {
                    return wrapped[prop];
                }
                const value = WebApi[prop];
                return typeof value === 'function' ? value.bind(WebApi) : value;
            },
            has(_, prop) {
                return Object.hasOwn(wrapped, prop) || prop in WebApi;
            }
        }
    );
}

/**
 * Answer every dialog upstream opens at once, as if dismissed: a Hub has no
 * window, and an awaited dialog would otherwise wait forever. Upstream awaits
 * the primary password prompt before a sign-in, and one that never settled
 * held the session lock for good.
 *
 * @param {object | undefined} modal - the modal store; its openers are replaced
 * @param {(message: string) => void} log
 */
export function answerDialogsHeadlessly(modal, log) {
    if (!modal) {
        return;
    }
    const dismissed = (kind) => (options) => {
        log(`Dismissed a ${kind} nobody can answer on a Hub: ${options?.title ?? '(untitled)'}`);
        return Promise.resolve(
            kind === 'alert' ? { ok: true, reason: 'ok' } : { ok: false, reason: 'cancel', value: '' }
        );
    };
    for (const kind of ['confirm', 'alert', 'prompt']) {
        if (typeof modal[kind] === 'function') {
            modal[kind] = dismissed(kind);
        }
    }
}

/**
 * Replace the auth store's session entry points on the Hub. Upstream reaches
 * these through the store object -- `services/request.js` calls
 * `authStore.handleAutoLogin()`, `friendSyncCoordinator.js` and
 * `services/request.js` call `authStore.handleLogoutEvent()`, the session
 * keeper calls `authStore.relogin()` -- so replacing the store's members
 * catches them. What the store calls inside its own closure (`relogin`'s
 * sign-out on failure, `login()`'s clearCookies) is not caught here; those
 * only ever clear the jar, which `guardCookieJar` drains, and the task that
 * caused them waits for `jar.whenSettled()`.
 *
 * The Hub's re-login after a 401 does not run upstream's
 * `runHandleAutoLoginFlow`: that signs out from inside itself (the three-per-
 * hour rule), which under one lock would wait for itself, and its counter is
 * reset by every sign-out anyway. The check-first rule here replaces it.
 *
 * @param {object} auth - the auth store. Its session actions are replaced, deliberately;
 *   this is not state, and the lint rule against store assignment does not apply to it.
 * @param {object} options
 * @param {ReturnType<typeof createSignInGate>} options.gate
 * @param {ReturnType<typeof createSessionLock>} options.lock
 * @param {{ whenSettled?: () => Promise<void> }} [options.jar] - the guarded WebApi
 * @param {() => Promise<boolean>} options.sessionAnswers - does the current jar get a user and data back
 * @param {(message: string) => void} options.log
 * @param {() => boolean} [options.primaryPasswordEnabled] - upstream never signs in by itself then
 * @param {() => Promise<void>} [options.dropSession] - empty the jar but for the device cookie (the guarded ClearCookies)
 * @param {() => void} [options.onSignOutDeclined] - an automatic sign-out was skipped; e.g. load the friends again
 * @param {() => boolean} [options.isSignedIn] - whether the Hub counts as signed in (`watchState.isLoggedIn`)
 * @param {() => number} [options.now]
 * @returns {{ signOutByPerson: () => Promise<void> }}
 */
export function governSignIn(auth, options) {
    const {
        gate,
        lock,
        jar = {},
        sessionAnswers,
        log,
        primaryPasswordEnabled = () => false,
        dropSession = async () => {},
        onSignOutDeclined = () => {},
        isSignedIn = () => true,
        now = Date.now
    } = options;
    /** @type {number[]} when the Hub signed in with the password, and VRChat answered */
    const signIns = [];
    /** When the Hub last tried, answered or not: the minute's gap counts every try. */
    let lastAttemptAt = -Infinity;

    /**
     * A password sign-in by the Hub, if the brake allows one. Called under
     * the lock.
     *
     * First the dead `auth` cookie goes. With it still in the jar VRChat
     * answers the Basic sign-in with 200 and a user but sets no new `auth`, so
     * the next request is "Missing Credentials" again -- every storm since
     * 2026-10-05 had that shape, and the only sign-ins that held came straight
     * after a sign-out had emptied the jar.
     *
     * The hourly brake is for sign-ins VRChat answered. One that never got an
     * answer (no connection, a 5xx; `getConfig` comes first and is often what
     * failed) is given back, or a short outage spent all three and kept the
     * Hub signed out for the rest of the hour. A 429 is an answer and counts.
     *
     * @param {any} user - a saved login
     * @param {any} reloginOptions
     * @returns {Promise<boolean>} whether a sign-in was attempted
     */
    async function passwordSignIn(user, reloginOptions) {
        const recent = signIns.filter((at) => now() - at < 60 * 60 * 1000);
        signIns.splice(0, signIns.length, ...recent);
        if (recent.length >= MAX_SIGN_INS_PER_HOUR) {
            log(
                `Not signing in again: ${recent.length} password sign-ins in the last hour already; ` +
                    'sign in from a client, or wait'
            );
            return false;
        }
        if (now() - lastAttemptAt < MIN_SIGN_IN_GAP_MS) {
            log('Not signing in again yet: the last password sign-in was less than a minute ago');
            return false;
        }
        const at = now();
        signIns.push(at);
        lastAttemptAt = at;
        verifiedAt = -Infinity;
        undecided.clear();
        await dropSession();
        try {
            await relogin(withoutSavedCookies(user), reloginOptions);
        } catch (err) {
            const status = Number(err?.status);
            if (status === 0 || status === -1 || status >= 500) {
                signIns.splice(signIns.indexOf(at), 1);
                log(`The password sign-in got no answer from VRChat (${status}); not counting it against the brake`);
            }
            throw err;
        } finally {
            // relogin's failure path signs out, which clears the jar.
            await settled();
        }
        return true;
    }
    const handleLogoutEvent = auth.handleLogoutEvent;
    const relogin = auth.relogin;
    const settled = () => (typeof jar.whenSettled === 'function' ? jar.whenSettled() : Promise.resolve());
    let autoLoginInFlight = null;
    let signOutInFlight = null;
    let verifiedAt = -Infinity;

    /** The back-off after a check VRChat would not answer; see UNDECIDED_RECHECK_MIN_MS. */
    const undecided = {
        until: -Infinity,
        delay: 0,
        /** @returns {boolean} whether the last check could not tell, too recently to ask again */
        held() {
            return now() < this.until;
        },
        noteUnknown() {
            this.delay = Math.min(this.delay ? this.delay * 2 : UNDECIDED_RECHECK_MIN_MS, UNDECIDED_RECHECK_MAX_MS);
            this.until = now() + this.delay;
        },
        clear() {
            this.until = -Infinity;
            this.delay = 0;
        }
    };

    /**
     * Whether the jar's session still works: `'yes'`, `'no'`, or `'unknown'`
     * when VRChat or the network did not give a straight answer (no
     * connection, a 5xx, a 429). Only a `'no'` ends a session. A blip used to
     * count as "gone", and an outage then signed out a session that was fine
     * and spent the password sign-ins on it.
     *
     * Callers look at `undecided.held()` first: while it holds, there is
     * nothing new to ask.
     *
     * @returns {Promise<'yes' | 'no' | 'unknown'>}
     */
    async function sessionState() {
        if (now() - verifiedAt < SESSION_CHECK_TTL_MS) {
            return 'yes';
        }
        let state = 'unknown';
        try {
            const answer = await sessionAnswers();
            state = answer === true ? 'yes' : answer === false ? 'no' : (answer ?? 'unknown');
        } catch {
            // Could not tell.
        }
        if (state === 'unknown') {
            undecided.noteUnknown();
        } else {
            undecided.clear();
        }
        if (state === 'yes') {
            verifiedAt = now();
            // A session that works has nothing pending: a second factor a
            // client answered without the Hub ever being signed out included,
            // which otherwise kept the Hub from ever using its password again.
            gate.settled?.();
        }
        return state;
    }

    /**
     * The saved login, password and all, without the cookies saved beside it:
     * the jar is the source of truth on the Hub, the saved copy is older.
     *
     * @param {any} user
     */
    const withoutSavedCookies = (user) => {
        const { cookies: _saved, ...rest } = user ?? {};
        return rest;
    };

    /**
     * Under the lock, with the session known to be gone.
     *
     * @returns {Promise<boolean>} whether a sign-in was attempted
     */
    async function signBackIn() {
        const userId = auth.loginForm?.lastUserLoggedIn;
        if (!userId) {
            // Signed out already (upstream's sign-out empties it): the
            // session keeper takes it from here.
            return true;
        }
        if (gate.signedOutByPerson?.()) {
            // `lastUserLoggedIn` can be back without anyone signing in: a
            // mirror that stays signed in writes it again from its update loop.
            log('Not signing in again: a person signed the Hub out, and nobody has signed in since');
            return true;
        }
        if (primaryPasswordEnabled()) {
            log('Not signing in again: the primary password is on, which upstream never signs in past');
            return false;
        }
        const user = await auth.getSavedCredentials(userId);
        if (!user) {
            log(`Not signing in again: no saved login for ${userId}`);
            return false;
        }
        log('The session is gone; signing in again from the saved login');
        auth.setAttemptingAutoLogin?.(true);
        try {
            return await passwordSignIn(user, { shouldTrackLoginNetworkIssueHint: false });
        } catch (err) {
            const reason = String(err?.message ?? err).split(/\r?\n/)[0];
            log(`Signing in again failed: ${reason}`);
            return true;
        } finally {
            auth.setAttemptingAutoLogin?.(false);
        }
    }

    /**
     * Under the lock. The session is gone and the Hub may not sign in again
     * right now: sign out for real, rather than stay "signed in" on a dead
     * jar. That state looked healthy to everything else -- the session
     * keeper only starts on a sign-out, and a client's password sign-in was
     * answered with the dead session because the Hub was "signed in".
     */
    async function signOutDeadSession() {
        if (!isSignedIn()) {
            return;
        }
        log('Signing out: the session is gone and the Hub cannot sign in again by itself now');
        await handleLogoutEvent();
        await settled();
    }

    auth.handleAutoLogin = () => {
        if (autoLoginInFlight) {
            return autoLoginInFlight;
        }
        autoLoginInFlight = lock
            .run(async () => {
                if (gate.secondFactorPending()) {
                    log('Not signing in again: VRChat is waiting for a second factor, which a client has to enter');
                    return;
                }
                if (undecided.held()) {
                    // Said so when it asked; a 401 burst asks again only after the back-off.
                    return;
                }
                const state = await sessionState();
                if (state === 'yes') {
                    log(
                        'A 401 from a request sent with an older session; the session still works, not signing in again'
                    );
                    return;
                }
                if (state === 'unknown') {
                    log('A 401, but VRChat did not say whether the session still works; leaving it alone for now');
                    return;
                }
                verifiedAt = -Infinity;
                if (!(await signBackIn())) {
                    await signOutDeadSession();
                }
            })
            .finally(() => {
                autoLoginInFlight = null;
            });
        return autoLoginInFlight;
    };

    // Upstream also signs out by itself when the friend list fails to load.
    // On the Hub that is a reaction to a 401, and a sign-out clears the jar
    // and starts a password sign-in, so it is only worth doing when the
    // session really is gone.
    auth.handleLogoutEvent = (...args) => {
        if (signOutInFlight) {
            return signOutInFlight;
        }
        signOutInFlight = lock
            .run(async () => {
                if (undecided.held()) {
                    onSignOutDeclined();
                    return;
                }
                const state = await sessionState();
                if (state !== 'no') {
                    log(
                        state === 'yes'
                            ? 'Not signing out: the session still works'
                            : 'Not signing out: VRChat did not say whether the session still works'
                    );
                    onSignOutDeclined();
                    return;
                }
                verifiedAt = -Infinity;
                await handleLogoutEvent(...args);
                // runLogoutFlow does not await its clearCookies().
                await settled();
            })
            .finally(() => {
                signOutInFlight = null;
            });
        return signOutInFlight;
    };

    // The session keeper's own sign-in: under the lock like the rest.
    auth.relogin = (user, reloginOptions) =>
        lock.run(async () => {
            if (gate.secondFactorPending()) {
                throw new Error('VRChat is waiting for a second factor; a client has to enter it');
            }
            // Upstream asks for the primary password before it signs in, and
            // nobody can answer that on a Hub: the prompt never settled, and
            // the lock it was waiting under was never released.
            if (primaryPasswordEnabled()) {
                throw new Error('The primary password is on, which upstream never signs in past');
            }
            if (!(await passwordSignIn(user, reloginOptions))) {
                throw new Error('Held back: too many password sign-ins by the Hub recently');
            }
        });

    return {
        /**
         * Someone asked to sign out, from a client. Upstream's whole sign-out,
         * not just an empty jar: the jar alone left the Hub "signed in", and
         * its next request's 401 signed it straight back in with the saved
         * password. The session keeper then waits for someone to sign in.
         *
         * @returns {Promise<void>}
         */
        signOutByPerson: () =>
            lock.run(async () => {
                gate.noteSignOutByPerson?.();
                verifiedAt = -Infinity;
                undecided.clear();
                await handleLogoutEvent();
                await settled();
            })
    };
}

/**
 * @param {string} method - `Execute` or `ExecuteJson`
 * @param {any[]} args
 * @returns {any | null} the request options a client's WebApi call carries
 */
export function clientRequestOptions(method, args) {
    const raw = args?.[0];
    if (method === 'ExecuteJson' && typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }
    return raw && typeof raw === 'object' ? raw : null;
}

/**
 * What a client may do to the Hub's session over the link.
 *
 * - `GetCookies` answers with the two-factor device cookie only. Upstream's
 *   `updateStoredUser` on every mirror stored the whole jar, `auth` token
 *   included, in the shared `savedCredentials`, from where it was later
 *   written back over fresher cookies.
 * - `SetCookies` is refused: the jar is the Hub's, and every client call of it
 *   was upstream restoring a stale saved copy.
 * - `ClearCookies` goes through only when the person asked to sign out (the
 *   mirror marks it, see `client/sessionGuard.js`); otherwise it is an
 *   automatic sign-out on the client, and the session is the Hub's to repair.
 * - A password sign-in from a client is served with the current session while
 *   the Hub is signed in (the Authorization header is dropped), and otherwise
 *   runs under the session lock, as does a two-factor verification. Whether
 *   the Hub is signed in is asked again once the lock is free: a sign-in that
 *   finished while the client waited is used, not cleared for another one.
 * - What the Hub does about a client's call -- checking its session after a
 *   401, signing out for the person -- runs outside that client's
 *   `sessionCaller` context. Inside it, the Hub's own re-login and every timer
 *   and request it started were logged as the client's.
 *
 * @param {object} options
 * @param {ReturnType<typeof createSessionLock>} options.lock
 * @param {() => boolean} options.hubSignedIn
 * @param {{ signInCount: () => number }} [options.gate] - tells a sign-in that finished while a client
 *   waited for the lock; `watchState.isLoggedIn` turns true only a while after it
 * @param {(message: string) => void} options.log
 * @param {() => Promise<void>} [options.dropSession] - as for governSignIn: a dead `auth` keeps the new one out
 * @param {() => void} [options.onUnauthorized] - a client's request came back "Missing Credentials"; the Hub
 *   should check its session. Mirrors never repair it themselves, so without this a session that died while
 *   only mirrors were busy stayed dead until the Hub's own next request, minutes later.
 * @param {() => Promise<void>} [options.signOut] - a person signed out from a client: sign the Hub out
 *   (`governSignIn(...).signOutByPerson`); without it only the jar is emptied
 * @returns {(className: string, method: string, args: any[], client: any, next: () => Promise<any>) => Promise<any>}
 */
export function createClientSessionPolicy({
    lock,
    hubSignedIn,
    gate = null,
    log,
    dropSession = async () => {},
    onUnauthorized = () => {},
    signOut = null
}) {
    /** @param {any} result */
    const watch = (result) => {
        if (result?.status === 401 && String(result?.message ?? '').includes('Missing Credentials')) {
            sessionCaller.exit(onUnauthorized);
        }
        return result;
    };

    return async function apply(className, method, args, client, next) {
        if (className !== 'WebApi') {
            return next(args);
        }
        const who = client?.clientName ?? 'a client';
        switch (method) {
            case 'GetCookies':
                return deviceCookiesOnly(await next(args));
            case 'SetCookies':
                log(`Ignored ${who}'s VRChat cookies: the jar is the Hub's`);
                return undefined;
            case 'ClearCookies':
                if (args?.[0]?.userInitiated === true) {
                    log(`${who} signed the Hub out of VRChat`);
                    if (signOut) {
                        await sessionCaller.exit(signOut);
                        return undefined;
                    }
                    return lock.run(() => next([]));
                }
                log(`Ignored an automatic sign-out from ${who}: the Hub looks after its own session`);
                return undefined;
            case 'Execute':
            case 'ExecuteJson': {
                const request = clientRequestOptions(method, args);
                const headers = request?.headers ?? {};
                const authorization = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
                let path = '';
                try {
                    path = new URL(String(request?.url)).pathname;
                } catch {
                    // Not ours to judge; pass it on.
                }
                if (authorization && path.endsWith('/auth/user')) {
                    const withSession = () => {
                        const { [authorization]: _dropped, ...rest } = headers;
                        const stripped = { ...request, headers: rest };
                        return next([method === 'ExecuteJson' ? JSON.stringify(stripped) : stripped]);
                    };
                    if (hubSignedIn()) {
                        log(`${who} asked to sign in; the Hub is signed in already, answering with its session`);
                        return withSession();
                    }
                    const signInsBefore = gate?.signInCount();
                    return lock.run(async () => {
                        // The Hub's own sign-in may have held the lock. It is
                        // through by now, but `isLoggedIn` lags behind it.
                        if (hubSignedIn() || (gate && gate.signInCount() !== signInsBefore)) {
                            log(
                                `${who} asked to sign in; the Hub signed in while it waited, answering with its session`
                            );
                            return withSession();
                        }
                        await dropSession();
                        return next(args);
                    });
                }
                if (/\/auth\/twofactorauth\/[^/]+\/verify$/.test(path)) {
                    return lock.run(() => next(args));
                }
                return watch(await next(args));
            }
            default:
                return next(args);
        }
    };
}
