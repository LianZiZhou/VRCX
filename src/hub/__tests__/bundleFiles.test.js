/**
 * [hub] Every entry the Hub bundle builds reaches every place that ships it.
 *
 * The bundle's files are listed by hand in more than one place: the build
 * checks them, the release package requires them, and CI uploads them as the
 * `vrcx-hub` artifact. A new entry added to one list and not another builds
 * fine and boots fine, then fails the first time the Hub needs it (a missing
 * `snapshot-child.js` turns every backup into "Cannot find module").
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../../..');

function read(rel) {
    return readFileSync(resolve(repoRoot, rel), 'utf8');
}

/**
 * The output names of the bundle's entries, read from the `input` map of
 * `src/vite.hub.config.js` (`entryFileNames` is `[name].js`).
 *
 * @returns {string[]}
 */
function bundleEntries() {
    const block = /input:\s*\{([\s\S]*?)\}/.exec(read('src/vite.hub.config.js'))[1];
    return [...block.matchAll(/^\s*'?([\w-]+)'?\s*:\s*resolve\(/gm)].map((m) => `${m[1]}.js`);
}

describe('Hub bundle files', () => {
    const entries = bundleEntries();

    it('reads the entries from the build config', () => {
        expect(entries).toEqual(expect.arrayContaining(['main.js', 'migrate.js', 'snapshot-child.js']));
    });

    it('checks every entry after building', () => {
        const build = read('build-scripts/build-hub.js');
        for (const entry of entries) expect(build).toContain(`'${entry}'`);
    });

    it('requires every entry in the release package', () => {
        const pkg = read('build-scripts/package-hub.js');
        const required = /const required = \[([\s\S]*?)\]/.exec(pkg)[1];
        for (const entry of entries) expect(required).toContain(`'${entry}'`);
    });

    it('uploads every entry in the CI artifact', () => {
        const workflow = read('.github/workflows/hub.yml');
        const upload = /name: vrcx-hub\s+path: \|([\s\S]*?)retention-days/.exec(workflow)[1];
        for (const entry of entries) expect(upload).toContain(`build/hub/${entry}`);
    });
});
