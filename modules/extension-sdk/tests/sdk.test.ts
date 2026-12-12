import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseThemePack } from '../../extension-contract/src/theme-pack';
import { verifyThemeDirectory } from '../../extension-contract/src/theme-directory';

test('a Node author can initialize, check, preview and package a theme offline', async () => {
    const work = await mkdtemp(join(tmpdir(), 'keewebx-sdk-test-'));
    try {
        const scope = join(work, 'node_modules', '@keewebx');
        await mkdir(scope, { recursive: true });
        await symlink(resolve(import.meta.dir, '..'), join(scope, 'sdk'), 'junction');
        async function run(...args: string[]) {
            const result = Bun.spawnSync(['node', resolve(import.meta.dir, '../dist/cli.js'), ...args], { cwd: work });
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            return result.stdout.toString().trim();
        }
        await run('init', 'example.test');
        expect(await run('check')).toContain('example.test 1.0.0');
        const preview = await readFile(join(work, await run('preview')), 'utf8');
        expect(preview).toContain("default-src 'none'");
        expect(preview).toContain('Example vault');
        const filename = await run('pack');
        const text = await readFile(join(work, filename), 'utf8');
        const pack = parseThemePack(text, '0.4.16');
        expect(pack.id).toBe('example.test');
        expect(pack.contributes).toHaveLength(1);
        const entry = JSON.parse(await run('directory-entry', filename, 'Sample publisher'));
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const now = Date.now();
        await writeFile(join(work, 'key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }));
        await writeFile(join(work, 'index.json'), JSON.stringify({
            schemaVersion: 1, sequence: 1, publishedAt: now, expiresAt: now + 60_000, entries: [entry], withdrawn: []
        }));
        const buildSetting = await run('sign-directory', 'index.json', 'key.pem', 'catalog.json');
        const roots = new Map<string, string>(Object.entries(JSON.parse(buildSetting.slice('KEEWEBX_THEME_DIRECTORY_KEYS='.length))));
        const verified = await verifyThemeDirectory(await readFile(join(work, 'catalog.json'), 'utf8'), roots);
        expect(verified.entries[0].publisher).toBe('Sample publisher');
    } finally {
        await rm(work, { recursive: true, force: true });
    }
});
