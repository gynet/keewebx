import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, expect } from '@playwright/test';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const work = await mkdtemp(join(tmpdir(), 'keewebx-theme-directory-'));
const build = join(work, 'app');
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
const requestLog = [];
let server;

try {
    // Exercise the tarball in clean author projects and stage reviewed outputs with a temporary operator key.
    execFileSync('bun', ['run', '--filter', '@keewebx/sdk', 'build'], { cwd: repo, stdio: 'inherit' });
    const { default: pack } = await import('../../modules/extension-sdk/examples/tide.mjs');
    const sdk = join(repo, 'modules/extension-sdk');
    const tsc = createRequire(join(sdk, 'package.json')).resolve('typescript/bin/tsc');
    const npmEnv = { ...process.env, npm_config_offline: 'true' };
    const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work],
        { cwd: sdk, env: npmEnv, encoding: 'utf8' }));
    const operator = join(work, 'operator');
    const packages = join(operator, 'packages');
    await mkdir(packages, { recursive: true });
    const node = (cli, cwd, ...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' }).trim();
    const review = (...args) => node(join(sdk, 'dist/cli.js'), operator, ...args);
    const createAuthor = async name => {
        const cwd = join(work, name);
        await mkdir(cwd);
        await writeFile(join(cwd, 'package.json'), JSON.stringify({ name, private: true }));
        execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(work, filename)], { cwd, env: npmEnv });
        await writeFile(join(cwd, 'type-check.mts'), [
            "import theme from './extension.mjs';",
            "import { themePair, type ThemePack } from '@keewebx/sdk';",
            'const pack: ThemePack = theme;',
            "export const contribution: 'theme.pair' = pack.contributes[0].kind;",
            '// @ts-expect-error A theme pair needs both palettes.',
            "themePair({ id: 'incomplete', name: 'Incomplete palette' });",
        ].join('\n') + '\n');
        return async theme => {
            const run = (...args) => node(join(cwd, 'node_modules/@keewebx/sdk/dist/cli.js'), cwd, ...args);
            await writeFile(join(cwd, 'extension.mjs'),
                "import { defineExtension } from '@keewebx/sdk';\nexport default defineExtension(" + JSON.stringify(theme) + ");\n");
            for (const [module, resolution] of [['NodeNext', 'NodeNext'], ['ESNext', 'Node']]) {
                node(tsc, cwd, '--noEmit', '--strict', '--allowJs', '--checkJs',
                    '--module', module, '--moduleResolution', resolution, '--target', 'ES2020', 'type-check.mts');
            }
            run('check');
            const file = join(cwd, run('pack'));
            const entry = JSON.parse(review('directory-entry', file, theme.author));
            await copyFile(file, join(packages, entry.sha256 + '.kwx.json'));
            return entry;
        };
    };
    const tide = await createAuthor('tide-author');
    const quartz = await createAuthor('quartz-author');
    const entry = await tide(pack);
    const revision = await tide({ ...pack, version: '1.1.0', name: 'Tide refreshed' });
    const second = await quartz({
        ...pack, id: 'quartz.stone', name: 'Quartz', author: 'Quartz Studio',
        contributes: pack.contributes.map(pair => ({
            ...pair, id: 'quartz', name: 'Quartz',
            dark: { ...pair.dark, accent: '#D3BAFF' },
            light: { ...pair.light, accent: '#654494' }
        }))
    });

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await writeFile(join(operator, 'temporary-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    const prepareCatalog = async (sequence, entries, withdrawn = []) => {
        const index = 'index-' + sequence + '.json';
        const catalog = 'catalog-' + sequence + '.json';
        const stage = 'stage-' + sequence;
        await writeFile(join(operator, index), JSON.stringify({
            schemaVersion: 1, sequence, publishedAt: Date.now() - 1000,
            expiresAt: Date.now() + 3_600_000, entries, withdrawn
        }));
        const keys = review('sign-directory', index, 'temporary-key.pem', catalog).split('=')[1];
        await writeFile(join(operator, 'trusted-keys.json'), keys);
        const stagedKeys = review('stage-directory', catalog, 'trusted-keys.json', 'packages', stage);
        return { directory: join(operator, stage), keys: stagedKeys };
    };
    const first = await prepareCatalog(2, [entry, second]);
    const rolledBack = await prepareCatalog(1, [entry, second]);
    const updated = await prepareCatalog(3, [revision, second]);
    const withdrawn = await prepareCatalog(4, [revision], [entry.sha256, revision.sha256]);
    execFileSync(join(repo, 'modules/ui/node_modules/.bin/webpack'), ['--mode', 'production', '--output-path', build], {
        cwd: join(repo, 'modules/ui'), stdio: 'inherit',
        env: { ...process.env, KEEWEBX_THEME_DIRECTORY_KEYS: first.keys, KEEWEBX_THEME_PACK_IMPORT: '1' }
    });
    let active = first.directory;
    let corrupt = false;
    server = createServer(async (request, response) => {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        const send = (status, body, type) => response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
        if (pathname.startsWith('/extensions/')) {
            requestLog.push({ pathname, credentials: !!request.headers.cookie || !!request.headers.authorization,
                referrer: !!request.headers.referer });
            const file = /^\/extensions\/(catalog\.json|packages\/[a-f0-9]{64}\.kwx\.json)$/.exec(pathname)?.[1];
            try {
                if (!file) throw new Error('Unknown theme file');
                const bytes = await readFile(join(active, file));
                if (corrupt && file.startsWith('packages/')) bytes[bytes.length - 1] = 0x20;
                send(200, bytes, 'application/json');
            } catch { send(404, '', 'text/plain'); }
            return;
        }
        const file = resolve(build, '.' + (pathname === '/app' ? '/next.html' : pathname));
        if (!file.startsWith(build + sep)) {
            send(404, '', 'text/plain');
            return;
        }
        try { send(200, await readFile(file), mime[extname(file)] ?? 'application/octet-stream'); }
        catch { send(404, '', 'text/plain'); }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = 'http://127.0.0.1:' + server.address().port;

    for (const [name, launcher] of Object.entries({ chromium, firefox })) {
        const browser = await launcher.launch();
        try {
            active = first.directory;
            corrupt = true;
            requestLog.length = 0;
            const context = await browser.newContext({ viewport: { width: name === 'firefox' ? 360 : 1280, height: 760 } });
            await context.addCookies([{ url: origin, name: 'test-only', value: 'cookie' }]);
            const page = await context.newPage();
            const externalRequests = [];
            await page.route(/^https?:\/\//, route => {
                if (new URL(route.request().url()).origin === origin) return route.continue();
                externalRequests.push(new URL(route.request().url()).origin);
                return route.abort();
            });
            const button = (name) => page.getByRole('button', { name, exact: true });
            const openExtensions = async () => {
                if (!await button('Extensions').isVisible()) await button('Browse vault').click();
                await button('Extensions').click();
            };
            await page.goto(origin + '/app');
            await page.locator('#open-demo').click();
            await expect(page.locator('.entry-row').first()).toBeVisible();
            await openExtensions();
            await button('Browse').click();
            expect(requestLog).toEqual([]);

            // A local pack with the same manifest ID has its own install identity.
            await page.getByLabel('Theme pack file', { exact: true }).setInputFiles({
                name: 'local.kwx.json', mimeType: 'application/json',
                buffer: Buffer.from(JSON.stringify({ ...pack, name: 'Tide local' }))
            });
            await button('Install theme').click();
            await expect(button('Apply theme')).toBeVisible();
            if (await button('Back to extensions').isVisible()) await button('Back to extensions').click();
            await button('Browse').click();
            await button('Browse community themes').click();
            const entryRow = page.getByRole('button', { name: /^Tide\s*Example Studio$/ });
            await expect(entryRow).toBeVisible();
            await entryRow.click();
            await expect(page.getByRole('alert')).toContainText('differs from the verified directory entry');
            corrupt = false;
            await entryRow.click();
            await expect(page.getByText('Verified directory', { exact: true })).toBeVisible();
            await button('Install and apply').click();
            await button('Back to extensions').click();
            await button('Browse').click();
            await button('Browse community themes').click();
            await page.getByRole('button', { name: /^Quartz\s*Quartz Studio$/ }).click();
            await button('Install theme').click();
            await button('Back to vault').click();
            await expect(page.locator('.community-workspace-theme')).toBeVisible();
            await context.setOffline(true);
            await openExtensions();
            const installed = page.getByRole('region', { name: 'Community themes', exact: true });
            await expect(installed.getByRole('button')).toHaveCount(3);
            await context.setOffline(false);
            await button('Browse').click();
            active = rolledBack.directory;
            await button('Browse community themes').click();
            await expect(page.getByRole('alert')).toContainText('A newer theme directory was already verified.');
            active = updated.directory;
            await button('Browse community themes').click();
            await page.getByRole('button', { name: /^Tide refreshed\s*Example Studio$/ }).click();
            await expect(button('Update and apply')).toBeVisible();
            await button('Update and apply').click();
            await expect(page.getByRole('heading', { name: 'Tide refreshed' })).toBeVisible();
            if (await button('Back to extensions').isVisible()) await button('Back to extensions').click();
            await button('Browse').click();
            active = withdrawn.directory;
            await button('Browse community themes').click();
            await expect(page.getByText('No matching community themes')).toBeVisible();
            await button('Installed').click();
            await expect(installed.getByText('Withdrawn', { exact: true })).toBeVisible();
            await button('Back to vault').click();
            await expect(page.locator('.community-workspace-theme')).toHaveCount(0);
            expect(requestLog.some(item => item.pathname === '/extensions/catalog.json')).toBe(true);
            expect(requestLog.every(item => !item.credentials && !item.referrer)).toBe(true);
            expect(externalRequests).toEqual([]);
            console.log('PASS staged catalog with two author projects, offline use, update, rollback and withdrawal in ' + name);
        } finally { await browser.close(); }
    }
} finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(work, { recursive: true, force: true });
}
