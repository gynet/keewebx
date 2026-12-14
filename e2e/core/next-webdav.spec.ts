import { accessGateway } from './access-gateway';
import { test as base, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import * as kdbxweb from '../../modules/db/lib';
import { argon2 } from '../../modules/db/test/test-support/argon2';

const FIXTURE = path.resolve(__dirname, '../../modules/db/resources/KDBX4.1.kdbx');
const PASSWORD = 'test';
const AUTHORIZATION = `Basic ${Buffer.from('alice:dav-password').toString('base64')}`;
const VAULT_PATH = '/vault.kdbx';
const SYNC_TIMEOUT = 45_000;

interface DavRequest {
    method: string;
    pathname: string;
    authorization?: string;
    origin?: string;
    requestedMethod?: string;
    requestedHeaders?: string;
    destination?: string;
    condition?: string;
    status: number;
}

interface DavFile {
    data: Buffer;
    modified: string;
    etag: string;
}

/** Real HTTP responses let the browser enforce CORS and expose response headers. */
async function startDav() {
    const requests: DavRequest[] = [];
    const files = new Map<string, DavFile>();
    let revision = Date.UTC(2026, 10, 12);
    let rejectWrites = false;
    let unreachable = false;
    let corsAllowed: boolean | string = true;
    let exposeEtag = true;
    let rejectConditionalMove = false;
    let ignoreNextMove = false;
    let redirectNextMove = false;
    let nextPutGate: Promise<void> | undefined;
    let releasePut: (() => void) | undefined;
    let nextMoveGate: Promise<void> | undefined;
    let releaseMove: (() => void) | undefined;
    const write = (pathname: string, data: Buffer) => {
        revision += 1000;
        files.set(pathname, { data: Buffer.from(data), modified: new Date(revision).toUTCString(), etag: '"' + revision + '"' });
    };
    write(VAULT_PATH, readFileSync(FIXTURE));

    const server = createServer(async (req, res) => {
        const pathname = decodeURIComponent(new URL(req.url!, 'http://localhost').pathname);
        const request: DavRequest = {
            method: req.method!, pathname,
            authorization: req.headers.authorization,
            origin: req.headers.origin,
            requestedMethod: req.headers['access-control-request-method'] as string | undefined,
            requestedHeaders: req.headers['access-control-request-headers'] as string | undefined,
            destination: req.headers.destination as string | undefined,
            condition: req.headers.if as string | undefined,
            status: 0
        };
        requests.push(request);
        if (unreachable) {
            req.socket.destroy();
            return;
        }
        if (corsAllowed) res.setHeader('Access-Control-Allow-Origin', corsAllowed === true ? req.headers.origin || '*' : corsAllowed);
        res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, GET, HEAD, PUT, MOVE, DELETE');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Cache-Control, Content-Type, Destination, Overwrite, If-Match, If-None-Match, If');
        res.setHeader('Access-Control-Expose-Headers', exposeEtag ? 'Last-Modified, ETag' : 'Last-Modified');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Cache-Control', 'no-store');
        const finish = (status: number, body?: Buffer) => {
            request.status = status;
            res.writeHead(status).end(body);
        };
        if (req.method === 'OPTIONS') {
            finish(204);
            return;
        }
        if (req.headers.authorization !== AUTHORIZATION) {
            res.setHeader('WWW-Authenticate', 'Basic realm="Test vault"');
            finish(401);
            return;
        }
        if (rejectWrites && (req.method === 'PUT' || req.method === 'MOVE')) {
            req.resume();
            finish(503);
            return;
        }
        if (req.method === 'PUT') {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const gate = nextPutGate;
            nextPutGate = undefined;
            if (gate) await gate;
            const target = files.get(pathname);
            if ((req.headers['if-none-match'] === '*' && target) ||
                (req.headers['if-match'] && req.headers['if-match'] !== target?.etag)) {
                finish(412);
                return;
            }
            write(pathname, Buffer.concat(chunks));
            res.setHeader('ETag', files.get(pathname)!.etag);
            finish(201);
            return;
        }
        const file = files.get(pathname);
        if (!file) {
            finish(404);
            return;
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Last-Modified', file.modified);
            res.setHeader('ETag', file.etag);
            finish(200, req.method === 'GET' ? file.data : undefined);
        } else if (req.method === 'MOVE') {
            const destination = request.destination && new URL(request.destination, 'http://localhost');
            if (!destination || !files.has(VAULT_PATH) || destination.pathname !== VAULT_PATH) {
                finish(400);
                return;
            }
            const gate = nextMoveGate;
            nextMoveGate = undefined;
            if (gate) await gate;
            const targetTag = files.get(VAULT_PATH)!.etag;
            const targetRef = destination.pathname + destination.search;
            const source = new URL(req.url!, 'http://localhost');
            const sourceRef = source.pathname + source.search;
            const expectedCondition = `<${targetRef}> ([${targetTag}]) <${sourceRef}> ([${file.etag}])`;
            if (rejectConditionalMove || request.condition !== expectedCondition || req.headers['if-match']) {
                finish(412);
                return;
            }
            if (redirectNextMove) {
                redirectNextMove = false;
                res.setHeader('Location', '/unexpected-copy.kdbx');
                finish(307);
                return;
            }
            if (ignoreNextMove) {
                ignoreNextMove = false;
                files.delete(pathname);
                finish(204);
                return;
            }
            write(destination.pathname, file.data);
            files.delete(pathname);
            finish(204);
        } else if (req.method === 'DELETE') {
            files.delete(pathname);
            finish(204);
        } else {
            finish(405);
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${VAULT_PATH}`,
        requests, files, write,
        remote: () => files.get(VAULT_PATH)!,
        rejectWrites: (reject: boolean) => { rejectWrites = reject; },
        setUnreachable: (value: boolean) => { unreachable = value; },
        allowCors: (value: boolean | string) => { corsAllowed = value; },
        hideEtag: () => { exposeEtag = false; },
        rejectConditionalMoves: () => { rejectConditionalMove = true; },
        acknowledgeWithoutMoving: () => { ignoreNextMove = true; },
        redirectNextCommit: () => { redirectNextMove = true; },
        holdNextMove: () => {
            nextMoveGate = new Promise<void>(resolve => { releaseMove = resolve; });
            return () => releaseMove?.();
        },
        holdNextPut: () => {
            nextPutGate = new Promise<void>((resolve) => { releasePut = resolve; });
            return () => releasePut?.();
        },
        async close() {
            releasePut?.();
            releaseMove?.();
            if (!server.listening) return;
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) => server.close((err) =>
                err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(err) : resolve()));
        }
    };
}

type Dav = Awaited<ReturnType<typeof startDav>>;
const test = base.extend<{ dav: Dav }>({
    dav: async ({}, use) => {
        const dav = await startDav();
        try { await use(dav); } finally { await dav.close(); }
    }
});

async function decrypt(data: Buffer): Promise<kdbxweb.Kdbx> {
    kdbxweb.CryptoEngine.setArgon2Impl(argon2);
    return kdbxweb.Kdbx.load(
        new Uint8Array(data).buffer as ArrayBuffer,
        new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(PASSWORD))
    );
}

const entries = (db: kdbxweb.Kdbx) => db.groups.flatMap((group) => [...group.allEntries()]);
const fieldText = (entry: kdbxweb.KdbxEntry, field: string) => {
    const value = entry.fields.get(field);
    return value instanceof kdbxweb.ProtectedValue ? value.getText() : value;
};
const row = (page: Page, title: string) => page.locator('.entry-row').filter({
    has: page.getByText(title, { exact: true })
});
const synced = (page: Page) => expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: SYNC_TIMEOUT });
const cached = (page: Page) => expect(page.locator('#sync-state')).toHaveText('Offline, saved on this device', { timeout: SYNC_TIMEOUT });

async function submitWebDavUnlock(page: Page, dav: Dav): Promise<void> {
    await page.goto(process.env.KW_LOCAL_HTML_ENTRY || '/next.html');
    await page.click('#open-webdav');
    await page.fill('#webdav-url', dav.url);
    await page.fill('#webdav-user', 'alice');
    await page.fill('#webdav-pass', 'dav-password');
    await page.click('#webdav-next');
    await page.fill('#password', PASSWORD);
    await page.click('#unlock');
}

async function connect(page: Page, dav: Dav): Promise<void> {
    await submitWebDavUnlock(page, dav);
    await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 30_000 });
}

test('blocked WebDAV preflight provides server guidance and a read-only retry', { tag: '@release-replay' }, async ({ page, dav }, info) => {
    test.skip(!!process.env.KW_LOCAL_HTML_ENTRY, 'A named web origin is required to copy CORS rules.');
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.addInitScript(() => {
        Object.defineProperty(navigator.clipboard, 'writeText', {
            value: async (text: string) => { document.documentElement.dataset.copiedConfig = text; }
        });
    });
    // A server that only allows another installation must never receive our Basic credentials.
    dav.allowCors('https://vault.example.test');
    await submitWebDavUnlock(page, dav);
    await expect(page.locator('#unlock-error')).toContainText('CORS settings');
    const origin = new URL(page.url()).origin;
    expect(dav.requests).toHaveLength(1);
    expect(dav.requests[0]).toMatchObject({ method: 'OPTIONS', status: 204, origin, requestedMethod: 'GET' });
    expect(dav.requests[0].authorization).toBeUndefined();
    const help = page.getByRole('button', { name: 'WebDAV connection help', exact: true });
    await help.click();
    const dialog = page.getByRole('dialog', { name: 'WebDAV connection help', exact: true });
    await expect(dialog.getByRole('heading')).toBeFocused();
    const copy = dialog.getByRole('button', { name: 'Copy configuration', exact: true });
    await expect(dialog.locator('pre')).toContainText('"/remote.php/dav/"');
    await expect(dialog.locator('pre')).toContainText('Access-Control-Allow-Origin "' + origin + '"');
    await dialog.screenshot({ path: info.outputPath('webdav-connection-help.png') });
    await copy.click();
    const copied = await page.locator('html').getAttribute('data-copied-config');
    expect(copied).toContain('Header always set Access-Control-Allow-Origin "' + origin + '"');
    expect(copied).toContain('ETag, Last-Modified');
    expect(copied).not.toContain('Access-Control-Allow-Credentials');
    expect(copied).not.toContain('dav-password');
    expect(copied).not.toContain(dav.url);
    await page.setViewportSize({ width: 320, height: 720 });
    const nextcloud = dialog.getByRole('tab', { name: 'Nextcloud', exact: true });
    await nextcloud.press('ArrowRight');
    await expect(dialog.getByRole('tab', { name: 'Apache', exact: true })).toHaveAttribute('aria-selected', 'true');
    await dialog.getByRole('tab', { name: 'Nginx', exact: true }).click();
    await expect(dialog.locator('pre')).toContainText('if ($request_method = OPTIONS)');
    await dialog.getByRole('tab', { name: 'Synology DSM', exact: true }).click();
    await expect(dialog.getByRole('tabpanel')).toContainText('5006');
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const retry = dialog.getByRole('button', { name: 'Test again', exact: true });
    dav.allowCors(false);
    await retry.click();
    await expect(dialog.getByRole('status')).toContainText('CORS settings');
    dav.allowCors(origin);
    await retry.click();
    await expect(dialog.getByRole('status')).toContainText('The WebDAV file is reachable.');
    expect(dav.requests.filter(request => request.method !== 'OPTIONS').map(request => request.method)).toEqual(['GET']);
    expect(dav.requests.find(request => request.method === 'GET')).toMatchObject({ origin, authorization: AUTHORIZATION });
    await expect(page.locator('.entry-row')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close connection help', exact: true }).click();
    await expect(help).toBeFocused();
    await page.click('#unlock');
    await expect(page.locator('.entry-row').first()).toBeVisible();
});

async function createEntry(page: Page, title: string, notes = ''): Promise<void> {
    await page.getByRole('button', { name: 'New entry', exact: true }).click();
    const form = page.locator('.entry-editor');
    await form.getByLabel('Title', { exact: true }).fill(title);
    await form.getByLabel('Username', { exact: true }).fill('remote-user');
    await form.getByLabel('Password', { exact: true }).fill('Remote protected password !42');
    await form.getByLabel('Website', { exact: true }).fill('https://example.com/saved');
    await form.getByLabel('Notes', { exact: true }).fill(notes);
    await form.getByLabel('Tags', { exact: true }).fill('remote, roundtrip');
    await form.getByRole('button', { name: 'Add field', exact: true }).click();
    await form.getByLabel('Field name', { exact: true }).fill('Recovery code');
    await form.getByLabel('Field value', { exact: true }).fill('Protected recovery value');
    await form.getByLabel('Protected', { exact: true }).check();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#entry-title')).toHaveText(title);
}

async function lockAndReload(page: Page): Promise<void> {
    await page.click('#lock');
    await expect(page.locator('.entry-row')).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('.vault-row[data-vault="vault"]')).toBeVisible();
    await page.reload();
    await page.locator('.vault-row[data-vault="vault"]').click();
}

async function reopen(page: Page): Promise<void> {
    await page.fill('#password', PASSWORD);
    await page.click('#unlock');
    await expect(page.locator('.entry-row').first()).toBeVisible({ timeout: 30_000 });
}

test.describe('New interface WebDAV persistence', () => {
    test.setTimeout(120_000);

    test('the destination condition preserves a remote update made during staged saving', async ({ page, dav }) => {
        await connect(page, dav);
        const remote = await decrypt(dav.remote().data);
        remote.createEntry(remote.getDefaultGroup()).fields.set('Title', 'Other device edit');
        const external = Buffer.from(await remote.save());
        const release = dav.holdNextMove();
        try {
            await createEntry(page, 'Local staged edit');
            await expect.poll(() => dav.requests.some(request => request.method === 'MOVE' && request.status === 0)).toBe(true);
            dav.write(VAULT_PATH, external);
        } finally { release(); }
        await expect.poll(() => dav.requests.some(request => request.method === 'MOVE' && request.status === 412)).toBe(true);
        await synced(page);
        const saved = await decrypt(dav.remote().data);
        expect(entries(saved).map(entry => entry.fields.get('Title'))).toEqual(expect.arrayContaining(['Other device edit', 'Local staged edit']));
        expect([...dav.files.keys()]).toEqual([VAULT_PATH]);
    });

    test('a server without exposed ETag retains the current encrypted browser copy', async ({ page, dav }) => {
        dav.hideEtag();
        await connect(page, dav);
        const original = dav.remote().data;
        await createEntry(page, 'Keep this edit in browser storage');
        await cached(page);
        await expect(page.getByRole('alert', { name: 'Could not sync with WebDAV' })).toContainText('Expose a strong ETag');
        expect(dav.requests.filter(request => ['PUT', 'MOVE'].includes(request.method))).toHaveLength(0);
        expect(dav.remote().data.equals(original)).toBe(true);
    });

    test('an unchanged destination rejected by conditional MOVE preserves the edit and the remote file', async ({ page, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        dav.rejectConditionalMoves();
        await createEntry(page, 'Keep the edit when the server rejects MOVE');
        const alert = page.getByRole('alert', { name: 'Could not sync with WebDAV' });
        await expect(alert).toContainText('Check support for conditional WebDAV moves');
        await expect(alert).toContainText('saved in this browser as an encrypted copy');
        expect(dav.requests.filter(request => request.method === 'MOVE').map(request => request.status)).toEqual([412]);
        expect(dav.requests.some(request => request.method === 'PUT' && request.pathname === VAULT_PATH)).toBe(false);
        expect(dav.remote().data.equals(original)).toBe(true);
        expect([...dav.files.keys()]).toEqual([VAULT_PATH]);
        await lockAndReload(page);
        await reopen(page);
        await expect(row(page, 'Keep the edit when the server rejects MOVE')).toBeVisible();
    });

    test('a successful status with different remote bytes keeps the edit pending', async ({ page, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        dav.acknowledgeWithoutMoving();
        await createEntry(page, 'Verify remote bytes');
        await cached(page);
        await expect(page.getByRole('alert', { name: 'Could not sync with WebDAV' })).toContainText('returned a different copy');
        expect(dav.remote().data.equals(original)).toBe(true);
    });

    test('a redirected write stays at the confirmed vault destination', async ({ page, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        dav.redirectNextCommit();
        await createEntry(page, 'Keep the edit at the approved destination');
        await cached(page);
        expect(dav.requests.some(request => request.method === 'MOVE' && request.status === 307)).toBe(true);
        expect(dav.requests.some(request => request.pathname === '/unexpected-copy.kdbx')).toBe(false);
        expect(dav.remote().data.equals(original)).toBe(true);
        expect([...dav.files.keys()]).toEqual([VAULT_PATH]);
    });

    test('saves an encrypted remote entry with authenticated CORS and reopens it without a local cache', async ({ page, browser, dav }) => {
        const original = dav.remote();
        const baseline = await decrypt(original.data);
        await connect(page, dav);
        const title = 'Saved remote account';
        const notes = '# Remote notes\n\n**Persisted source**\nsecond line';
        await createEntry(page, title, notes);
        await synced(page);

        const remote = dav.remote();
        expect(remote.data.equals(original.data)).toBe(false);
        expect(remote.modified).not.toBe(original.modified);
        const db = await decrypt(remote.data);
        expect([db.header.versionMajor, db.header.versionMinor]).toEqual([4, 1]);
        const saved = entries(db).find((entry) => fieldText(entry, 'Title') === title)!;
        expect(saved).toBeDefined();
        expect(fieldText(saved, 'UserName')).toBe('remote-user');
        expect(fieldText(saved, 'Password')).toBe('Remote protected password !42');
        expect(fieldText(saved, 'URL')).toBe('https://example.com/saved');
        expect(fieldText(saved, 'Notes')).toBe(notes);
        expect(saved.tags).toEqual(['remote', 'roundtrip']);
        expect(saved.fields.get('Password')).toBeInstanceOf(kdbxweb.ProtectedValue);
        expect(saved.fields.get('Recovery code')).toBeInstanceOf(kdbxweb.ProtectedValue);
        expect(fieldText(saved, 'Recovery code')).toBe('Protected recovery value');
        for (const entry of entries(baseline)) {
            expect(entries(db).some((candidate) => candidate.uuid.equals(entry.uuid))).toBe(true);
        }
        expect(remote.data.includes(Buffer.from('Remote protected password !42'))).toBe(false);
        expect(remote.data.includes(Buffer.from('Protected recovery value'))).toBe(false);

        const actual = dav.requests.filter((request) => request.method !== 'OPTIONS');
        expect(actual.every((request) => request.authorization === AUTHORIZATION)).toBe(true);
        const preflights = dav.requests.filter((request) => request.method === 'OPTIONS');
        expect(preflights.length).toBeGreaterThan(0);
        expect(preflights.some((request) => request.requestedHeaders?.includes('authorization'))).toBe(true);
        expect(preflights.every((request) => request.status === 204)).toBe(true);
        const put = actual.find((request) => request.method === 'PUT')!;
        const move = actual.find((request) => request.method === 'MOVE')!;
        expect(put.status).toBe(201);
        expect(put.pathname).not.toBe(VAULT_PATH);
        expect(move.pathname).toBe(put.pathname);
        expect(move.status).toBe(204);
        expect(new URL(move.destination!).pathname).toBe(VAULT_PATH);
        expect([...dav.files.keys()]).toEqual([VAULT_PATH]);

        // A new browser context must fetch the saved file, not a previous cache.
        const fresh = await browser.newContext({ baseURL: new URL(page.url()).origin });
        try {
            const secondPage = await fresh.newPage();
            const requestsBefore = dav.requests.length;
            await connect(secondPage, dav);
            await row(secondPage, title).click();
            await expect(secondPage.locator('[data-field="user"] .field__value')).toHaveText('remote-user');
            await expect(secondPage.locator('.entry-notes .markdown h1')).toHaveText('Remote notes');
            await expect(secondPage.locator('[data-field="password"] .field__value')).toHaveText(/•/);
            expect(dav.requests.slice(requestsBefore).some((request) => request.method === 'GET' && request.status === 200)).toBe(true);
        } finally { await fresh.close(); }
    });

    test('keeps offline edits through lock, reload and wrong-password retry, then uploads them on reconnect', async ({ page, context, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        await context.setOffline(true);
        await createEntry(page, 'Offline account', '# Offline notes\n\nSaved before locking');
        await cached(page);
        expect(dav.remote().data.equals(original)).toBe(true);
        // Keep the app origin reachable for reload while the DAV service is down.
        dav.setUnreachable(true);
        await page.click('#lock');
        await expect(page.locator('.entry-row')).toHaveCount(0, { timeout: 30_000 });
        await context.setOffline(false);
        await page.reload();
        await page.locator('.vault-row[data-vault="vault"]').click();
        await page.fill('#password', 'wrong-password');
        await page.click('#unlock');
        await expect(page.locator('#unlock-error')).toHaveText('Wrong password', { timeout: 30_000 });
        await expect(page.locator('.entry-row')).toHaveCount(0);
        await reopen(page);
        await row(page, 'Offline account').click();
        await expect(page.locator('.entry-notes .markdown h1')).toHaveText('Offline notes');
        await expect(page.locator('[data-field="user"] .field__value')).toHaveText('remote-user');
        await cached(page);
        expect(dav.remote().data.equals(original)).toBe(true);

        dav.setUnreachable(false);
        await context.setOffline(true);
        await context.setOffline(false);
        await synced(page);
        const saved = entries(await decrypt(dav.remote().data)).find((entry) => fieldText(entry, 'Title') === 'Offline account')!;
        expect(saved).toBeDefined();
        expect(fieldText(saved, 'Password')).toBe('Remote protected password !42');
        expect(fieldText(saved, 'Notes')).toBe('# Offline notes\n\nSaved before locking');
        await lockAndReload(page);
        await reopen(page);
        await expect(row(page, 'Offline account')).toBeVisible();
    });

    test('preserves the original remote file on HTTP write failure and retries the cached edit', async ({ page, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        dav.rejectWrites(true);
        await createEntry(page, 'Retried account');
        await expect.poll(() => dav.requests.some((request) => request.method === 'PUT' && request.status === 503), { timeout: SYNC_TIMEOUT }).toBe(true);
        await cached(page);
        expect(dav.remote().data.equals(original)).toBe(true);
        expect(dav.requests.some((request) => request.method === 'MOVE')).toBe(false);

        await lockAndReload(page);
        await reopen(page);
        await expect(row(page, 'Retried account')).toBeVisible();
        await cached(page);
        dav.rejectWrites(false);
        await synced(page);
        const saved = entries(await decrypt(dav.remote().data)).find((entry) => fieldText(entry, 'Title') === 'Retried account')!;
        expect(saved).toBeDefined();
        expect(fieldText(saved, 'Recovery code')).toBe('Protected recovery value');
        expect(dav.requests.some((request) => request.method === 'MOVE' && request.status === 204)).toBe(true);
    });

    test('merges an independently saved remote change without dropping the local edit', async ({ page, dav }) => {
        await connect(page, dav);
        const remote = await decrypt(dav.remote().data);
        const other = remote.createEntry(remote.getDefaultGroup());
        other.fields.set('Title', 'Account from another device');
        other.fields.set('UserName', 'other-device-user');
        other.fields.set('Password', kdbxweb.ProtectedValue.fromString('Other device password'));
        dav.write(VAULT_PATH, Buffer.from(await remote.save()));
        const requestsBefore = dav.requests.length;
        await createEntry(page, 'Account from this device');
        await synced(page);

        const db = await decrypt(dav.remote().data);
        const all = entries(db);
        expect(all.filter((entry) => fieldText(entry, 'Title') === 'Account from this device')).toHaveLength(1);
        const merged = all.filter((entry) => fieldText(entry, 'Title') === 'Account from another device');
        expect(merged).toHaveLength(1);
        expect(fieldText(merged[0], 'Password')).toBe('Other device password');
        expect(dav.requests.slice(requestsBefore).some((request) => request.method === 'GET' && request.status === 200)).toBe(true);
        await expect(row(page, 'Account from another device')).toBeVisible();
        await lockAndReload(page);
        await reopen(page);
        await expect(row(page, 'Account from another device')).toBeVisible();
        await expect(row(page, 'Account from this device')).toBeVisible();
    });

    test('saves a second change made while the first upload is still in flight', async ({ page, dav }) => {
        await connect(page, dav);
        const original = dav.remote().data;
        const release = dav.holdNextPut();
        try {
            await createEntry(page, 'First in-flight account');
            await expect.poll(() => dav.requests.some((request) => request.method === 'PUT'), { timeout: SYNC_TIMEOUT }).toBe(true);
            await expect(page.locator('#sync-state')).toHaveText('Saving…');
            await createEntry(page, 'Second in-flight account');
            expect(dav.remote().data.equals(original)).toBe(true);
        } finally { release(); }
        await synced(page);
        const db = await decrypt(dav.remote().data);
        const titles = entries(db).map((entry) => fieldText(entry, 'Title'));
        expect(titles.filter((title) => title === 'First in-flight account')).toHaveLength(1);
        expect(titles.filter((title) => title === 'Second in-flight account')).toHaveLength(1);
        expect(dav.requests.filter((request) => request.method === 'MOVE' && request.status === 204).length).toBeGreaterThanOrEqual(2);
        await lockAndReload(page);
        await reopen(page);
        await expect(row(page, 'First in-flight account')).toBeVisible();
        await expect(row(page, 'Second in-flight account')).toBeVisible();
    });
});


test('forgetting a remote vault removes only this browser record and preserves the server database', async ({ page, dav }) => {
    await connect(page, dav);
    await synced(page);
    await lockAndReload(page);
    const before = Buffer.from(dav.remote().data);
    const boundary = dav.requests.length;
    const remove = page.getByRole('button', { name: 'Remove vault.kdbx from this browser', exact: true });
    await page.locator('.vault-row-wrap').hover();
    page.once('dialog', async dialog => {
        expect(dialog.message()).toContain('remote database will not be deleted');
        await dialog.dismiss();
    });
    await remove.click();
    await expect(remove).toHaveCount(1);
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    await expect(page.locator('.vault-row[data-vault="vault"]')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.vault-row[data-vault="vault"]')).toHaveCount(0);
    expect(dav.remote().data.equals(before)).toBe(true);
    expect(dav.requests.slice(boundary).filter(request => ['DELETE','PUT','MOVE'].includes(request.method))).toEqual([]);
    // A fresh connection still opens the original remote file.
    await connect(page, dav);
    await expect(page.locator('.entry-row').first()).toBeVisible();
});


test('going offline during an upload releases the writer and retries encrypted data on reconnect', async ({ page, context, dav }) => {
    test.setTimeout(120_000);
    await connect(page, dav);
    const original = Buffer.from(dav.remote().data);
    const release = dav.holdNextPut();
    const title = 'Interrupted upload account';
    await createEntry(page, title);
    await expect.poll(() => dav.requests.some(request => request.method === 'PUT' && request.status === 0)).toBe(true);
    await expect(page.locator('#sync-state')).toHaveText('Saving…');
    await context.setOffline(true);
    await cached(page);
    expect(dav.remote().data.equals(original)).toBe(true);
    release();
    await expect.poll(() => dav.requests.some(request => request.method === 'PUT' && request.status === 201)).toBe(true);
    // A late response from the aborted temporary upload cannot publish the original path.
    expect(dav.remote().data.equals(original)).toBe(true);
    await context.setOffline(false);
    await synced(page);
    const saved = entries(await decrypt(dav.remote().data)).filter(entry => fieldText(entry, 'Title') === title);
    expect(saved).toHaveLength(1);
    expect(fieldText(saved[0], 'Password')).toBe('Remote protected password !42');
    await lockAndReload(page);
    await reopen(page);
    await expect(row(page, title)).toBeVisible();
});

test.describe('Protected WebDAV', () => {
    test.use({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    test.skip(!!process.env.KW_LOCAL_HTML_ENTRY, 'These tests use isolated HTTPS sites.');
    test.setTimeout(90_000);

    async function setup(page: Page, gateway: Awaited<ReturnType<typeof accessGateway>>) {
        await page.goto(gateway.appOrigin + '/next.html');
        await page.click('#open-webdav');
        await page.fill('#webdav-url', gateway.url);
        await page.fill('#webdav-user', 'alice');
        await page.fill('#webdav-pass', 'dav-password');
        const choice = page.getByRole('checkbox', { name: 'Also sign in through your browser' });
        await expect(choice).not.toBeChecked();
        await expect(choice).toHaveAccessibleDescription('Leave this off unless your server requires a separate sign-in page.');
        await expect(page.getByLabel('Sign-in URL')).toBeHidden();
        await choice.check();
        await expect(page.getByLabel('Sign-in URL')).toHaveValue(gateway.origin + '/');
        await page.getByLabel('Sign-in URL').fill(gateway.origin + '/sign-in');
    }

    async function signIn(page: Page, retry = false) {
        const popup = page.context().waitForEvent('page');
        await page.getByRole('link', { name: retry ? 'Sign in again' : 'Open sign-in page' }).click();
        const tab = await popup;
        await expect(tab.getByRole('heading')).toHaveText('Test session started');
        expect(await tab.evaluate(() => !window.opener && !document.cookie)).toBe(true);
        await tab.close();
        await page.bringToFront();
    }

    for (const site of ['same-site', 'same-origin'] as const) {
        test('browser session, expired sync and reauthentication on ' + site, {
            tag: site === 'same-site' ? '@release-replay' : []
        }, async ({ page, baseURL, dav }, info) => {
            const gate = await accessGateway(baseURL!, dav.url, site);
            try {
                await page.setViewportSize({ width: 1280, height: 1000 });
                await setup(page, gate);
                await page.locator('form.card').screenshot({ path: info.outputPath('webdav-access.png') });
                await page.click('#webdav-next');
                await expect(page.getByRole('alert')).toContainText('Access denied');
                expect(dav.requests).toHaveLength(0);
                await signIn(page);
                await page.click('#webdav-next');
                await expect(page.getByText(/WebDAV connection verified/)).toBeVisible();
                expect(dav.requests.map(r => r.method)).toEqual(['GET']);
                await reopen(page);
                await createEntry(page, 'Home server');
                await synced(page);
                const saved = dav.remote().data;
                expect(entries(await decrypt(saved)).some(e => e.fields.get('Title') === 'Home server')).toBe(true);
                await lockAndReload(page);
                await reopen(page);
                await expect(row(page, 'Home server')).toBeVisible();
                await expect.poll(() => gate.calls.at(-1)?.method).toBe('HEAD');
                await synced(page);
                gate.state.session = '';
                await createEntry(page, 'Offline edit');
                const alert = page.locator('.webdav-sync-alert');
                await expect(alert).toContainText('encrypted copy', { timeout: SYNC_TIMEOUT });
                await expect(alert).toContainText('Access denied');
                expect(dav.remote().data.equals(saved)).toBe(true);
                const conflict = await decrypt(saved);
                conflict.createEntry(conflict.getDefaultGroup()).fields.set('Title', 'Second device');
                dav.write(VAULT_PATH, Buffer.from(await conflict.save()));
                const before = dav.requests.length;
                await signIn(page, true);
                expect(dav.requests).toHaveLength(before);
                await page.getByRole('button', { name: 'Check and resume sync' }).click();
                await expect(alert).toBeHidden({ timeout: SYNC_TIMEOUT });
                await synced(page);
                expect(dav.requests.slice(before, before + 2).map(r => r.method)).toEqual(['GET', 'HEAD']);
                const merged = entries(await decrypt(dav.remote().data)).map(e => e.fields.get('Title'));
                expect(merged).toEqual(expect.arrayContaining(['Home server', 'Offline edit', 'Second device']));
                expect(gate.calls.filter(c => c.method === 'OPTIONS').every(c => !c.basic && !c.cookie)).toBe(true);
                expect(gate.calls.some(c => c.method === 'MOVE' && c.cookie && c.basic && c.status === 204)).toBe(true);
                expect(dav.requests.every(r => r.authorization === AUTHORIZATION)).toBe(true);
                await expect(row(page, 'Second device')).toBeVisible();
            } finally { gate.close(); }
        });
    }

    test('browser sign-in still requires DAV credentials and changing servers clears them', async ({ page, dav, baseURL }) => {
        const gate = await accessGateway(baseURL!, dav.url, 'same-site');
        try {
            await setup(page, gate);
            await signIn(page);
            await page.fill('#webdav-pass', 'wrong-test-password');
            await page.click('#webdav-next');
            await expect(page.getByRole('alert')).toContainText('WebDAV sign-in failed');
            expect(dav.requests.map(r => r.method)).toEqual(['GET']);
            await page.fill('#webdav-url', 'https://other.example.com/db.kdbx');
            await expect(page.locator('#webdav-user')).toHaveValue('');
            await expect(page.locator('#webdav-pass')).toHaveValue('');
            await expect(page.getByLabel('Sign-in URL')).toHaveValue('https://other.example.com/');
            await expect(page.getByRole('link', { name: 'Open sign-in page' })).toHaveAttribute('href', 'https://other.example.com/');
            const choice = page.getByRole('checkbox', { name: 'Also sign in through your browser' });
            await page.getByLabel('Sign-in URL').fill('https://other.example.com/login');
            await choice.uncheck();
            await page.fill('#webdav-url', gate.url);
            await choice.check();
            await expect(page.getByLabel('Sign-in URL')).toHaveValue(gate.origin + '/');
        } finally { gate.close(); }
    });

    test('a Basic-only WebDAV server works after explicitly turning off browser sign-in', async ({ page, dav, baseURL }) => {
        const gate = await accessGateway(baseURL!, dav.url, 'same-site');
        try {
            gate.state.requireSession = false;
            gate.state.allowCredentials = false;
            await setup(page, gate);
            await page.click('#webdav-next');
            await expect(page.getByRole('alert')).toContainText('turn off “Also sign in through your browser”');
            expect(gate.calls.map(call => call.method)).toEqual(['OPTIONS']);
            await page.getByRole('checkbox', { name: 'Also sign in through your browser' }).uncheck();
            await expect(page.getByRole('alert')).toHaveCount(0);
            await page.click('#webdav-next');
            await reopen(page);
            expect(gate.calls.filter(call => call.method === 'GET')).toEqual([
                expect.objectContaining({ origin: gate.appOrigin, basic: true, cookie: false, status: 200 })
            ]);
            expect(dav.requests[0].authorization).toBe(AUTHORIZATION);
        } finally { gate.close(); }
    });

    test('Basic credentials cannot replace a required session, even when the vault opens from cache', async ({ page, dav, baseURL }) => {
        const gate = await accessGateway(baseURL!, dav.url, 'same-site');
        try {
            await setup(page, gate);
            await page.getByRole('checkbox', { name: 'Also sign in through your browser' }).uncheck();
            await page.click('#webdav-next');
            await page.fill('#password', PASSWORD);
            await page.click('#unlock');
            await expect(page.locator('#unlock-error')).toContainText('denied access');
            await expect(page.locator('.entry-row')).toHaveCount(0);
            expect(gate.calls.at(-1)).toMatchObject({ method: 'GET', basic: true, cookie: false, status: 403 });
            expect(dav.requests).toHaveLength(0);

            // Cache a copy while the fixture permits Basic, then require a session on the same file.
            gate.state.requireSession = false;
            await reopen(page);
            await lockAndReload(page);
            expect(dav.requests.some(request => request.method === 'GET' && request.status === 200)).toBe(true);
            const before = dav.requests.length;
            gate.state.requireSession = true;
            gate.calls.length = 0;
            await reopen(page);
            await expect.poll(() => gate.calls.some(call => call.method === 'HEAD' && call.status === 403)).toBe(true);
            expect(dav.requests).toHaveLength(before);
            await expect(page.locator('.webdav-sync-alert')).toContainText('encrypted copy');
            await expect(page.locator('.webdav-sync-alert')).toContainText('denied access');
            await expect(page.locator('#sync-state')).toHaveText('Sync failed');
            // A successful remote revision check can confirm the local copy again.
            gate.state.requireSession = false;
            await lockAndReload(page);
            gate.calls.length = 0;
            await reopen(page);
            await expect.poll(() => gate.calls.some(call => call.method === 'HEAD' && call.status === 200)).toBe(true);
            await expect(page.locator('.webdav-sync-alert')).toHaveCount(0);
            await synced(page);
        } finally { gate.close(); }
    });

    test('browser sign-in help retries the credentialed GET after fixing CORS', async ({ page, dav, baseURL }, info) => {
        const gate = await accessGateway(baseURL!, dav.url, 'same-site');
        try {
            await setup(page, gate);
            await signIn(page);
            gate.state.allowOrigin = 'https://vault.example.test';
            await page.click('#webdav-next');
            await expect(page.getByRole('alert')).toContainText('CORS');
            expect(gate.calls.map(call => [call.method, call.origin])).toEqual([['OPTIONS', gate.appOrigin]]);
            const help = page.getByRole('button', { name: 'WebDAV connection help' });
            await help.click();
            const dialog = page.getByRole('dialog', { name: 'WebDAV connection help' });
            await expect(dialog.locator('pre')).toContainText('Access-Control-Allow-Origin "' + gate.appOrigin + '"');
            await expect(dialog.locator('pre')).toContainText('Header always set Access-Control-Allow-Credentials "true"');
            await dialog.getByRole('tab', { name: 'Synology DSM' }).click();
            await expect(dialog.locator('pre')).toContainText('add_header Access-Control-Allow-Credentials "true" always;');
            await expect(dialog.locator('pre')).not.toContainText('dav-password');
            await page.setViewportSize({ width: 375, height: 790 });
            expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
            await dialog.screenshot({ path: info.outputPath('browser-sign-in-help.png') });
            const retry = dialog.getByRole('button', { name: 'Test again' });
            gate.state.allowOrigin = gate.appOrigin;
            gate.state.allowCredentials = false;
            await retry.click();
            await expect(dialog.getByRole('status')).toContainText('CORS');
            expect(dav.requests).toHaveLength(0);
            expect(gate.calls.some(c => c.method === 'OPTIONS' && !c.cookie && !c.basic)).toBe(true);
            gate.state.allowCredentials = true;
            await retry.click();
            await expect(dialog.getByRole('status')).toContainText('Sign-in verified');
            expect(gate.calls.at(-1)).toMatchObject({ method: 'GET', origin: gate.appOrigin, cookie: true, basic: true });
            expect(gate.calls.every(c => c.origin === gate.appOrigin)).toBe(true);
            expect(dav.requests.map(r => r.method)).toEqual(['GET']);
            await dialog.getByRole('button', { name: 'Close connection help' }).click();
            await expect(help).toBeFocused();
            await page.click('#webdav-next');
            await expect(page.getByText(/WebDAV connection verified/)).toBeVisible();
        } finally { gate.close(); }
    });

    test('a blocked cross-site cookie, HTML, redirects and missing credentials permission fail closed', async ({ page, dav, baseURL }) => {
        const gate = await accessGateway(baseURL!, dav.url, 'cross-site');
        try {
            gate.state.strict = true;
            await page.setViewportSize({ width: 375, height: 790 });
            await setup(page, gate);
            expect(await page.locator('form.card').evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
            const address = page.getByLabel('Sign-in URL');
            await address.fill(gate.appOrigin + '/sign-in');
            await expect(page.locator('#webdav-next')).toBeDisabled();
            await address.fill(gate.origin + '/sign-in');
            await signIn(page);
            for (const [status, message] of [[403, 'cross-site cookies'], [200, 'sign-in page'], [404, 'not found'], [302, 'CORS']] as const) {
                gate.state.challenge = status;
                await page.click('#webdav-next');
                await expect(page.getByRole('alert')).toContainText(message);
            }
            gate.state.allowCredentials = false;
            await page.click('#webdav-next');
            await expect(page.getByRole('alert')).toContainText('CORS');
            expect(gate.calls.some(c => c.method === 'GET' && !c.cookie && c.basic)).toBe(true);
            expect(gate.calls.every(c => c.origin === gate.appOrigin)).toBe(true);
            expect(gate.calls.some(c => c.method === 'OPTIONS' && !c.cookie && !c.basic)).toBe(true);
            expect(dav.requests).toHaveLength(0);
            await page.getByRole('checkbox', { name: 'Also sign in through your browser' }).uncheck();
            await expect(address).toBeHidden();
            await page.click('#webdav-next');
            await expect(page.locator('#password')).toBeVisible();
        } finally { gate.close(); }
    });

    test('a previous browser sign-in profile reopens with the same protected URL', async ({ page, dav, baseURL }) => {
        const gate = await accessGateway(baseURL!, dav.url, 'same-site');
        try {
            await setup(page, gate);
            await signIn(page);
            await page.click('#webdav-next');
            await reopen(page);
            await page.click('#lock');
            const recent = page.locator('.vault-row[data-vault="vault"]');
            await expect(recent).toBeVisible();
            // Simulate a connection persisted by the previous beta.
            await page.evaluate(url => {
                const files = JSON.parse(localStorage.getItem('fileInfo') || '[]');
                const file = files.find((item: { path: string }) => item.path === url);
                file.opts.auth.type = 'cloudflare-access';
                localStorage.setItem('fileInfo', JSON.stringify(files));
            }, gate.url);
            await page.reload();
            await recent.click();
            await reopen(page);
            await synced(page);
            await expect.poll(() => page.evaluate(url => {
                const files = JSON.parse(localStorage.getItem('fileInfo') || '[]');
                return files.find((item: { path: string }) => item.path === url)?.opts.auth;
            }, gate.url)).toEqual({ type: 'browser-session', version: 1, loginUrl: gate.origin + '/sign-in' });
            expect(gate.calls.some(c => c.method === 'HEAD' && c.cookie && c.basic)).toBe(true);
        } finally { gate.close(); }
    });
});
