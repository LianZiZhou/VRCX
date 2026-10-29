/**
 * [hub] Keeps the upstream diff small.
 *
 * The whole maintenance argument for this fork is that rebasing onto upstream
 * stays cheap, which only holds while the changes to upstream files remain a
 * handful of small guarded blocks. Two things erode that quietly:
 *
 *   - reaching for an upstream file instead of adding a new one, and
 *   - running the formatter over an upstream file. The Hub formats with its own
 *     `src/hub/.oxfmtrc.json`, which does not match upstream's settings, so
 *     `oxfmt` rewrites whole files and turns a three-line change into a
 *     two-hundred-line one. That has already happened once during this work.
 *
 * This test fails when either does. If a change genuinely needs more room, move
 * the threshold deliberately rather than by accident.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../../..');

/**
 * Upstream files the Hub is allowed to touch, and how many changed lines each
 * may carry. Anything not listed here should be a new file under `src/hub/`.
 */
const ALLOWANCE = {
    // Four lines: `workflow_call` plus a comment, so the Hub's release
    // pipeline can reuse the client build instead of duplicating it.
    '.github/workflows/github_actions.yml': 6,
    'package.json': 12,
    'vitest.config.js': 6,
    'src/plugins/interopApi.js': 30,
    // The entry points both platforms' game log and game state converge on;
    // a mirror client sends from here rather than processing locally. Plus
    // the start-up backlog and the crash-restart row, which took the same
    // route nowhere until they were sent up too.
    'src/coordinators/gameLogCoordinator.js': 18,
    'src/coordinators/gameCoordinator.js': 18,
    // A mirror must not read the Hub's database to learn its own last
    // location: the Hub is still inserting that row.
    'src/coordinators/locationCoordinator.js': 12,
    // A friend who comes online while traveling gets an Online entry that
    // says "traveling" and, since upstream 654872fc (2024-11), no GPS for
    // the arrival either; the first stop after login was lost.
    'src/coordinators/userEventCoordinator.js': 6,
    'src/services/database/index.js': 15,
    // A failed request's Error was JSON.stringified into "{}", a 401 on a
    // mirror must not re-authenticate the Hub's session from the mirror, and a
    // sign-in (Authorization header) must not be merged with a plain GET of
    // the same URL: it got the plain request's 401 and signed the Hub out.
    'src/services/request.js': 20,
    // The fixed five-second reconnect after a close became one backing-off
    // retry, which also drops the worker-timers import it was the only use of.
    'src/services/websocket.js': 28,
    'src/stores/updateLoop.js': 60,
    'src/stores/vrcx.js': 44,
    // Upstream's auto-update installs plain VRCX over the fork, which dropped
    // mirror mode on a real client when upstream shipped v2026.09.16.
    'src/stores/vrcxUpdater.js': 4,
    // The Socket Inspect window: one more Vite entry, one more tray item.
    'src/vite.config.js': 4,
    'Dotnet/Cef/MainForm.Designer.cs': 16,
    'Dotnet/Cef/MainForm.cs': 10
};

/** Total across every upstream file. */
const TOTAL_ALLOWANCE = 240;

/**
 * @returns {string | null} a base commit to diff against, or null if we cannot
 *   determine one (a shallow clone, or no upstream ref present)
 */
function findBaseRef() {
    for (const ref of ['upstream/master', 'origin/master', 'master']) {
        try {
            execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
                cwd: repoRoot,
                stdio: ['ignore', 'pipe', 'ignore']
            });
            return ref;
        } catch {
            // Try the next candidate.
        }
    }
    return null;
}

/**
 * @param {string} baseRef
 * @returns {Map<string, number>} path -> changed lines
 */
function changedLinesByFile(baseRef) {
    // Line endings are not a change. Upstream commits some files with mixed
    // CRLF/LF, and its .gitattributes (`eol=crlf`) makes a fresh checkout
    // rewrite them all to CRLF, which without this counts them as ours.
    const output = execFileSync('git', ['diff', '--numstat', '--ignore-cr-at-eol', baseRef, '--', '.'], {
        cwd: repoRoot,
        encoding: 'utf8'
    });
    const result = new Map();
    for (const line of output.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        const [added, removed, path] = line.split('\t');
        if (added === '-' || removed === '-') {
            continue; // binary
        }
        result.set(path, Number(added) + Number(removed));
    }
    return result;
}

/**
 * @param {string} path
 * @returns {boolean} whether this file belongs to the Hub rather than upstream
 */
function isHubOwned(path) {
    return (
        path.startsWith('src/hub/') ||
        path === 'vitest.hub.config.js' ||
        path === 'src/vite.hub.config.js' ||
        path === 'build-scripts/build-hub.js' ||
        path === 'build-scripts/hub-merge-offline.js' ||
        path === 'build-scripts/hub-archive.js' ||
        path === 'build-scripts/package-hub.js' ||
        path === 'build-scripts/hub-sqlite-arm64.targets' ||
        // A new workflow file cannot conflict with upstream, so it counts as
        // ours even though it lives in an upstream directory.
        path === '.github/workflows/hub.yml' ||
        path === '.github/workflows/hub-release.yml' ||
        path.startsWith('docker/') ||
        path === 'package-lock.json' ||
        // The Socket Inspect window: new files beside upstream ones.
        path === 'src/socket-inspect.html' ||
        path.startsWith('src/socketInspect/') ||
        path === 'Dotnet/Cef/SocketInspectForm.cs' ||
        path === 'Dotnet/AppApi/Cef/SocketInspect.cs' ||
        // The standalone VRChat config.json editor (NativeAOT, FluentWin).
        path.startsWith('tools/VRChatConfig/')
    );
}

describe('upstream footprint', () => {
    const baseRef = findBaseRef();

    it.skipIf(!baseRef)('touches only the upstream files it is meant to', () => {
        const changed = changedLinesByFile(baseRef);
        const unexpected = [...changed.keys()].filter((path) => !isHubOwned(path) && !(path in ALLOWANCE));

        expect(
            unexpected,
            'The Hub changed upstream files that are not on its allow list. ' +
                'Prefer a new file under src/hub/; if the change is genuinely ' +
                'necessary, add it to ALLOWANCE with a reason.'
        ).toEqual([]);
    });

    it.skipIf(!baseRef)('keeps each upstream change small', () => {
        const changed = changedLinesByFile(baseRef);
        const oversized = [];
        for (const [path, allowed] of Object.entries(ALLOWANCE)) {
            const actual = changed.get(path) ?? 0;
            if (actual > allowed) {
                oversized.push(`${path}: ${actual} changed lines, allowed ${allowed}`);
            }
        }

        expect(
            oversized,
            'An upstream file grew past its allowance. If this was the ' +
                'formatter, revert it: `git checkout ' +
                `${baseRef}` +
                ' -- <file>` and re-apply only the semantic edit. Never run ' +
                'oxfmt on an upstream file.'
        ).toEqual([]);
    });

    it.skipIf(!baseRef)('keeps the total footprint reviewable', () => {
        const changed = changedLinesByFile(baseRef);
        const total = [...changed.entries()]
            .filter(([path]) => !isHubOwned(path))
            .reduce((sum, [, lines]) => sum + lines, 0);

        expect(total).toBeLessThanOrEqual(TOTAL_ALLOWANCE);
    });
});
