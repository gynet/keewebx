import { resolve } from 'node:path';
import { runTestFile } from './test-isolated';

const root = resolve(import.meta.dir, '..');
const mesh = 'extensions/keewebx-mesh';
const sync = 'shared/sync';

function suites(workspace: string, ...names: string[]) {
    return names.map(name => ({ workspace, file: `tests/${name}.test.ts` }));
}

const modules = new Map([
    ['pairing', [
        ...suites(mesh, 'catalog-invitation', 'mesh-invitation'),
        ...suites('shared/p2p', 'pairing', 'device-names')
    ]],
    ['members', [
        ...suites(mesh, 'member-state', 'device-name', 'device-store', 'mesh-enrollment', 'mesh-removals', 'mesh-selection'),
        ...suites('shared/mesh', 'catalog-index', 'membership', 'network-catalog')
    ]],
    ['versions', [
        ...suites(mesh, 'publication-plan', 'revision-resume'),
        ...suites(sync, 'revision', 'revision-codec', 'revision-fetch', 'revision-history',
            'revision-queue', 'revision-transfer')
    ]],
    ['conflicts', [
        ...suites('core/vault', 'merge-notes', 'note-replay', 'vault-merge', 'vault-merge-fields'),
        ...suites(mesh, 'mesh-host')
    ]],
    ['sync', [
        ...suites(mesh, 'mesh-runtime', 'mesh-progress', 'mesh-services'),
        ...suites(sync, 'catalog', 'live-catalog', 'heartbeat', 'compatibility', 'exchange', 'replication')
    ]],
    ['headless', [
        ...suites(mesh, 'headless-sync'),
        ...suites('companions/headless', 'inbox-client', 'inbox-cli', 'inbox-kdbx', 'follow', 'receiver', 'receiver-link',
            'history', 'concurrent-writers', 'recovery', 'diagnostics', 'node-command', 'relay', 'serve')
    ]]
]);

const usage = `Usage: bun run test:mesh [${[...modules.keys()].join(' ')}]`;

export function selectModules(names: string[]) {
    return [...new Set(names.length ? names : modules.keys())].map(name => {
        const files = modules.get(name);
        if (!files) throw new Error(`Unknown Mesh test module: ${name}\n${usage}`);
        return { name, files };
    });
}

async function main(args: string[]) {
    if (args.length === 1 && args[0] === '--help') {
        console.log(usage);
        return;
    }
    for (const { name, files } of selectModules(args)) {
        const start = performance.now();
        let passed = 0;
        for (const { workspace, file } of files) {
            if (await runTestFile(resolve(root, workspace), file, true)) passed++;
        }
        const elapsed = Math.round(performance.now() - start);
        console.log(`${name}: ${passed}/${files.length} test files passed (${elapsed} ms)`);
        if (passed !== files.length) process.exitCode = 1;
    }
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
