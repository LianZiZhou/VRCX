/**
 * [hub] The Hub keeps the bio log.
 *
 * VRChat stopped putting `bio` in pipeline user updates, so upstream (080d7737)
 * diffs it against a cache whenever a public profile is fetched
 * (`userCoordinator.js#applyPublicProfile`). On a desktop that happens when
 * someone opens a profile, and otherwise once the cached copy is a week old.
 * Two things follow for a Hub:
 *
 *   - A profile a mirror opens is fetched *through* the Hub, but only the
 *     mirror ever processed the response, and a mirror cannot write. So the
 *     Hub now processes every profile response a client receives, as if it
 *     had fetched the profile itself (`observeClientCall`), and the mirrors
 *     get the row it writes (`feed` events; see `client/databaseGuard.js`).
 *   - Nobody opens profiles on a Hub, and the week-old rule meant a second
 *     change within a week of the first went unseen for the rest of that week.
 *     So the Hub refreshes a friend's profile when the friend shows up in the
 *     pipeline and was last fetched more than `refreshMs` ago, a few at a time
 *     (`onPipeline`).
 *
 * Every fetch also marks the cached row as fetched (`markFetched`). Upstream
 * only touches it when the bio changed, so a friend whose bio never changes
 * looked stale forever and was fetched again on every single update.
 */

/** Pipeline messages that say a friend is around. */
const PRESENCE_TYPES = new Set(['friend-online', 'friend-active', 'friend-update', 'friend-location']);

/** A friend's profile is refreshed at most this often. */
export const PROFILE_REFRESH_MS = 2 * 60 * 60 * 1000;
/** And refreshes are this far apart, so a pipeline burst is not a request burst. */
export const PROFILE_FETCH_SPACING_MS = 3000;

/**
 * @param {any} options - a WebApi request, as an object or its JSON
 * @returns {string | null} the user id when this is a public profile GET
 */
export function profileUserIdFromRequest(options) {
    let request = options;
    if (typeof request === 'string') {
        try {
            request = JSON.parse(request);
        } catch {
            return null;
        }
    }
    if ((request?.method ?? 'GET').toUpperCase() !== 'GET' || typeof request?.url !== 'string') {
        return null;
    }
    let path;
    try {
        path = new URL(request.url).pathname;
    } catch {
        return null;
    }
    // `profile/<id>` only; `profile/<id>/private` is the signed-in user's own.
    const match = /\/profile\/([^/]+)$/.exec(path);
    return match ? decodeURIComponent(match[1]) : null;
}

/**
 * @param {string} raw - a pipeline message, as VRChat sent it
 * @returns {string | null} the friend it is about, for presence messages
 */
export function presenceUserId(raw) {
    try {
        const message = JSON.parse(raw);
        if (!PRESENCE_TYPES.has(message?.type)) {
            return null;
        }
        const content = typeof message.content === 'string' ? JSON.parse(message.content) : message.content;
        return typeof content?.userId === 'string' ? content.userId : null;
    } catch {
        return null;
    }
}

/**
 * @typedef {object} ProfileWatchOptions
 * @property {(json: object) => void} applyProfile - upstream's `applyPublicProfile`
 * @property {(userId: string) => Promise<any>} fetchProfile - upstream's `userRequest.getPublicProfile`
 * @property {(userId: string) => void | Promise<void>} markFetched
 * @property {(userId: string) => boolean} isFriend
 * @property {() => boolean} canFetch - signed in, friends loaded
 * @property {(message: string, detail?: any) => void} [log]
 * @property {number} [refreshMs]
 * @property {number} [spacingMs]
 * @property {() => number} [now]
 */

/**
 * @param {ProfileWatchOptions} options
 */
export function createProfileWatch(options) {
    const {
        applyProfile,
        fetchProfile,
        markFetched,
        isFriend,
        canFetch,
        log = () => {},
        refreshMs = PROFILE_REFRESH_MS,
        spacingMs = PROFILE_FETCH_SPACING_MS,
        now = Date.now
    } = options;

    /** @type {Map<string, number>} userId -> when its profile was last fetched */
    const lastFetched = new Map();
    /** @type {Set<string>} waiting to be refreshed, in arrival order */
    const queue = new Set();
    let timer = null;
    let disposed = false;
    const stats = { refreshed: 0, fromClients: 0, failed: 0 };

    /** @param {string} userId */
    function fetched(userId) {
        // Only a friend's entry is ever read. A client fetches the profile of
        // every stranger who joins its instance, and those stayed for the life
        // of the process.
        if (isFriend(userId)) {
            lastFetched.set(userId, now());
        }
        queue.delete(userId);
        try {
            Promise.resolve(markFetched(userId)).catch((err) => log('Could not mark a profile as fetched', err));
        } catch (err) {
            log('Could not mark a profile as fetched', err);
        }
    }

    function schedule() {
        if (timer || disposed || queue.size === 0) {
            return;
        }
        timer = setTimeout(drainOne, spacingMs);
        timer.unref?.();
    }

    async function drainOne() {
        timer = null;
        const [userId] = queue;
        if (userId === undefined) {
            return;
        }
        queue.delete(userId);
        if (canFetch() && isFriend(userId) && isDue(userId)) {
            // Before the request: a pipeline burst for the same friend while it
            // is in flight must not queue it again.
            lastFetched.set(userId, now());
            try {
                await fetchProfile(userId);
                stats.refreshed++;
                fetched(userId);
            } catch (err) {
                stats.failed++;
                log(`Could not refresh the profile of ${userId}`, err?.message ?? err);
            }
        }
        schedule();
    }

    /** @param {string} userId */
    function isDue(userId) {
        return now() - (lastFetched.get(userId) ?? -Infinity) >= refreshMs;
    }

    return {
        stats,

        /**
         * A client's interop call has returned. If it was a public profile,
         * process it here, where the bio diff can be written.
         *
         * @param {string} className
         * @param {string} method
         * @param {any[]} args
         * @param {any} result - `{ status, message }`
         */
        observeClientCall(className, method, args, result) {
            if (className !== 'WebApi' || (method !== 'Execute' && method !== 'ExecuteJson')) {
                return;
            }
            if (result?.status !== 200) {
                return;
            }
            const userId = profileUserIdFromRequest(args?.[0]);
            if (!userId) {
                return;
            }
            let json;
            try {
                json = JSON.parse(result.message);
            } catch {
                return;
            }
            if (json?.id !== userId) {
                return;
            }
            stats.fromClients++;
            fetched(userId);
            json.$lastFetch = now();
            try {
                applyProfile(json);
            } catch (err) {
                log(`Could not process the profile of ${userId}`, err);
            }
        },

        /**
         * @param {string} raw - a pipeline message
         */
        onPipeline(raw) {
            if (disposed) {
                return;
            }
            const userId = presenceUserId(raw);
            if (!userId || !isDue(userId) || !isFriend(userId)) {
                return;
            }
            queue.add(userId);
            schedule();
        },

        dispose() {
            disposed = true;
            clearTimeout(timer);
            timer = null;
            queue.clear();
        }
    };
}
