import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AddressInfo } from 'net';
import * as kdbx from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';
import { activateVaultUtility } from './vault-utilities';

const DIST = path.resolve(process.env.KEEWEBX_OFFLINE_DIST || path.join(__dirname, '../../dist'));
const CLASSIC_DIST = process.env.KEEWEBX_CLASSIC_UPGRADE_DIST;
let classicBuild = false;
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.xml': 'application/xml'
};
const password = 'offline vault password';
const title = 'Offline encrypted entry';
let server: http.Server;
let origin = '';
let workerRevision = 0;
let blocked = false;
let failUpdate = false;
let vault: Buffer;

// The server publishes a new worker/cache identity and marked HTML together.
// Blocking the origin also denies service-worker fetches, which browser-level
// offline emulation alone does not consistently block across engines.
test.describe.configure({ mode: 'default' });
test.beforeAll(async () => {
    expect(fs.existsSync(path.join(DIST, 'service-worker.js'))).toBe(true);
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Offline');
    const entry = db.createEntry(db.groups[0]);
    entry.fields.set('Title', title);
    entry.fields.set('Password', kdbx.ProtectedValue.fromString('offline entry secret'));
    vault = Buffer.from(await db.save());
    server = http.createServer((req, res) => {
        if (blocked) { req.socket.destroy(); return; }
        const pathname = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
        const relative = pathname.replace(/^\/nested\//, '/');
        const prefix = pathname.startsWith('/nested/') ? '/nested' : '';
        if (relative === '/demo') {
            res.writeHead(302, { location: prefix + '/app?demo=1' }).end(); return;
        }
        if (relative === '/landing') {
            res.writeHead(200, { 'content-type': 'text/html' }).end(`<a href="${prefix}/app">Open app</a> <a href="${prefix}/demo">Try demo</a>`); return;
        }
        if (failUpdate && relative === '/js/next.js') { res.writeHead(503).end(); return; }
        const target = relative === '/app' || relative === '/' || classicBuild && relative === '/old-app.html'
            ? '/index.html' : relative;
        const directory = classicBuild && CLASSIC_DIST ? path.resolve(CLASSIC_DIST) : DIST;
        const file = path.resolve(directory, '.' + target);
        if (!file.startsWith(directory + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            res.writeHead(404).end(); return;
        }
        let body: Buffer | string = fs.readFileSync(file);
        if (relative === '/service-worker.js' && !classicBuild) {
            const source = body.toString();
            const stamp = source.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/)?.[0];
            if (!stamp) { res.writeHead(500).end('Worker build identity missing'); return; }
            body = source.replaceAll(stamp, `2030-01-01T00:00:${String(workerRevision).padStart(2, '0')}.000Z`);
        } else if (file.endsWith('.html')) {
            body = body.toString().replace('</head>', `<meta name="offline-test-revision" content="${workerRevision}"></head>`);
        }
        res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(body);
    });
    await new Promise<void>(resolve => server.listen(Number(process.env.KEEWEBX_OFFLINE_PORT || 0), '127.0.0.1', resolve));
    origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.beforeEach(() => { classicBuild = false; blocked = false; failUpdate = false; workerRevision = 0; });
test.afterEach(() => { blocked = false; failUpdate = false; });
test.afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

async function shell(page: Page, pathname = '/next.html') {
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await expect.poll(() => page.evaluate(async () => {
        const names = (await caches.keys()).filter(name => name.startsWith('keewebx-shell-'));
        return (await Promise.all(names.map(async name => (await (await caches.open(name)).keys()).map(r => new URL(r.url).pathname)))).flat();
    }), { timeout: 15000 }).toContain(pathname);
}

async function unlock(page: Page, classic = false) {
    await page.locator(classic ? '.open__pass-input' : '#password').fill(password);
    await page.locator(classic ? '.open__pass-enter-btn' : '#unlock').click();
    await expect(page.locator(classic ? '.list__item' : '.entry-row').filter({ hasText: title })).toBeVisible({ timeout: 20000 });
}

async function openFile(page: Page, classic = false, buffer = vault) {
    const file = { name: 'offline.kdbx', mimeType: 'application/octet-stream', buffer };
    if (classic) {
        // Intercept before opening the native picker, including in headless Firefox.
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#open__icon-open').click();
        await (await chooser).setFiles(file);
    } else {
        await page.locator('#open-file-input').setInputFiles(file);
    }
    if (classic) await page.locator('.modal button[data-result=ok]').click();
    await unlock(page, classic);
}

async function encryptedRecords(page: Page) {
    return page.evaluate(() => new Promise<string[]>((resolve, reject) => {
        const opening = indexedDB.open('FilesCache');
        opening.onerror = () => reject(opening.error);
        opening.onupgradeneeded = () => {
            opening.transaction?.abort();
            reject(new Error('Encrypted records require an existing FilesCache database'));
        };
        opening.onsuccess = () => {
            const db = opening.result;
            let read: ReturnType<IDBObjectStore['getAll']>;
            try {
                read = db.transaction('files', 'readonly').objectStore('files').getAll();
            } catch (error) {
                db.close(); reject(error); return;
            }
            read.onerror = () => { db.close(); reject(read.error); };
            read.onsuccess = async () => {
                try {
                    const hashes = await Promise.all(read.result.map(async value => {
                        const bytes = new Uint8Array(value);
                        if (bytes.length < 100 || new DataView(bytes.buffer).getUint32(0, true) !== 0x9aa2d903) {
                            throw new Error('Expected encrypted KDBX cache bytes');
                        }
                        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), v => v.toString(16).padStart(2, '0')).join('');
                    }));
                    resolve(hashes.sort());
                } catch (error) { reject(error); }
                finally { db.close(); }
            };
        };
    }));
}

async function denyOrigin() {
    blocked = true;
    await expect(fetch(origin + '/next.html')).rejects.toThrow();
}

for (const prefix of ['', '/nested']) test(`redirected demo cache survives repeated homepage navigation at ${prefix || '/'}`, async ({ page }) => {
    await page.goto(origin + prefix + '/next.html');
    await shell(page, prefix + '/next.html');
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.evaluate(async prefix => {
        const response = await fetch(prefix + '/demo');
        if (!response.redirected) throw new Error('The regression requires a real followed HTTP redirect');
        const names = (await caches.keys()).filter(name => name.startsWith('keewebx-shell-'));
        const cache = await caches.open(names[0]);
        await cache.put(location.origin + prefix + '/demo', response);
    }, prefix);
    for (let visit = 0; visit < 3; visit++) {
        await page.goto(origin + prefix + '/landing');
        await page.getByRole('link', { name: 'Try demo', exact: true }).click();
        await expect(page.locator('.entry-row').first()).toBeVisible();
        expect(new URL(page.url()).pathname).toBe(prefix + '/app');
    }
    await denyOrigin();
    await page.goto(origin + prefix + '/demo');
    await expect(page.locator('.entry-row').first()).toBeVisible();
});

for (const prefix of ['', '/nested']) {
    test(`New-only first visit cold boots and unlocks cached KDBX offline at ${prefix || '/'}`, async ({ browser }, testInfo) => {
        const profile = testInfo.outputPath('profile');
        const options = { ...testInfo.project.use.launchOptions, headless: true };
        let context = await browser.browserType().launchPersistentContext(profile, options);
        try {
            const page = await context.newPage();
            await page.goto(origin + prefix + '/next.html');
            await openFile(page);
            await shell(page, prefix + '/next.html');
            expect(await page.evaluate(() => navigator.serviceWorker.ready.then(r => r.scope))).toBe(origin + prefix + '/');
            const manifest = await page.locator('link[rel=manifest]').getAttribute('href');
            expect(manifest).toBe('manifest-new.json');
            const manifestData = await (await page.request.get(origin + prefix + '/' + manifest)).json();
            expect(manifestData.start_url).toBe('./next.html');
            await page.getByRole('button', { name: 'Lock', exact: true }).click();
            await expect(page.locator('#password')).toBeVisible();
            const encrypted = await encryptedRecords(page);
            expect(encrypted).toHaveLength(1);
            // Close every tab and the browser process, retaining only its profile.
            await context.close();
            await denyOrigin();
            context = await browser.browserType().launchPersistentContext(profile, { ...options, offline: true });
            const cold = await context.newPage();
            const response = await cold.goto(origin + prefix + '/next.html');
            expect(response?.fromServiceWorker()).toBe(true);
            await expect(cold.locator('.vault-row--on')).toHaveAttribute('data-vault', 'offline');
            expect(await encryptedRecords(cold)).toEqual(encrypted);
            await unlock(cold);
            await cold.locator('.entry-row').filter({ hasText: title }).click();
            await cold.locator('[data-field="password"]').getByRole('button', { name: 'Show password', exact: true }).click();
            await expect(cold.locator('[data-field="password"]')).toContainText('offline entry secret');
        } finally { await context.close(); blocked = false; }
    });
}

test('a Classic release upgrades in place and reopens its encrypted browser copy offline', async ({ page, context }) => {
    test.skip(!CLASSIC_DIST, 'Set KEEWEBX_CLASSIC_UPGRADE_DIST to the extracted Classic release archive.');
    classicBuild = true;
    await page.addInitScript(() => {
        if (location.protocol !== 'http:') return;
        const settings = JSON.parse(localStorage.getItem('appSettings') || '{}');
        localStorage.setItem('appSettings', JSON.stringify({ ...settings, ui: 'classic', theme: 'sd', autoSwitchTheme: true }));
    });
    await page.goto(origin + '/classic.html');
    await shell(page, '/classic.html');
    await page.reload();
    await openFile(page, true);
    await expect.poll(() => encryptedRecords(page)).toHaveLength(1);
    const encrypted = await encryptedRecords(page);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('appSettings') || '{}').theme)).toBe('sd');

    classicBuild = false;
    workerRevision++;
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then(registration => registration!.update()));
    await expect.poll(() => page.evaluate(async () => (await caches.keys())
        .some(name => name.startsWith('keewebx-shell-classic-')))).toBe(false);
    await page.close();
    const upgraded = await context.newPage();
    await upgraded.emulateMedia({ colorScheme: 'dark' });
    await upgraded.goto(origin + '/classic.html');
    await expect(upgraded.locator('#password')).toBeVisible();
    await expect(upgraded.locator('html')).toHaveAttribute('data-kx-palette', 'sd');
    await upgraded.emulateMedia({ colorScheme: 'light' });
    await expect(upgraded.locator('html')).toHaveAttribute('data-kx-palette', 'sl');
    expect(await encryptedRecords(upgraded)).toEqual(encrypted);
    const cacheNames = await upgraded.evaluate(() => caches.keys());
    expect(cacheNames.filter(name => name.startsWith('keewebx-shell-'))).toHaveLength(1);
    await denyOrigin();
    await context.setOffline(true);
    await upgraded.reload();
    await unlock(upgraded);
});

test('the archived Classic release opens a KDBX exported by the current app', async ({ page, browser }) => {
    test.skip(!CLASSIC_DIST, 'Set KEEWEBX_CLASSIC_UPGRADE_DIST to the extracted Classic release archive.');
    const exportedUsername = 'portable-export-user';
    await page.goto(origin + '/next.html');
    await openFile(page);
    await page.locator('.entry-row').filter({ hasText: title }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Username', { exact: true }).fill(exportedUsername);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await activateVaultUtility(page, 'Settings');
    await page.getByRole('tab', { name: 'Database', exact: true }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download KDBX', exact: true }).click();
    const download = await pending;
    const bytes = await fs.promises.readFile(await download.path());
    await page.close();

    classicBuild = true;
    const fresh = await browser.newContext();
    try {
        const archived = await fresh.newPage();
        await archived.goto(origin + '/classic.html');
        await openFile(archived, true, bytes);
        await archived.locator('.list__item').filter({ hasText: title }).click();
        const username = archived.locator('.details__field-value').and(archived.getByText(exportedUsername, { exact: true }));
        await expect(username).toBeVisible();
    } finally { await fresh.close(); }
});

test('the default app and demo recover while a Classic vault is still open', async ({ page, context }) => {
    test.skip(!CLASSIC_DIST, 'Set KEEWEBX_CLASSIC_UPGRADE_DIST to the extracted Classic release archive.');
    classicBuild = true;
    await page.goto(origin + '/old-app.html');
    await shell(page, '/old-app.html');
    await page.goto(origin + '/app');
    await shell(page, '/app');
    await openFile(page, true);
    await expect.poll(() => encryptedRecords(page)).toHaveLength(1);
    const encrypted = await encryptedRecords(page);

    classicBuild = false;
    workerRevision++;
    const update = page.evaluate(async () => {
        const registration = (await navigator.serviceWorker.getRegistration())!;
        const changed = new Promise<boolean>(resolve => registration.addEventListener('updatefound', () => {
            const worker = registration.installing!;
            worker.addEventListener('statechange', () => {
                if (worker.state === 'activated' || worker.state === 'redundant') resolve(worker.state === 'activated');
            });
        }, { once: true }));
        await registration.update();
        return changed;
    });
    expect(await update).toBe(true);
    await expect(page.locator('.list__item').filter({ hasText: title })).toBeVisible();
    expect(await encryptedRecords(page)).toEqual(encrypted);

    for (const [link, selector] of [['Open app', '#password'], ['Try demo', '.entry-row']] as const) {
        const visitor = await context.newPage();
        await visitor.goto(origin + '/landing');
        await visitor.getByRole('link', { name: link }).click();
        await expect(visitor.locator(selector).first()).toBeVisible();
        await expect(visitor.locator('meta[name=offline-test-revision]')).toHaveAttribute('content', '1');
        await expect(visitor.locator('script[src$="js/app.js"]')).toHaveCount(0);
        await visitor.close();
    }
});

test('an app update retains encrypted data and unlocks offline', async ({ page, context }) => {
    const entryPoint = '/next.html';
    await page.goto(origin + entryPoint);
    await shell(page, entryPoint);
    await page.reload();
    await openFile(page);
    await expect.poll(() => encryptedRecords(page)).toHaveLength(1);
    let before = await encryptedRecords(page);
    expect(before).toHaveLength(1);
    await page.evaluate(() => { (window as unknown as { beforeUpdate: boolean }).beforeUpdate = true; });
    await page.locator('.entry-row').filter({ hasText: title }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('.entry-editor').getByLabel('Notes', { exact: true }).fill('Unsaved update draft');
    workerRevision++;
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r!.update()));
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r?.waiting?.state))).toBe('installed');
    expect(await page.evaluate(() => (window as unknown as { beforeUpdate?: boolean }).beforeUpdate)).toBe(true);
    await expect(page.locator('#apply-app-update')).toHaveCount(0);
    await expect(page.getByRole('complementary', { name: 'App update', exact: true })).toHaveCount(0);
    await expect(page.locator('.entry-editor').getByLabel('Notes', { exact: true })).toHaveValue('Unsaved update draft');
    await page.locator('.entry-editor').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await expect(page.locator('#apply-app-update')).toBeEnabled();
    await unlock(page);
    await expect(page.getByRole('complementary', { name: 'App update', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { beforeUpdate?: boolean }).beforeUpdate)).toBe(true);
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await expect(page.locator('#apply-app-update')).toBeEnabled();
    const saved = await encryptedRecords(page);
    expect(saved).not.toEqual(before);
    before = saved;
    await page.click('#apply-app-update');
    await expect(page.locator('meta[name=offline-test-revision]')).toHaveAttribute('content', '1');
    expect(await page.evaluate(() => (window as unknown as { beforeUpdate?: boolean }).beforeUpdate)).toBeUndefined();
    expect(await encryptedRecords(page)).toEqual(before);
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => !!r!.waiting))).toBe(false);
    const names = await page.evaluate(() => caches.keys());
    expect(names.filter(name => name.startsWith('keewebx-shell-'))).toHaveLength(1);
    await denyOrigin();
    await context.setOffline(true);
    await page.reload();
    await unlock(page);
    await page.locator('.entry-row').filter({ hasText: title }).click();
    await expect(page.locator('.entry-notes')).toContainText('Unsaved update draft');
});

test('a failed New asset update keeps the old offline shell and encrypted vault', async ({ page, context }) => {
    await page.goto(origin + '/next.html');
    await shell(page);
    await openFile(page);
    await expect(page.locator('#sync-state')).toHaveText('Up to date');
    const before = await encryptedRecords(page);
    expect(before).toHaveLength(1);
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    await page.reload();
    expect(await encryptedRecords(page)).toEqual(before);
    const names = await page.evaluate(() => caches.keys());
    failUpdate = true;
    workerRevision++;
    const state = await page.evaluate(() => new Promise<string>(async resolve => {
        const registration = (await navigator.serviceWorker.getRegistration())!;
        registration.addEventListener('updatefound', () => {
            const worker = registration.installing!;
            worker.addEventListener('statechange', () => {
                if (worker.state === 'redundant') resolve(worker.state);
            });
        }, { once: true });
        await registration.update();
    }));
    expect(state).toBe('redundant');
    expect(await page.evaluate(() => caches.keys())).toEqual(names);
    expect(await encryptedRecords(page)).toEqual(before);
    await denyOrigin();
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('meta[name=offline-test-revision]')).toHaveAttribute('content', '0');
    await unlock(page);
});
