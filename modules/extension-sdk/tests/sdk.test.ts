import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseThemePack } from '../../extension-contract/src/theme-pack';
import { verifyThemeDirectory } from '../../extension-contract/src/theme-directory';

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
        expect(await readFile(join(work, 'extension.mjs'), 'utf8')).toStartWith('// @ts-check\n');
        expect(run('check')).toContain('example.test 1.0.0');
        const preview = await readFile(join(work, run('preview')), 'utf8');
        expect(preview).toContain("default-src 'none'");
        expect(preview).toContain('Example vault');
        const filename = run('pack');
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
