/**
 * [hub] Vitest config for the headless Hub.
 *
 * Deliberately separate from `vitest.config.js`: this one runs in the `node`
 * environment (not jsdom) with happy-dom installed by the setup file, so it
 * exercises the exact environment the Raspberry Pi Hub will run in. It also
 * applies the same module aliases the Hub's production bundle uses, so a
 * green run here means the alias set is complete.
 */

import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

const src = resolve(import.meta.dirname, 'src');
const shims = resolve(src, 'hub/shims');

/**
 * services/websocket.js calls debounce() at the top level since upstream
 * 17b53b26, and reaches it through the shared/utils index. Vitest's module
 * runner fills a module's exports as it runs, so when a test starts from a
 * store, the stores <-> shared/utils cycle gets to websocket.js while that
 * index has not yet re-exported common.js, and debounce is undefined. Real ESM
 * (the app, the Hub's Rollup bundle) hoists the function, so this is for the
 * tests only: websocket.js gets the two names it imports from their own files.
 */
const websocketUtils = {
    name: 'hub-websocket-utils',
    enforce: 'pre',
    resolveId(source, importer) {
        if (source === '../shared/utils' && importer?.replace(/\\/g, '/').endsWith('/src/services/websocket.js')) {
            return resolve(src, 'hub/shims/websocketUtils.js');
        }
        return null;
    }
};

export default defineConfig({
    plugins: [websocketUtils],
    define: {
        NIGHTLY: JSON.stringify(false),
        VERSION: JSON.stringify('hub-spike'),
        WINDOWS: JSON.stringify(false),
        LINUX: JSON.stringify(true),
        HUB: JSON.stringify(true)
    },
    test: {
        globals: true,
        environment: 'node',
        setupFiles: ['./src/hub/bootstrap/testSetup.js'],
        include: ['src/hub/**/*.{test,spec}.js'],
        testTimeout: 60000,
        hookTimeout: 60000
    },
    resolve: {
        alias: [
            { find: /^(?:\.\.\/)+plugins$/, replacement: resolve(shims, 'plugins.js') },
            { find: /^(?:\.\.\/)+plugins\/router$/, replacement: resolve(shims, 'router.js') },
            { find: /^(?:\.\.\/)+localization$/, replacement: resolve(shims, 'localization.js') },
            { find: 'worker-timers', replacement: resolve(shims, 'worker-timers.js') },
            {
                find: /^(?:\.\.\/)+workers\/activityWorkerRunner(?:\.js)?$/,
                replacement: resolve(shims, 'activityWorkerRunner.js')
            },
            { find: 'vue-sonner', replacement: resolve(shims, 'vue-sonner.js') },
            { find: 'noty', replacement: resolve(shims, 'noty.js') },
            { find: '@', replacement: src }
        ]
    }
});
