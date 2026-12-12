import { execFileSync } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, expect } from '@playwright/test';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const build = await mkdtemp(join(tmpdir(), 'keewebx-theme-directory-'));
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
const requestLog = [];
let server;

try {
    // Build the author fixture and app from the same checkout with an ephemeral test root.
    execFileSync('bun', ['run', '--filter', '@keewebx/sdk', 'build'], { cwd: repo, stdio: 'inherit' });
    const { default: pack } = await import('../../modules/extension-sdk/examples/tide.mjs');
    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const spki = Buffer.from(await webcrypto.subtle.exportKey('spki', keys.publicKey)).toString('base64url');
    const packages = new Map();
    const packageEntry = (pack) => {
        const bytes = Buffer.from(JSON.stringify(pack));
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        packages.set(sha256, bytes);
        return { id: pack.id, version: pack.version, name: pack.name, author: pack.author,
            publisher: 'Sample Studio', bytes: bytes.byteLength, sha256 };
    };
    const entry = packageEntry(pack);
    const revision = packageEntry({ ...pack, version: '1.1.0', name: 'Tide refreshed' });
    const signedCatalog = async (sequence, entries = [entry], withdrawn = []) => {
        const payload = Buffer.from(JSON.stringify({
            schemaVersion: 1, sequence, publishedAt: Date.now() - 1000,
            expiresAt: Date.now() + 3_600_000, entries, withdrawn
        }));
        const signed = Buffer.concat([Buffer.from('KeeWebX theme directory v1\n'), payload]);
        const signature = Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signed));
        return JSON.stringify({ keyId: 'test-root', payload: payload.toString('base64url'), signature: signature.toString('base64url') });
    };
    execFileSync(join(repo, 'modules/ui/node_modules/.bin/webpack'), ['--mode', 'production', '--output-path', build], {
        cwd: join(repo, 'modules/ui'), stdio: 'inherit',
        env: { ...process.env, KEEWEBX_THEME_DIRECTORY_KEYS: JSON.stringify({ 'test-root': spki }) }
    });
    let catalog = await signedCatalog(2);
    let corrupt = false;
    server = createServer(async (request, response) => {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        const send = (status, body, type) => response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
        if (pathname.startsWith('/extensions/')) {
            requestLog.push({ pathname, credentials: !!request.headers.cookie || !!request.headers.authorization,
                referrer: !!request.headers.referer });
            if (pathname === '/extensions/catalog.json') {
                send(200, catalog, 'application/json');
                return;
            }
            const hash = /^\/extensions\/packages\/([a-f0-9]{64})\.kwx\.json$/.exec(pathname)?.[1];
            if (packages.has(hash)) {
                const bytes = Buffer.from(packages.get(hash));
                if (corrupt) bytes[bytes.length - 1] = 0x20;
                send(200, bytes, 'application/json');
                return;
            }
            send(404, '', 'text/plain');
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
            catalog = await signedCatalog(2);
            corrupt = true;
            requestLog.length = 0;
            const context = await browser.newContext({ viewport: { width: name === 'firefox' ? 360 : 1280, height: 760 } });
            await context.addCookies([{ url: origin, name: 'test-only', value: 'cookie' }]);
            const page = await context.newPage();
            const externalRequests = [];
            await page.route('**/*', route => {
                if (new URL(route.request().url()).origin === origin) return route.continue();
                externalRequests.push(new URL(route.request().url()).origin);
                return route.abort();
            });
            const button = (name) => page.getByRole('button', { name, exact: true });
            const browse = async () => {
                await page.getByRole('tab', { name: 'Extensions', exact: true }).click();
                await button('Browse').click();
            };
            await page.goto(origin + '/app');
            await page.locator('#open-demo').click();
            await expect(page.locator('.entry-row').first()).toBeVisible();
            await button('Settings').click();
            await browse();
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
            await button('Back to vault').click();
            await expect(page.locator('.community-workspace-theme')).toBeVisible();
            await context.setOffline(true);
            await button('Settings').click();
            await page.getByRole('tab', { name: 'Extensions', exact: true }).click();
            const installed = page.getByRole('region', { name: 'Community themes', exact: true });
            await expect(installed.getByRole('button')).toHaveCount(2);
            await context.setOffline(false);
            await button('Browse').click();
            catalog = await signedCatalog(1);
            await button('Browse community themes').click();
            await expect(page.getByRole('alert')).toContainText('A newer theme directory was already verified.');
            catalog = await signedCatalog(3, [revision]);
            await button('Browse community themes').click();
            await page.getByRole('button', { name: /^Tide refreshed\s*Example Studio$/ }).click();
            await expect(button('Update and apply')).toBeVisible();
            await button('Update and apply').click();
            await expect(page.getByRole('heading', { name: 'Tide refreshed' })).toBeVisible();
            if (await button('Back to extensions').isVisible()) await button('Back to extensions').click();
            await button('Browse').click();
            catalog = await signedCatalog(4, [revision], [entry.sha256, revision.sha256]);
            await button('Browse community themes').click();
            await expect(page.getByText('No matching community themes')).toBeVisible();
            await button('Installed').click();
            await expect(installed.getByText('Withdrawn', { exact: true })).toBeVisible();
            await button('Back to vault').click();
            await expect(page.locator('.community-workspace-theme')).toHaveCount(0);
            expect(requestLog.some(item => item.pathname === '/extensions/catalog.json')).toBe(true);
            expect(requestLog.every(item => !item.credentials && !item.referrer)).toBe(true);
            expect(externalRequests).toEqual([]);
            console.log('PASS signed theme install, offline use, update, rollback and withdrawal in ' + name);
        } finally { await browser.close(); }
    }
} finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(build, { recursive: true, force: true });
}
