import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseThemePack } from '../../extension-contract/src/theme-pack';
import { verifyThemeDirectory } from '../../extension-contract/src/theme-directory';
import { fixturePack } from '../../extension-contract/tests/fixture';
import manifest from '../package.json';

test('a Node author can package a theme offline and an operator can stage a signed directory', async () => {
    const work = await mkdtemp(join(tmpdir(), 'keewebx-sdk-test-'));
    try {
        const scope = join(work, 'node_modules', '@keewebx');
        await mkdir(scope, { recursive: true });
        await symlink(resolve(import.meta.dir, '..'), join(scope, 'sdk'), 'junction');
        const cli = (...args: string[]) => Bun.spawnSync(['node', resolve(import.meta.dir, '../dist/cli.js'), ...args], { cwd: work });
        function run(...args: string[]) {
            const result = cli(...args);
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            return result.stdout.toString().trim();
        }
        run('init', 'example.test');
        expect(run('--version')).toBe(manifest.version);
        expect(await readFile(join(work, 'extension.mjs'), 'utf8')).toStartWith('// @ts-check\n');
        expect(run('check')).toContain('example.test 1.0.0');
        const preview = await readFile(join(work, run('preview')), 'utf8');
        expect(preview).toContain("default-src 'none'");
        expect(preview).toContain('Example vault');
        const filename = run('pack');
        expect(run('pack', '--host-version', '0.4.16')).toBe(filename);
        const text = await readFile(join(work, filename), 'utf8');
        const pack = parseThemePack(text, '0.4.16');
        expect(pack.id).toBe('example.test');
        expect(pack.contributes).toHaveLength(1);
        const entry = JSON.parse(run('directory-entry', filename, 'Sample publisher'));
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const now = Date.now();
        await writeFile(join(work, 'key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }));
        await writeFile(join(work, 'index.json'), JSON.stringify({
            schemaVersion: 1, sequence: 1, publishedAt: now, expiresAt: now + 60_000, entries: [entry], withdrawn: []
        }));
        const buildSetting = run('sign-directory', 'index.json', 'key.pem', 'catalog.json');
        const publicKeys = buildSetting.slice('KEEWEBX_THEME_DIRECTORY_KEYS='.length);
        const roots = new Map<string, string>(Object.entries(JSON.parse(publicKeys)));
        const verified = await verifyThemeDirectory(await readFile(join(work, 'catalog.json'), 'utf8'), roots);
        expect(verified.entries[0].publisher).toBe('Sample publisher');

        await writeFile(join(work, 'trusted-keys.json'), publicKeys);
        const packages = join(work, 'packages');
        const packageName = entry.sha256 + '.kwx.json';
        const reviewed = join(packages, packageName);
        const stage = (output: string, ...inputs: [string, string, string]) => cli('stage-directory', ...inputs, output);
        const inputs = ['catalog.json', 'trusted-keys.json', 'packages'] as const;
        await mkdir(packages);
        const missing = stage('missing', ...inputs);
        expect(missing.exitCode).not.toBe(0);
        await expect(access(join(work, 'missing'))).rejects.toThrow();

        await writeFile(reviewed, text.replace('My theme', 'My Theme'));
        const changed = stage('changed', ...inputs);
        expect(changed.exitCode).not.toBe(0);
        expect(changed.stderr.toString()).toContain('The theme bytes do not match');
        await expect(access(join(work, 'changed'))).rejects.toThrow();

        await writeFile(reviewed, text);
        await writeFile(join(packages, 'extra.kwx.json'), text);
        expect(run('stage-directory', ...inputs, 'extensions')).toBe(publicKeys);
        expect(await readFile(join(work, 'extensions/catalog.json'), 'utf8'))
            .toBe(await readFile(join(work, 'catalog.json'), 'utf8'));
        expect(await readdir(join(work, 'extensions/packages'))).toEqual([packageName]);
        expect(await readFile(join(work, 'extensions/packages', packageName), 'utf8')).toBe(text);
        expect(stage('extensions', ...inputs).exitCode).not.toBe(0);

        await writeFile(join(work, 'untrusted.json'), JSON.stringify({ unrelated: [...roots.values()][0] }));
        const untrusted = stage('untrusted', 'catalog.json', 'untrusted.json', 'packages');
        expect(untrusted.exitCode).not.toBe(0);
        expect(untrusted.stderr.toString()).toContain('not trusted');
        await expect(access(join(work, 'untrusted'))).rejects.toThrow();

        await writeFile(join(work, 'withdrawn-index.json'), JSON.stringify({
            schemaVersion: 1, sequence: 2, publishedAt: now, expiresAt: now + 60_000, entries: [entry], withdrawn: [entry.sha256]
        }));
        run('sign-directory', 'withdrawn-index.json', 'key.pem', 'withdrawn.json');
        await rm(reviewed);
        run('stage-directory', 'withdrawn.json', 'trusted-keys.json', 'packages', 'withdrawn');
        expect(await readdir(join(work, 'withdrawn/packages'))).toEqual([]);
    } finally {
        await rm(work, { recursive: true, force: true });
    }
});

test('the CLI checks host compatibility and keeps versioned packs immutable', async () => {
    const work = await mkdtemp(join(tmpdir(), 'keewebx-sdk-version-test-'));
    try {
        const pack = fixturePack({ id: 'versioning.test', minHostVersion: '0.5.0' });
        const command = (...args: string[]) => ['node', resolve(import.meta.dir, '../dist/cli.js'), ...args];
        const finish = (...args: string[]) => Bun.spawnSync(command(...args), { cwd: work });
        const source = (value: typeof pack) => writeFile(join(work, 'custom.mjs'), 'export default ' + JSON.stringify(value) + ';\n');
        await source(pack);
        const unsupported = finish('pack', 'custom.mjs', '--host-version', '0.5.0-beta.1');
        expect(unsupported.exitCode).not.toBe(0);
        expect(unsupported.stderr.toString()).toContain('newer app version');
        const path = join(work, 'versioning.test-1.0.0.kwx.json');
        await expect(access(path)).rejects.toThrow();
        const supported = finish('pack', '--host-version', '0.5.0', 'custom.mjs');
        expect(supported.exitCode, supported.stderr.toString()).toBe(0);
        expect(finish('check', 'custom.mjs', '--host-version', 'bad').exitCode).not.toBe(0);
        const original = await readFile(path, 'utf8');
        await source({ ...pack, name: 'Changed version trial' });
        const collision = finish('pack', 'custom.mjs');
        expect(collision.exitCode).not.toBe(0);
        expect(collision.stderr.toString()).toContain('Bump the pack version');
        expect(await readFile(path, 'utf8')).toBe(original);
        await source({ ...pack, name: 'Changed version trial', version: '1.0.1' });
        const writers = [1, 2].map(() => Bun.spawn(command('pack', 'custom.mjs'), { cwd: work, stdout: 'ignore' }));
        expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0]);
        expect(parseThemePack(await readFile(join(work, 'versioning.test-1.0.1.kwx.json'), 'utf8')).version).toBe('1.0.1');
    } finally {
        await rm(work, { recursive: true, force: true });
    }
});
