import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import { openStore } from '../src';

test('the standalone CLI uses shared revision logic without the app, KDBX engine or browser storage', async () => {
    const root = resolve(import.meta.dir, '../../..');
    const build = await Bun.build({
        entrypoints: [join(import.meta.dir, '../src/cli.ts')], target: 'bun', metafile: true
    });
    expect(build.success).toBe(true);
    expect(build.outputs).toHaveLength(1);
    if (!build.metafile) throw Error('missing CLI build inputs');
    const inputs = Object.keys(build.metafile.inputs).map(path => relative(root, resolve(path)));
    expect(inputs).toContain('shared/sync/src/revision.ts');
    for (const input of inputs) {
        if (input === 'companions/headless/package.json') continue; // Bundled CLI version.
        expect(input).toMatch(/^(companions\/headless|shared\/[^/]+)\/src\//);
        expect(input).not.toContain('/browser/');
    }

    const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'standalone-cli-'));
    try {
        const bundle = join(cwd, 'cli.js');
        await Bun.write(bundle, build.outputs[0]);
        function run(...args: string[]) {
            const child = Bun.spawnSync([process.execPath, '--no-install', bundle, ...args], {
                cwd, timeout: 5000
            });
            expect(child.stderr.toString()).toBe('');
            expect(child.exitCode).toBe(0);
            return child.stdout.toString();
        }

        const manifest = await Bun.file(join(import.meta.dir, '../package.json')).json();
        expect(run('--version')).toBe(`keewebx-headless ${manifest.version}\n`);
        const help = run('--help');
        expect(run('-h')).toBe(help);
        expect(help).toContain('Usage: keewebx-headless');
        expect(help).toContain('keewebx-headless complete');
        expect(help).toContain('--apply --watch');
        for (const flag of ['--help', '-h', '--version']) {
            const child = Bun.spawnSync([process.execPath, '--no-install', bundle, 'init', 'store', flag], {
                cwd, timeout: 5000
            });
            expect(child.exitCode).toBe(2);
            expect(child.stdout.toString()).toBe('');
            expect(child.stderr.toString()).toContain('Usage:');
        }

        run('init', 'store');
        const vaultId = nonce();
        const store = openStore(join(cwd, 'store'));
        try {
            const author = await identity(await generateIdentity());
            const bytes = Uint8Array.of(7, 0, 9).buffer;
            const revision = await signRevision(author, { vaultId, timestamp: 1, parents: [] }, bytes);
            await store.putIfAbsent({ revision, bytes }, () => {});
        } finally { store.close(); }
        expect(run('history', 'store')).toContain('Complete heads: 1.');
        expect(JSON.parse(run('list', 'store'))).toEqual({ vaults: [vaultId] });
        const index = JSON.parse(run('list', 'store', '--vault', vaultId));
        expect(index.heads).toHaveLength(1);
        expect(index.revisions).toEqual([{ revisionId: index.heads[0], parents: [], timestamp: 1 }]);
        expect(run('check', 'store')).toContain('3 ciphertext bytes');
        run('init', 'copy');
        // Repair cannot introduce a new branch into an empty vault.
        expect(run('repair', 'copy', 'store', '--vault', vaultId)).toContain('Required revisions: 0.');
        expect(run('repair', 'copy', 'store', '--vault', vaultId, '--apply')).toContain('Copied revisions: 0.');
        expect(run('complete', 'copy', 'store', '--vault', vaultId)).toContain('Required revisions: 1.');
        expect(run('check', 'copy')).toContain('0 ciphertext bytes');
        expect(run('complete', 'copy', 'store', '--vault', vaultId, '--apply')).toContain('Copied revisions: 1.');
        expect(run('check', 'copy')).toContain('3 ciphertext bytes');
        expect(run('export', 'copy', 'result.kdbx', '--vault', vaultId, '--revision', index.heads[0]))
            .toBe('Exported 3 bytes.\n');
        expect(readFileSync(join(cwd, 'result.kdbx'))).toEqual(Buffer.from([7, 0, 9]));
    } finally { rmSync(cwd, { recursive: true }); }
});
