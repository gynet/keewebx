import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseThemePack } from '../../extension-contract/src/theme-pack';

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
        const text = await readFile(join(work, await run('pack')), 'utf8');
        const pack = parseThemePack(text, '0.4.16');
        expect(pack.id).toBe('example.test');
        expect(pack.contributes).toHaveLength(1);
    } finally {
        await rm(work, { recursive: true, force: true });
    }
});
