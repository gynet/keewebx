import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { activateVaultUtility } from './vault-utilities';
import { startLoopbackTurn, observeTestPaths, expectTestPath } from './loopback-turn';
import { relay } from './loopback-relay';
import { startLoopbackStun } from './loopback-stun';
import { mockLinkPicker } from './local-file-picker';

declare global {
    interface Window { syncIceCounts: number[] }
}

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).filter({ visible: true });
const row = (p: Page, title: string) => p.locator('.entry-row').filter({ hasText: title });
const checkbox = (p: Page, vault: string) => p.getByRole('checkbox', { name: new RegExp('Sync ' + vault + ' with') });
const password = 'test-only';
async function vault(name: string) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), name);
    for (const title of ['Maps', 'Transit']) {
        db.createEntry(db.getDefaultGroup()).fields.set('Title', name + ' ' + title);
    }
    return { name: name + '.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save()) };
}
async function visitApp(page: Page) {
    if (!test.info().project.metadata.localHtml) {
        await page.goto('/next.html');
        return;
    }
    await page.goto(pathToFileURL(resolve(__dirname, '../../dist/next.html')).href);
    expect(new URL(page.url()).protocol).toBe('file:');
    await expect(page.locator('html')).toHaveAttribute('data-local-html', 'true');
}
async function open(page: Page, file: Awaited<ReturnType<typeof vault>>) {
    await page.locator('#open-file-input').setInputFiles(file);
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(row(page, file.name.split('.')[0] + ' Maps')).toBeVisible();
}
async function settings(p: Page) {
    await activateVaultUtility(p, 'Extensions');
    await button(p, 'Mesh').click();
    await expect(p.locator('.device-sync')).toBeVisible();
}
async function edit(p: Page, before: string, after: string, mobile = false, passwordEdit?: string) {
    await row(p, before).click();
    await button(p, 'Edit').click();
    const editor = p.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill(after);
    if (passwordEdit) await editor.getByLabel('Password', { exact: true }).fill(passwordEdit);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    if (mobile) await button(p, 'Back').click();
    await expect(row(p, after)).toBeVisible();
    await expect(p.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);
}

async function renameSelf(page: Page, name: string) {
    const self = page.locator('.device-sync__self');
    await button(page, 'Rename this device').click();
    await expect(self.getByText('Paired devices can see this name.')).toBeVisible();
    await self.getByLabel('This device name', { exact: true }).fill(name);
    await self.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(self.locator('strong')).toBeVisible();
}

const vaultPanel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
async function openVaultSection(page: Page, vault: string, section: 'sharing' | 'links') {
    const panel = vaultPanel(page, vault).locator('details.vault-' + section);
    const summary = panel.locator(':scope > summary');
    await expect(summary).toContainText(section === 'sharing' ? 'Manage sharing' : 'Link existing copies');
    if (!await panel.evaluate((el: HTMLDetailsElement) => el.open)) await summary.click();
    await expect(panel).toHaveJSProperty('open', true);
    return panel;
}

const manageSharing = (page: Page, vault = 'Travel') => openVaultSection(page, vault, 'sharing');
const linkCopies = (page: Page, vault = 'Travel') => openVaultSection(page, vault, 'links');

async function configure(p: Page, name: string, fresh = false, stun = '') {
    if (fresh) await button(p, 'Pair a device').click();
    else await settings(p);
    await p.getByText('Advanced settings', { exact: true }).click();
    const inputs = p.locator('.device-sync textarea');
    await inputs.first().fill('wss://relay.example.test');
    await inputs.last().fill(stun);
    await button(p, 'Save connection settings').click();
    await p.getByLabel('Enable device sync').check();
    if (!name) {
        await p.getByText('Advanced settings', { exact: true }).click();
        return;
    }
    await renameSelf(p, name);
    await expect(p.locator('.device-sync__self strong')).toHaveText(name);
}
async function pair(a: Page, b: Page, beforeConfirm?: () => Promise<void>, viaFile = false) {
    await button(a, 'Invite device Show QR code').click();
    const picker = b.locator('.device-sync input[type=file]').last();
    if (viaFile) {
        const download = a.waitForEvent('download');
        await button(a, 'Download invitation').click();
        await picker.setInputFiles(await (await download).path());
    } else {
        const image = await a.locator('.device-sync img').screenshot();
        await picker.setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: image });
    }
    await Promise.all([a, b].map(p => expect(p.locator('.device-sync__code')).toBeVisible({ timeout: 20000 })));
    expect(await a.locator('.device-sync__code').textContent()).toEqual(await b.locator('.device-sync__code').textContent());
    await expect(button(b, 'Codes match. Pair devices')).toHaveCount(0);
    await expect(b.getByText('If the codes match, confirm on the other device.')).toBeVisible();
    await expect(button(b, 'Remove device')).toHaveCount(0);
    await beforeConfirm?.();
    await button(a, 'Codes match. Pair devices').click();
    await expect(button(b, 'Remove device')).toBeVisible();
}

test('this device keeps its name across reload and can reset it on a narrow screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await visitApp(page);
    await button(page, 'Pair a device').click();
    await page.getByLabel('Enable device sync').check();
    const self = page.locator('.device-sync__self');
    const name = self.locator('strong');
    await expect(name).toHaveText('Desktop browser');
    const label = 'Workstation'.repeat(4);
    await renameSelf(page, '  ' + label + '  ');
    await expect(name).toHaveText(label);
    await page.reload();
    await button(page, 'Pair a device').click();
    await expect(name).toHaveText(label);
    expect(await self.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await renameSelf(page, '   ');
    await expect(name).toHaveText('Desktop browser');
});

test('a paired device updates its name live while a local alias takes priority', async ({ browser, baseURL }) => {
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [laptop, phone] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, await vault('Travel'));
            await configure(page, i ? 'Phone' : 'Laptop');
            return page;
        }));
        await pair(laptop, phone);
        const peer = laptop.locator('.device-sync__member-name strong');
        await expect(peer).toHaveText('Phone');
        await expect(phone.locator('.device-sync__member-name strong')).toHaveText('Laptop');
        await expect(laptop.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 20000 });
        const sharing = await manageSharing(laptop);
        await renameSelf(phone, 'Travel phone');
        await expect(peer).toHaveText('Travel phone');
        await expect(sharing.getByLabel('Share Travel with Travel phone', { exact: true })).not.toBeChecked();

        const alias = laptop.getByLabel('Device name', { exact: true });
        await button(laptop, 'Rename Travel phone').click();
        await alias.fill('My phone');
        await button(laptop, 'Save name').click();
        await expect(peer).toHaveText('My phone');
        await renameSelf(phone, 'Work phone');
        await button(laptop, 'Rename My phone').click();
        await expect(alias).toHaveAttribute('placeholder', 'Work phone');
        await expect(alias).toHaveValue('My phone');
        await alias.fill('');
        await button(laptop, 'Save name').click();
        await expect(peer).toHaveText('Work phone');
        await expect(sharing.getByLabel('Share Travel with Work phone', { exact: true })).not.toBeChecked();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('enabling uses the displayed services and changing them releases the old relay', async ({ browser, baseURL }) => {
    const server = relay();
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await server.install(context);
        const p = await context.newPage();
        await p.goto('/next.html');
        await open(p, await vault('Travel'));
        await settings(p);
        await p.getByText('Advanced settings', { exact: true }).click();
        const relays = p.locator('.device-sync textarea').first();
        const stun = p.locator('.device-sync textarea').last();
        const toggle = p.getByLabel('Enable device sync');
        const save = button(p, 'Save connection settings');
        const initial = [await relays.inputValue(), await stun.inputValue()];
        await expect(toggle).not.toBeChecked();
        await p.getByText('Network diagnostics', { exact: true }).click();
        const report = p.locator('.device-sync__diagnostics');
        await expect(report).toContainText('No active connection');
        expect(server.addresses.size).toBe(0);
        await relays.fill('wss://custom.example.test/path');
        await stun.fill('');
        // No separate Save click before enabling. Pairing must never try the preset.
        await toggle.check();
        await button(p, 'Invite device Show QR code').click();
        await expect.poll(() => [...server.addresses]).toEqual(['wss://custom.example.test/path']);
        await expect(report).toContainText('Connected');
        await expect(report).not.toContainText('example.test');
        await relays.fill('wss://next.example.test');
        await save.click();
        await expect.poll(() => server.clients.size).toBe(0);
        await button(p, 'Invite device Show QR code').click();
        await expect.poll(() => [...server.clients.keys()].map(ws => ws.url())).toEqual(['wss://next.example.test/']);
        await relays.fill('ws://insecure.example.test');
        await toggle.uncheck();
        await expect.poll(() => server.clients.size).toBe(0);
        await expect(report).toContainText('Idle');
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect(p.locator('.device-sync [role=alert]')).toBeVisible();
        await button(p, 'Restore defaults').click();
        expect([await relays.inputValue(), await stun.inputValue()]).toEqual(initial);
        await save.click();
        await expect(toggle).not.toBeChecked();
        await toggle.check();
        await button(p, 'Invite device Show QR code').click();
        await expect.poll(() => [...server.clients.keys()].map(ws => ws.url()).sort())
            .toEqual(initial[0].split('\n').map(url => new URL(url).href).sort());
        await toggle.uncheck();
        await expect.poll(() => server.clients.size).toBe(0);
    } finally { await context.close(); }
});

// Playwright's storageState omits file: origins. Inspect this page's actual
// storage and return only booleans, keeping the stored data out of reports.
async function storedValues(page: Page, values: string[]) {
    return page.evaluate(async needles => {
        const data: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage)];
        function result<T>(req: IDBRequest<T>) {
            return new Promise<T>((resolve, reject) => {
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
        }
        for (const { name } of await indexedDB.databases()) {
            if (name === undefined) continue;
            const db = await result(indexedDB.open(name));
            try {
                for (const key of Array.from(db.objectStoreNames)) {
                    const store = db.transaction(key, 'readonly').objectStore(key);
                    data.push(name, key, await Promise.all([result(store.getAllKeys()), result(store.getAll())]));
                }
            } finally { db.close(); }
        }
        const json = JSON.stringify(data);
        return needles.map(value => json.includes(value));
    }, values);
}

for (const touch of [false, true]) {
    test('TURN privacy and encryption help with ' + (touch ? 'touch at 320px' : 'mouse and keyboard'), async ({ browser, baseURL }) => {
        const context = await browser.newContext({
            baseURL, hasTouch: touch, viewport: { width: touch ? 320 : 1280, height: 720 }, serviceWorkers: 'block'
        });
        try {
            const server = relay();
            await server.install(context);
            const p = await context.newPage();
            await visitApp(p);
            await configure(p, 'Phone', true);
            await expect(p.getByText(/Pairing alone shares no vaults/)).toBeVisible();
            const group = p.getByRole('group', { name: 'Connection mode for this tab' });
            const custom = group.getByRole('radio', { name: 'Custom TURN' });
            await expect(group.getByRole('radio', { name: 'Direct only' })).toBeChecked();
            await custom.check();
            const help = button(p, 'About the two layers of encryption');
            const tooltip = group.getByRole('tooltip');
            const apply = button(p, 'Apply and allow TURN in this tab');
            const status = p.locator('.device-sync__turn-status');
            await expect(group.getByText(/IP addresses, connection times and traffic volume/)).toBeVisible();
            await expect(group.getByText(/bandwidth costs/)).toBeVisible();
            await expect(tooltip).toBeHidden();
            if (touch) await help.tap();
            else await help.hover();
            await expect(tooltip).toContainText('DTLS encryption');
            await expect(help).toHaveAttribute('aria-expanded', 'true');
            await expect(help).toHaveAccessibleDescription(/KDBX.*DTLS/);
            expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
            const tip = await tooltip.boundingBox();
            const action = await apply.boundingBox();
            expect(tip!.y + tip!.height).toBeLessThan(action!.y);
            if (touch) {
                await group.getByText(/bandwidth costs/).tap();
                await expect(tooltip).toBeHidden();
                await help.tap();
                await expect(tooltip).toBeVisible();
                await help.tap();
            } else {
                await p.mouse.move(1, 1);
                await expect(tooltip).toBeHidden();
                // Simulate a second input at the first observable moment the
                // help is open, before the browser has painted another frame.
                const dismissed = await help.evaluate(element => new Promise<boolean>(resolve => {
                    const observer = new MutationObserver(() => {
                        if (element.getAttribute('aria-expanded') !== 'true') return;
                        observer.disconnect();
                        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
                        element.dispatchEvent(event);
                        resolve(event.defaultPrevented);
                    });
                    observer.observe(element, { attributes: true, attributeFilter: ['aria-expanded'] });
                    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                }));
                expect(dismissed).toBe(true);
                await expect(tooltip).toBeHidden();
                await group.getByRole('combobox').focus();
                await p.keyboard.press('Tab');
                await expect(help).toBeFocused();
                await expect(tooltip).toBeVisible();
                await p.keyboard.press('Escape');
                await expect(help).toBeFocused();
            }
            await expect(tooltip).toBeHidden();
            await expect(custom).toBeChecked();
            await expect(status).toHaveCount(0);
            await expect(group.getByRole('alert')).toHaveCount(0);
            expect(server.addresses.size).toBe(0);
        } finally { await context.close(); }
    });
}

test('TURN needs explicit consent, forgets drafts and returns to direct only on stop or expiry', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await relay().install(context);
        const p = await context.newPage();
        await p.clock.install();
        await visitApp(p);
        await configure(p, 'Phone', true);
        const mode = p.getByRole('group', { name: 'Connection mode for this tab' });
        const direct = mode.getByRole('radio', { name: 'Direct only' });
        const status = p.locator('.device-sync__turn-status');
        const url = 'turns:127.0.0.1:443?transport=tcp';
        const credential = Buffer.from(Array.from({ length: 20 }, (_, i) => i)).toString('base64');
        await expect(direct).toBeChecked();
        // Applying a TURN grant must never use an old discovery service while
        // the user is editing its replacement.
        await p.locator('.device-sync textarea').first().fill('wss://relay.example.test/next');
        await expect(mode).toHaveCount(0);
        await button(p, 'Save connection settings').click();
        await expect(direct).toBeChecked();
        for (const kind of ['self-hosted', 'third-party']) {
            const expiry = await p.evaluate(() => Math.floor(Date.now() / 1000) + 120);
            const username = expiry + ':turn-fixture';
            await mode.getByRole('radio', { name: 'Custom TURN' }).check();
            await mode.getByRole('combobox', { name: 'TURN provider', exact: true }).selectOption(kind);
            await expect(mode).toContainText(kind === 'self-hosted' ? 'bandwidth costs' : 'provider’s quota');
            await expect(mode).toContainText('Copied credentials');
            const fields = [['TURN URL', url], ['TURN username', username], ['Temporary TURN password', credential]] as const;
            for (const [label, value] of fields) {
                const input = mode.getByLabel(label, { exact: true });
                await expect(input).toHaveValue('');
                await input.fill(value);
            }
            await expect(status).toHaveCount(0);
            await expect(mode.getByText(/^Expires /)).toBeVisible();
            await button(p, 'Apply and allow TURN in this tab').click();
            await expect(status).toContainText('Custom TURN allowed until');
            await expect(status).toContainText('No active connection');
            await expect(status).not.toContainText('Using TURN');

            // Inspect storage while permission is live, before any cleanup can mask a write.
            const [discovery, ...stored] = await storedValues(p, [
                'wss://relay.example.test/next', ...fields.map(([, value]) => value)
            ]);
            expect(discovery, 'saved discovery settings missing').toBe(true);
            fields.forEach(([label], i) => expect(stored[i], label + ' persisted').toBe(false));
            await button(p, 'Change TURN settings').click();
            for (const [label] of fields) await expect(mode.getByLabel(label, { exact: true })).toHaveValue('');
            await mode.getByLabel('TURN URL', { exact: true }).fill('invalid');
            if (kind === 'self-hosted') {
                await button(p, 'Stop TURN').click();
            } else {
                await p.clock.fastForward(60_000);
                await expect(status).toBeVisible();
                await p.clock.fastForward(61_000);
            }
            await expect(status).toHaveCount(0);
            await expect(direct).toBeChecked();
            await expect(mode.getByLabel('TURN URL', { exact: true })).toHaveCount(0);
        }
    } finally { await context.close(); }
});

test('locking a vault revokes the tab’s TURN permission before unlocking again', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await relay().install(context);
        const p = await context.newPage();
        await visitApp(p);
        await open(p, await vault('Travel'));
        await configure(p, 'Phone');
        const mode = p.getByRole('group', { name: 'Connection mode for this tab' });
        const status = p.locator('.device-sync__turn-status');
        await mode.getByRole('radio', { name: 'Custom TURN' }).check();
        await mode.getByLabel('TURN URL', { exact: true }).fill('turn:127.0.0.1:3478?transport=udp');
        await mode.getByLabel('TURN username', { exact: true }).fill(Math.floor(Date.now() / 1000 + 300) + ':test');
        await mode.getByLabel('Temporary TURN password', { exact: true }).fill(Buffer.from('synthetic-test-value').toString('base64'));
        await button(p, 'Apply and allow TURN in this tab').click();
        await expect(status).toBeVisible();
        await button(p, 'Back to vault').click();
        await activateVaultUtility(p, 'Lock');
        await p.locator('#password').fill(password);
        await p.locator('#unlock').click();
        await expect(row(p, 'Travel Maps')).toBeVisible();
        await settings(p);
        await expect(p.getByLabel('Enable device sync')).toBeChecked();
        await expect(status).toHaveCount(0);
        await p.getByText('Advanced settings', { exact: true }).click();
        await expect(mode.getByRole('radio', { name: 'Direct only' })).toBeChecked();
    } finally { await context.close(); }
});

test('a relay outage before the scan keeps the original QR reachable on the first attempt', async ({ browser, baseURL }) => {
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [issuer, scanner] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await configure(page, i ? 'Phone' : 'Laptop', true);
            return page;
        }));
        // The first issuer socket fails before open. All subsequent connections
        // use the normal relay fixture and real browser WebRTC.
        await issuer.evaluate(() => {
            const Original = window.WebSocket;
            window.WebSocket = new Proxy(Original, {
                construct(_, [url]) {
                    window.WebSocket = Original;
                    const socket = { url, readyState: Original.CLOSED, close() {}, onclose: null as null | (() => void) };
                    setTimeout(() => socket.onclose?.(), 0);
                    return socket;
                }
            });
        });
        await button(issuer, 'Invite device Show QR code').click();
        const image = await issuer.locator('.device-sync img').screenshot();
        await expect.poll(() => server.clients.size).toBe(1);
        await scanner.locator('.device-sync input[type=file]').last()
            .setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: image });
        const code = (page: Page) => page.locator('.device-sync__code');
        await Promise.all([issuer, scanner].map(page => expect(code(page)).toBeVisible({ timeout: 12000 })));
        expect(await code(issuer).textContent()).toEqual(await code(scanner).textContent());
        await expect(button(scanner, 'Remove device')).toHaveCount(0);
        await button(issuer, 'Codes match. Pair devices').click();
        await expect(button(scanner, 'Remove device')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('a lost offer recovers with bundled ICE on the same invitation and still requires approval', async ({ browser, baseURL }) => {
    test.setTimeout(75000);
    let loseOffers = true, dropped = 0;
    const server = relay(content => {
        const { offer, candidate } = JSON.parse(content);
        if (offer && loseOffers) { dropped++; return true; }
        // Never deliver separate candidates, even on the second attempt.
        return !!candidate;
    });
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            if (i) await page.clock.install({ time: new Date(Date.now() + 1000) });
            await page.goto('/next.html');
            await configure(page, i ? 'Phone' : 'Laptop', true);
            return page;
        }));
        await button(a, 'Invite device Show QR code').click();
        const image = a.locator('.device-sync img');
        const photo = await image.screenshot();
        const original = await image.getAttribute('src');
        await b.locator('.device-sync input[type=file]').last()
            .setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: photo });
        await expect.poll(() => dropped, { timeout: 12000 }).toBeGreaterThan(0);
        await b.clock.fastForward(26000);
        await expect(b.locator('.device-sync__pair [role=status]')).toContainText('Retrying');
        expect(await image.getAttribute('src')).toBe(original);
        loseOffers = false;
        const code = (page: Page) => page.locator('.device-sync__code');
        await Promise.all([a, b].map(page => expect(code(page)).toBeVisible({ timeout: 30000 })));
        expect(await code(a).textContent()).toEqual(await code(b).textContent());
        await expect(button(b, 'Codes match. Pair devices')).toHaveCount(0);
        await expect(button(b, 'Remove device')).toHaveCount(0);
        await button(a, 'Codes match. Pair devices').click();
        await expect(button(b, 'Remove device')).toBeVisible({ timeout: 10000 });
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('a new import cannot reveal or remove devices paired with a locked profile', async ({ browser, baseURL }) => {
    test.setTimeout(90000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            if (!i) await open(page, await vault('Original'));
            await configure(page, i ? 'Private phone' : 'Laptop', !!i);
            return page;
        }));
        await pair(a, b);
        const name = a.locator('.device-sync__peer').getByText('Private phone', { exact: true });
        await expect(name).toBeVisible();
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await open(a, await vault('Unrelated'));
        const expectHidden = async () => {
            await settings(a);
            await expect(a.getByText('Unlock a vault to share it or manage previously paired devices.')).toBeVisible();
            await expect(button(a, 'Invite device Show QR code')).toBeVisible();
            await expect(button(a, 'Remove device')).toHaveCount(0);
            await expect(a.getByText('Private phone', { exact: true })).toHaveCount(0);
        };
        await expectHidden();
        await a.reload();
        const unlock = async (vaultName: string) => {
            await a.locator('[data-vault="' + vaultName + '"]').click();
            await a.locator('#password').fill(password);
            await a.locator('#unlock').click();
            await expect(row(a, vaultName + ' Maps')).toBeVisible();
        };
        await unlock('Unrelated');
        await expectHidden();
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await unlock('Original');
        await settings(a);
        await expect(name).toBeVisible();
        await expect(button(a, 'Remove device')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('one pairing, explicit vault consent, interruption, conflict review and locking', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const [personal, work] = await Promise.all([vault('Personal'), vault('Work')]);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            await context.addInitScript(() => {
                const counts: number[] = [];
                window.syncIceCounts = counts;
                window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
                    construct(target, args, newTarget) {
                        // Instrument the real constructor without dropping the room’s ICE safeguards.
                        const connection = Reflect.construct(target, args, newTarget);
                        counts.push(connection.getConfiguration().iceServers?.length ?? 0);
                        return connection;
                    }
                });
            });
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, personal);
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        const [a, b] = pages;
        const both = (fn: (page: Page) => Promise<unknown>) => Promise.all(pages.map(fn));
        const back = () => both(p => button(p, 'Back to vault').click());
        const enabled = (value: boolean) => both(p => p.getByLabel('Enable device sync').setChecked(value));
        const confirmed = () => both(p => expect(p.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 25000 }));
        expect(server.addresses.size).toBe(0);
        await pair(a, b);
        await both(async p => {
            await expect(button(p, 'Remove device')).toBeVisible();
            await expect(vaultPanel(p, 'Work').locator('details.vault-links')).toHaveJSProperty('open', false);
            await linkCopies(p, 'Work');
            await linkCopies(p, 'Personal');
            await expect(checkbox(p, 'Work')).not.toBeChecked();
            await expect(checkbox(p, 'Personal')).not.toBeChecked();
        });
        await checkbox(a, 'Personal').click();
        await expect(checkbox(a, 'Personal')).toBeChecked();
        await expect(checkbox(b, 'Personal')).not.toBeChecked();
        await checkbox(b, 'Personal').click();
        await expect(checkbox(b, 'Personal')).toBeChecked();
        await confirmed();
        const type = a.getByLabel('Device type for Phone', { exact: true });
        await both(p => expect(p.getByText('1 of 1 online', { exact: true })).toBeVisible());
        await expect(type).toHaveValue('');
        await type.selectOption('mobile');
        await expect(type).toHaveValue('mobile');
        await confirmed();
        await enabled(false);
        await both(p => expect(p.getByText('0 of 1 online', { exact: true })).toBeVisible());
        await expect.poll(() => server.clients.size).toBe(0);
        await back();
        await both(p => expect(p.locator('.vault-p2p')).toHaveCount(0));
        await Promise.all([edit(a, 'Personal Maps', 'Map A', false, 'synthetic-local'), edit(b, 'Personal Maps', 'Map B', false, 'synthetic-peer')]);
        await edit(a, 'Work Maps', 'Private map');
        await both(settings);
        await expect(type).toHaveValue('mobile');
        await enabled(true);
        await back();
        await both(p => expect(button(p, 'Review changes')).toBeVisible({ timeout: 25000 }));
        const openVaults = a.locator('.open-vaults__item');
        await expect(openVaults.filter({ hasText: 'Work' }).locator('.vault-p2p')).toHaveCount(0);
        await expect(openVaults.filter({ hasText: 'Personal' }).locator('.vault-p2p')).toHaveAttribute('data-status', 'review');
        await button(a, 'Review changes').click();
        const review = a.getByRole('dialog', { name: 'Review changes in Personal' });
        const title = review.getByRole('group', { name: /Personal Maps · Title/ });
        const secret = review.getByRole('group', { name: /Personal Maps · Password/ });
        const save = button(a, 'Save and sync');
        await expect(save).toBeDisabled();
        await expect(secret).not.toContainText('synthetic-');
        await title.getByText('This device', { exact: true }).click();
        await expect(review).toContainText('1 of 2 selected · 1 remaining');
        await expect(save).toBeDisabled();
        await button(a, 'Show values').click();
        await expect(secret).toContainText('synthetic-local');
        await expect(secret).toContainText('synthetic-peer');
        await a.evaluate(() => window.dispatchEvent(new Event('blur')));
        await expect(secret).not.toContainText('synthetic-');
        await secret.getByText('Phone', { exact: true }).click();
        await expect(review.locator('.conflict-choices__entry')).toHaveCount(1);
        await expect(review).toContainText('2 of 2 selected · 0 remaining');
        await expect(save).toBeEnabled();
        await button(a, 'Cancel').click();
        await expect(review).toHaveCount(0);
        await button(a, 'Review changes').click();
        await expect(review).toContainText('0 of 2 selected · 2 remaining');
        await expect(secret).not.toContainText('synthetic-');
        await title.getByText('This device', { exact: true }).click();
        await secret.getByText('Phone', { exact: true }).click();
        await save.click();
        await expect(row(b, 'Map A')).toBeVisible({ timeout: 25000 });
        await expect(row(b, 'Work Maps')).toBeVisible();
        await expect(row(b, 'Private map')).toHaveCount(0);
        await row(b, 'Map A').click();
        await button(b, 'Edit').click();
        await expect(b.locator('.entry-editor').getByLabel('Password', { exact: true })).toHaveValue('synthetic-peer');
        await b.locator('.entry-editor').getByRole('button', { name: 'Cancel', exact: true }).click();
        await both(settings);
        await confirmed();
        // Resolving the conflict must not destroy either original, or copy
        // anything to the unrelated vault that is also unlocked here.
        await both(p => expect(p.getByText('Conflict copies (2)', { exact: true })).toHaveCount(1));
        const recovery = a.getByRole('region', { name: 'Personal', exact: true });
        await recovery.getByText('Conflict copies (2)', { exact: true }).click();
        const copies = recovery.getByRole('button', { name: 'Download KDBX', exact: true });
        await expect(copies).toHaveCount(2);
        const titles: string[] = [];
        for (const copy of await copies.all()) {
            const [download] = await Promise.all([
                a.waitForEvent('download', { timeout: 15000 }), copy.click({ timeout: 10000 })
            ]);
            const bytes = await readFile(await download.path());
            const db = await kdbx.Kdbx.load(Uint8Array.from(bytes).buffer,
                new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
            titles.push(...db.getDefaultGroup().entries.map(entry => String(entry.fields.get('Title'))));
        }
        expect(titles.sort()).toEqual(['Map A', 'Map B', 'Personal Transit', 'Personal Transit']);
        // A change of connection refreshes receipts, but both local copies
        // must remain available without reopening the disclosure.
        await a.context().setOffline(true);
        await expect(a.getByText('This browser is offline', { exact: true })).toBeVisible();
        await expect(copies).toHaveCount(2);
        await a.context().setOffline(false);
        await expect(a.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 25000 });
        await expect(copies).toHaveCount(2);
        await expect(a.getByRole('region', { name: 'Work', exact: true }).getByText(/Conflict copies/)).toHaveCount(0);
        await back();
        await both(p => activateVaultUtility(p, 'Lock'));
        await expect.poll(() => server.clients.size).toBe(0);
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
        await both(async p => {
            const counts = await p.evaluate(() => window.syncIceCounts);
            expect(counts.length).toBeGreaterThan(0);
            expect(new Set(counts)).toEqual(new Set([0]));
        });
        await expect(a.getByText(/Conflict copies/)).toHaveCount(0);
        await a.reload();
        await a.locator('.vault-row[data-vault="Personal"]').click();
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        await expect(row(a, 'Map A')).toBeVisible();
        await settings(a);
        await a.getByLabel('Enable device sync').uncheck();
        a.once('dialog', dialog => dialog.accept());
        await button(a, 'Remove device').click();
        await expect(button(a, 'Remove device')).toHaveCount(0);
        await a.setViewportSize({ width: 320, height: 640 });
        await recovery.getByText('Conflict copies (2)', { exact: true }).click();
        await expect(copies.first()).toBeVisible();
        expect(await recovery.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        const remove = recovery.getByRole('button', { name: 'Delete copy', exact: true }).first();
        a.once('dialog', dialog => dialog.dismiss());
        await remove.click();
        await expect(copies).toHaveCount(2);
        a.once('dialog', dialog => dialog.accept());
        await remove.click();
        await expect(copies).toHaveCount(1);
        await expect(recovery.getByText('Conflict copies (1)', { exact: true })).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('reimporting an older file cannot replace a confirmed vault or inherit its pairing', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const older = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, older);
            await configure(page, index ? 'Phone' : 'Laptop');
            return page;
        }));
        const [a, b] = pages;
        await pair(a, b);
        for (const page of pages) {
            await linkCopies(page);
            await checkbox(page, 'Travel').click();
            await expect(checkbox(page, 'Travel')).toBeChecked();
        }
        const confirmed = (page: Page) => expect(page.getByText('1 selected · 1 synced before · 1 confirmed this version'))
            .toBeVisible({ timeout: 25000 });
        await Promise.all(pages.map(confirmed));
        for (const page of pages) await button(page, 'Back to vault').click();
        await edit(a, 'Travel Maps', 'Current tickets');
        await expect(row(b, 'Current tickets')).toBeVisible({ timeout: 25000 });
        await settings(a);
        await confirmed(a);
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await open(a, older);
        await expect(a.locator('.vault-p2p')).toHaveCount(0);
        await settings(a);
        await expect(a.getByRole('region', { name: 'Travel (2)', exact: true })).toBeVisible();
        await expect(a.getByText('Browser storage · Mesh off')).toBeVisible();
        await a.reload();
        await expect(a.locator('.vault-row')).toHaveCount(2);
        await a.locator('.vault-row[data-vault="Travel"]').click();
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        await expect(row(a, 'Current tickets')).toBeVisible();
        await settings(a);
        await confirmed(a);
        await expect(row(b, 'Current tickets')).toBeVisible();
        await expect(row(b, 'Travel Maps')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('three profiles reconnect, protect an active draft and stop one sync on both sides', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const file = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, file);
            await configure(p, ['Laptop', 'Phone', 'Tablet'][i]);
            return p;
        }));
        const [laptop, phone, tablet] = pages;
        const confirmed = (n: number) => expect(laptop.getByText(n + ' selected · ' + n + ' synced before · ' + n + ' confirmed this version'))
            .toBeVisible({ timeout: 30000 });
        await pair(laptop, phone);
        await Promise.all([laptop, phone].map(p => linkCopies(p)));
        await checkbox(laptop, 'Travel').click();
        await checkbox(phone, 'Travel').click();
        await confirmed(1);
        // The expanded network settings must keep their own disclosure state across pairing.
        await expect(laptop.locator('.device-sync__network textarea').first()).toBeVisible();
        await laptop.getByText('Pair another device', { exact: true }).click();
        await expect(button(laptop, 'Invite device Show QR code')).toBeVisible();
        await pair(laptop, tablet);
        const tabletGrant = laptop.getByRole('checkbox', { name: 'Sync Travel with Tablet' });
        await expect(tabletGrant).not.toBeChecked();
        await tabletGrant.click();
        await linkCopies(tablet);
        await checkbox(tablet, 'Travel').click();
        await confirmed(2);
        await expect(laptop.getByText('2 of 2 online', { exact: true })).toBeVisible();
        await expect(button(phone, 'Remove device')).toHaveCount(1);
        await expect(button(tablet, 'Remove device')).toHaveCount(1);
        await Promise.all(pages.map(p => button(p, 'Back to vault').click()));
        const overview = laptop.locator('.vault-p2p');
        await expect(overview.locator('summary')).toHaveText('Mesh · 2 of 2 confirmed');
        await overview.locator('summary').click();
        await expect(overview.getByText('Current version confirmed')).toHaveCount(2);
        await contexts[2].setOffline(true);
        await expect(tablet.locator('.vault-p2p summary')).toHaveText('Mesh · Waiting for device');
        await row(tablet, 'Travel Transit').click();
        await button(tablet, 'Edit').click();
        const editor = tablet.locator('.entry-editor');
        const title = editor.getByLabel('Title', { exact: true });
        await expect(tablet.locator('.vault-p2p summary')).toHaveText('Mesh · Waiting for device');
        await title.fill('New tickets');
        await expect(tablet.locator('#sync-state')).toHaveText('Unsaved draft');
        await expect(tablet.locator('.vault-p2p summary')).toHaveText('Mesh · Waiting for device');
        await edit(phone, 'Travel Maps', 'Hiking maps');
        await expect(row(laptop, 'Hiking maps')).toBeVisible({ timeout: 25000 });
        await expect(overview.locator('summary')).toHaveText('Mesh · 1 of 2 confirmed', { timeout: 10000 });
        await expect(overview.getByText('Current version confirmed')).toHaveCount(1);
        await expect(overview.getByTitle(/Last confirmed/)).toHaveCount(2);
        await laptop.setViewportSize({ width: 390, height: 844 });
        await button(laptop, 'Browse vault').click();
        await expect(overview.getByText('Phone', { exact: true })).toBeVisible();
        await expect(overview.getByText('Tablet', { exact: true })).toBeVisible();
        expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await laptop.setViewportSize({ width: 1200, height: 800 });
        await contexts[2].setOffline(false);
        await expect(title).toHaveValue('New tickets');
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(row(tablet, 'Hiking maps')).toBeVisible({ timeout: 30000 });
        await expect(row(phone, 'New tickets')).toBeVisible({ timeout: 30000 });
        await settings(laptop);
        await confirmed(2);
        await tabletGrant.click();
        await confirmed(1);
        await expect(tablet.locator('.vault-p2p')).toHaveCount(0, { timeout: 30000 });
        await settings(tablet);
        await expect(button(tablet, 'Remove device')).toHaveCount(1);
        await linkCopies(tablet);
        await expect(checkbox(tablet, 'Travel')).not.toBeChecked();
        await expect(tablet.getByText('Sync stopped on the other device')).toBeVisible();
        await button(tablet, 'Back to vault').click();
        await button(laptop, 'Back to vault').click();
        await expect(overview.locator('summary')).toHaveText('Mesh · 1 of 1 confirmed');
        await edit(laptop, 'Hiking maps', 'Maps for phone only');
        await expect(row(phone, 'Maps for phone only')).toBeVisible({ timeout: 25000 });
        await expect(row(tablet, 'Hiking maps')).toBeVisible();
        await expect(row(tablet, 'Maps for phone only')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('Mesh and a linked file are exclusive per vault without losing the pairing', async ({ browser, baseURL, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle in place of a native picker.');
    test.setTimeout(120000);
    const travel = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await mockLinkPicker(p, travel.name);
            await p.goto('/next.html');
            await open(p, travel);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        await pair(a, b);
        await Promise.all([a, b].map(p => linkCopies(p)));
        await checkbox(a, 'Travel').click();
        await checkbox(b, 'Travel').click();
        await expect(a.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 30000 });
        await button(a, 'Back to vault').click();
        const local = a.getByRole('checkbox', { name: 'Link to local file' });
        const summary = a.locator('.vault-p2p summary');
        await expect(summary).toHaveText('Mesh · 1 of 1 confirmed');
        await expect(local).toHaveCount(0);
        await activateVaultUtility(a, 'Extensions');
        await button(a, 'Linked local file').click();
        await expect(a.getByText('Stop syncing this vault before linking a local file.')).toBeVisible();
        await expect(local).toHaveCount(0);
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await expect(a.locator('#password')).toBeVisible();
        await a.reload();
        await expect(a.getByText('Manage this vault’s sync method after unlocking.')).toBeVisible();
        await expect(local).toHaveCount(0);
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        // A reload must wait for a new authenticated round, even with a saved receipt.
        await expect(summary).toHaveText('Mesh · 1 of 1 confirmed', { timeout: 25000 });

        // A second vault on the same pairing must keep receiving changes.
        const work = await vault('Work');
        await button(b, 'Back to vault').click();
        await Promise.all([a, b].map(async p => {
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await settings(p);
            await linkCopies(p, 'Work');
            await checkbox(p, 'Work').click();
            await expect(p.getByText('1 selected · 1 synced before · 1 confirmed this version')).toHaveCount(2, { timeout: 30000 });
            await button(p, 'Back to vault').click();
        }));
        const card = (name: string) => a.locator('.open-vaults__item').filter({ hasText: name });
        const workStatus = card('Work').locator('.vault-p2p summary');
        await expect(workStatus).toHaveText('Mesh · 1 of 1 confirmed');
        const interrupted = await workStatus.evaluateHandle(summary => {
            const history = { interrupted: false, observer: new MutationObserver(() => {
                if (!summary.isConnected || summary.textContent !== 'Mesh · 1 of 1 confirmed') history.interrupted = true;
            }) };
            history.observer.observe(document.body, { subtree: true, characterData: true, childList: true });
            return history;
        });
        const travelStatus = card('Travel').locator('.vault-p2p summary');
        await card('Travel').locator('.open-vaults__select').click();
        await travelStatus.click();
        const stop = button(a, 'Stop syncing this vault');
        a.once('dialog', dialog => dialog.dismiss());
        await stop.click();
        await expect(travelStatus).toBeVisible();
        await expect(local).toHaveCount(0);
        a.once('dialog', dialog => dialog.accept());
        await stop.click();
        await expect(travelStatus).toHaveCount(0);
        await expect(local).toBeVisible();
        await expect(local).not.toBeChecked();
        await a.evaluate(() => sessionStorage.setItem('cancel-file-picker', '1'));
        await local.click();
        await expect(local).not.toBeChecked();
        await expect(travelStatus).toHaveCount(0);
        await a.evaluate(() => sessionStorage.removeItem('cancel-file-picker'));
        await local.click();
        await expect(local).toBeChecked();
        await expect(card('Travel').locator('.side__vault-location')).toHaveText('Linked local file');
        await expect(workStatus).toHaveText('Mesh · 1 of 1 confirmed');
        expect(await interrupted.evaluate(state => {
            state.observer.disconnect();
            return state.interrupted;
        })).toBe(false);
        await edit(b, 'Work Maps', 'New work map');
        await card('Work').locator('.open-vaults__select').click();
        await expect(row(a, 'New work map')).toBeVisible({ timeout: 30000 });
        await card('Travel').locator('.open-vaults__select').click();
        await settings(a);
        await expect(a.getByText('Unlink this file to use Mesh. Your browser copy and the file on disk are kept.')).toBeVisible();
        await expect(checkbox(a, 'Travel')).toHaveCount(0);
        await expect(a.getByRole('checkbox', { name: 'Share Travel with Phone' })).toHaveCount(0);
        await manageSharing(a, 'Work');
        await expect(a.getByRole('checkbox', { name: 'Share Work with Phone' })).toBeVisible();
        await expect(button(a, 'Remove device')).toBeVisible();
        await button(a, 'Back to vault').click();
        await local.click();
        await expect(local).not.toBeChecked();
        await settings(a);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).toBeVisible();
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await expect(checkbox(a, 'Work')).toBeChecked();
        await settings(b);
        await linkCopies(b);
        await expect(b.getByText('Sync stopped on the other device')).toBeVisible({ timeout: 30000 });
        await expect(checkbox(b, 'Travel')).not.toBeChecked();
        await expect(checkbox(b, 'Work')).toBeChecked();
        await expect(button(b, 'Remove device')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

async function shareWithEmptyDevice(contexts: BrowserContext[], server: ReturnType<typeof relay>,
    stun = '', turn?: Awaited<ReturnType<typeof startLoopbackTurn>>) {
    const [a, b] = await Promise.all(contexts.map(async (context, i) => {
        await server.install(context);
        if (turn) await observeTestPaths(context, !test.info().project.metadata.expectDirect);
        const p = await context.newPage();
        await visitApp(p);
        if (!i) await open(p, await vault('Travel'));
        return p;
    }));
    // Firefox needs focus to edit a textarea. Finish each device's setup
    // before giving the other page focus, even when both load concurrently.
    for (const p of [a, b]) {
        await p.bringToFront();
        await configure(p, p === b ? 'Phone' : 'Laptop', p === b, stun);
        await turn?.enable(p);
    }
    await b.emulateMedia({ colorScheme: 'dark' });
    // Preserve mobile WebKit's viewport, which excludes the browser controls.
    if (b.viewportSize()?.width !== 390) await b.setViewportSize({ width: 390, height: 844 });
    const offers = b.locator('details.vault-offers');
    const openShared = offers.getByRole('button', { name: 'Open shared vault', exact: true });
    await pair(a, b);
    for (const page of [a, b]) {
        const available = page.locator('details.vault-offers');
        await expect(available).toHaveJSProperty('open', true);
        await expect(available.locator(':scope > summary')).toContainText('Available vaults');
        await expect(page.locator('.device-sync__peer .vault-sharing, .device-sync__peer .vault-offers')).toHaveCount(0);
    }
    const local = vaultPanel(a, 'Travel');
    await expect(local.locator('.vault-owner')).toHaveText('Original owner · Laptop (This device)');
    await expect(local.locator('details.vault-sharing')).toHaveJSProperty('open', false);
    const sharing = await manageSharing(a);
    const share = sharing.getByRole('checkbox', { name: 'Share Travel with Phone', exact: true });
    await expect(share).not.toBeChecked();
    await expect(b.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
    await share.click();
    await expect(share).toBeChecked();
    await expect(a.getByText('Shared with Phone', { exact: true })).toBeVisible();
    await expect(a.getByText('1 selected · 0 synced before · 0 confirmed this version')).toBeVisible();
    await expect(checkbox(a, 'Travel')).toHaveCount(0);
    await expect(openShared).toBeVisible({ timeout: 30000 });
    await expect(offers.locator('.vault-offer')).toContainText('Original owner · Laptop');
    expect(await b.locator('.device-sync').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(b.locator('#password')).not.toBeVisible();
    const confirmed = () => Promise.all([a, b].map(async p => {
        await expect(p.locator('.vault-p2p summary')).toHaveText('Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await expect(button(p, 'Review changes')).toHaveCount(0);
    }));
    return { a, b, share, openShared, confirmed };
}

test('withdrawing an unopened share removes the offer and stops owner sync', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a, b, share, openShared } = await shareWithEmptyDevice(contexts, server);
        await share.click();
        await expect(share).not.toBeChecked();
        await expect(a.getByText('Shared with Phone', { exact: true })).toHaveCount(0);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await expect(b.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(openShared).toHaveCount(0);
        await share.click();
        await expect(openShared).toBeVisible({ timeout: 30000 });
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('first sync includes owner changes made while the shared copy waits for unlock', { tag: '@first-sync' }, async ({ browser, baseURL, playwright }) => {
    test.setTimeout(120000);
    const server = relay();
    const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
    const contexts: BrowserContext[] = [];
    const { turnTransport: transport, expectDirect, staticBuild } = test.info().project.metadata;
    const expectedPath = expectDirect ? 'direct' : 'relay';
    let unexpectedRequests = 0;
    let turn: Awaited<ReturnType<typeof startLoopbackTurn>> | undefined;
    let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
    try {
        if (transport) turn = await startLoopbackTurn(transport);
        if (phone) stun = await startLoopbackStun();
        contexts.push(await browser.newContext({ baseURL, serviceWorkers: 'block' }));
        contexts.push(await (phone ?? browser).newContext({
            ...(phone ? playwright.devices['iPhone 13'] : {}),
            baseURL, serviceWorkers: 'block'
        }));
        if (staticBuild) {
            // Discovery uses the isolated WebSocket fixture. Static builds must
            // finish the whole journey without an external HTTP or API call.
            for (const context of contexts) context.on('request', request => {
                const url = new URL(request.url());
                if (url.protocol === 'http:' || url.protocol === 'https:') {
                    if (url.origin !== baseURL || url.pathname.startsWith('/api/')) unexpectedRequests++;
                }
            });
        }
        const { a, b, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, stun?.url, turn);
        await openShared.click();
        await expect(b.locator('#password')).toBeVisible();
        // The recipient has the encrypted copy but has not opened it yet.
        await button(a, 'Back to vault').click();
        await edit(a, 'Travel Transit', 'Laptop tickets');
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(row(b, 'Laptop tickets')).toBeVisible({ timeout: 30000 });
        await confirmed();
        await edit(b, 'Travel Maps', 'Phone maps', true);
        await expect(row(a, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await expect(row(a, 'Laptop tickets')).toBeVisible();
        await confirmed();
        if (turn) {
            await Promise.all([a, b].map(p => expectTestPath(p, expectedPath)));
            await contexts[1].setOffline(true);
            await expect(b.locator('.vault-p2p summary')).toHaveText('Mesh · Waiting for device');
            await edit(a, 'Laptop tickets', 'Weekend tickets');
            await expect(row(b, 'Laptop tickets')).toBeVisible();
            await contexts[1].setOffline(false);
            await expect(row(b, 'Weekend tickets')).toBeVisible({ timeout: 30000 });
            await confirmed();
            await Promise.all([a, b].map(p => expectTestPath(p, expectedPath)));
        }
        await button(b, 'Browse vault').click();
        await expect(b.locator('.vault-p2p summary')).toBeVisible();
        if (turn) {
            await settings(a);
            const status = a.locator('.device-sync__turn-status');
            await expect(a.locator('details.device-sync__network')).not.toHaveAttribute('open');
            await expect(status).toContainText('Custom TURN allowed until');
            await expect(status).toContainText(expectDirect ? 'Connected directly' : 'Using TURN');
            if (expectDirect) await expect(status).not.toContainText('Using TURN');
            await button(a, 'Stop TURN').click();
            await expect(status).toHaveCount(0);
            await expect.poll(() => a.evaluate(() => window.selectedTestPath?.())).not.toBe('relay');
        } else if (test.info().project.metadata.localHtml) {
            await settings(a);
            await a.getByText('Network diagnostics', { exact: true }).click();
            await expect(a.locator('.device-sync__diagnostics')).toContainText('Connected directly');
            await expect(a.locator('.device-sync__turn-status')).toHaveCount(0);
        }
        if (staticBuild) {
            expect(unexpectedRequests).toBe(0);
            expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
        }
    } finally {
        stun?.close();
        try {
            await Promise.all(contexts.map(context => context.close()));
        } finally {
            await Promise.all([phone?.close(), turn?.close()]);
        }
    }
});

test('empty device can open a shared vault and sync with its owner but cannot forward it', async ({ browser, baseURL }) => {
    test.setTimeout(210000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a, b, share, openShared, confirmed } = await shareWithEmptyDevice(contexts, server);
        const syncWithLaptop = b.getByRole('checkbox', { name: 'Sync Travel with Laptop', exact: true });
        const reverse = b.getByRole('checkbox', { name: 'Share Travel with Laptop' });
        const alreadyHere = async () => {
            await manageSharing(a);
            await linkCopies(b);
            await expect(share).toBeChecked();
            await expect(a.getByText('Shared with Phone', { exact: true })).toBeVisible();
            await expect(a.getByRole('region', { name: 'Travel', exact: true })).toHaveAttribute('data-share', 'out');
            await expect(b.getByRole('region', { name: 'Travel', exact: true })).toHaveAttribute('data-share', 'in');
            await expect(checkbox(a, 'Travel')).toHaveCount(0);
            await expect(b.getByText(/Already here/)).toBeVisible({ timeout: 30000 });
            await expect(openShared).toHaveCount(0);
            await expect(vaultPanel(b, 'Travel').locator('.vault-owner')).toHaveText('Original owner · Laptop');
            await expect(reverse).toHaveCount(0);
        };
        const back = () => Promise.all([a, b].map(p => button(p, 'Back to vault').click()));
        const reloadPhone = async () => {
            await activateVaultUtility(b, 'Lock');
            await expect(b.locator('#password')).toBeVisible();
            await b.reload();
            await b.locator('#password').fill(password);
            await b.locator('#unlock').click();
            await expect(row(b, 'Phone maps')).toBeVisible();
            await expect(b.locator('.vault-share')).toHaveText('Received');
        };
        await openShared.click();
        await expect(b.locator('#password')).toBeVisible();
        await expect(b.getByText('Unlock to save this vault and sync changes with its owner.')).toBeVisible();
        await expect(button(a, 'Send encrypted copy')).toHaveCount(0);
        await b.locator('#password').fill('not-the-password');
        await b.locator('#unlock').click();
        await expect(b.locator('#unlock-error')).toBeVisible();
        await expect(b.locator('.vault-row')).toHaveCount(0);
        await expect(a.getByText('1 selected · 0 synced before · 0 confirmed this version')).toBeVisible();
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(row(b, 'Travel Maps')).toBeVisible();
        await b.setViewportSize({ width: 1200, height: 800 });
        await expect(b.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);

        // Sharing and a successful unlock are the only consent needed for a new copy.
        await expect(b.locator('.vault-p2p summary')).toHaveText('Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await settings(b);
        await alreadyHere();
        await expect(syncWithLaptop).toBeChecked();
        await expect(syncWithLaptop).toBeEnabled();
        await back();
        await confirmed();
        await expect(a.locator('.vault-share')).toHaveText('Shared');
        await expect(b.locator('.vault-share')).toHaveText('Received');
        await edit(b, 'Travel Maps', 'Phone maps');
        await expect(row(a, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await confirmed();
        await reloadPhone();
        await confirmed();
        await Promise.all([a, b].map(settings));
        await alreadyHere();
        await expect(syncWithLaptop).toBeChecked();

        // The offer and the stop notice travel separately. Wait for both before re-sharing.
        await share.click();
        await expect(b.locator('.device-sync-notice')).toContainText('Laptop stopped syncing Travel.', { timeout: 30000 });
        await expect(share).not.toBeChecked();
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await linkCopies(b);
        await expect(b.getByText('Sync stopped on the other device')).toBeVisible();
        await expect(syncWithLaptop).not.toBeChecked();
        await expect(b.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(reverse).toHaveCount(0);
        await back();
        await expect(a.locator('.vault-p2p')).toHaveCount(0);
        await expect(b.locator('.vault-share')).toHaveText('Received');
        await expect(b.locator('.vault-p2p')).toHaveCount(0);
        await reloadPhone();

        // Only the recipient can resume sync for a copy that is already here.
        await edit(a, 'Travel Transit', 'Laptop tickets');
        await expect(row(b, 'Travel Transit')).toBeVisible();
        await Promise.all([a, b].map(settings));
        await expect(vaultPanel(b, 'Travel').locator('.vault-owner')).toHaveText('Original owner · Laptop');
        await expect(reverse).toHaveCount(0);
        await expect(b.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await manageSharing(a);
        await share.click();
        await alreadyHere();
        await expect(a.getByText('1 selected · 1 synced before · 0 confirmed this version')).toBeVisible();
        await linkCopies(b);
        await expect(b.getByText('Sync stopped on the other device')).toBeVisible();
        await expect(syncWithLaptop).not.toBeChecked();
        await syncWithLaptop.click();
        await expect(syncWithLaptop).toBeChecked();
        await back();
        await expect(row(b, 'Laptop tickets')).toBeVisible({ timeout: 30000 });
        await confirmed();

        // Pairing a third device grants no rights over someone else's vault.
        const third = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        contexts.push(third);
        await server.install(third);
        const tablet = await third.newPage();
        await tablet.goto('/next.html');
        await configure(tablet, 'Tablet', true);
        await settings(b);
        await b.getByText('Pair another device', { exact: true }).click();
        await pair(b, tablet);
        await expect(button(b, 'Remove device')).toHaveCount(2);
        await expect(tablet.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(b.getByRole('checkbox', { name: 'Share Travel with Tablet' })).toHaveCount(0);
        await expect(b.getByRole('checkbox', { name: 'Sync Travel with Tablet' })).toHaveCount(0);
        await expect(syncWithLaptop).toBeChecked();
        await expect(b.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 30000 });

        // The recipient can also stop sync without losing the received vault.
        await syncWithLaptop.click();
        await expect(syncWithLaptop).not.toBeChecked();
        await expect(a.locator('.vault-p2p')).toHaveCount(0, { timeout: 30000 });
        await button(b, 'Back to vault').click();
        await expect(b.locator('.vault-share')).toHaveText('Received');
        await expect(row(b, 'Laptop tickets')).toBeVisible();
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('either peer can share, and unrelated vaults with the same name stay separate', async ({ browser, baseURL }) => {
    test.setTimeout(105000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, await vault('Travel'));
            if (i) await edit(p, 'Travel Maps', 'Phone maps');
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        // Hold the first catalog negotiation while the user shares a vault.
        // Replacing this connection discards the other device's ICE candidates.
        await pair(a, b, () => b.evaluate(() => {
            const prototype = RTCPeerConnection.prototype;
            const original: (description: RTCSessionDescriptionInit) => Promise<void> = prototype.setRemoteDescription;
            prototype.setRemoteDescription = async function (description) {
                prototype.setRemoteDescription = original;
                document.body.dataset.negotiating = 'true';
                await new Promise<void>(resolve => window.addEventListener('resume-ice', () => resolve(), { once: true }));
                document.body.dataset.resumed = this.signalingState === 'closed' ? 'closed' : 'active';
                return original.call(this, description);
            };
        }));
        await expect(b.locator('body')).toHaveAttribute('data-negotiating', 'true', { timeout: 20000 });
        const sharing = await manageSharing(b);
        const share = sharing.getByRole('checkbox', { name: 'Share Travel with Laptop' });
        await share.click();
        await expect(share).toBeChecked();
        await b.evaluate(() => { window.dispatchEvent(new Event('resume-ice')); });
        await expect(b.locator('body')).toHaveAttribute('data-resumed', 'active');
        const openShared = button(a, 'Open shared vault');
        await expect(openShared).toBeVisible({ timeout: 30000 });
        await expect(checkbox(b, 'Travel')).toHaveCount(0);
        await expect(button(b, 'Open shared vault')).toHaveCount(0);
        await openShared.click();
        await expect(button(b, 'Send encrypted copy')).toHaveCount(0);
        const dialog = a.locator('.multi-vault-open');
        await expect(dialog.getByText(/Travel \(2\)/).first()).toBeVisible();
        await dialog.locator('#password').fill(password);
        await dialog.locator('#unlock').click();
        const cards = a.locator('.open-vaults__item');
        const received = cards.filter({ has: a.getByText('Travel (2).kdbx', { exact: true }) });
        const original = cards.filter({ has: a.getByText('Travel.kdbx', { exact: true }) });
        await expect(cards).toHaveCount(2);
        await received.locator('.open-vaults__select').click();
        await expect(row(a, 'Phone maps')).toBeVisible();
        await expect(received.locator('.vault-share')).toHaveText('Received');
        await expect(received.locator('.vault-p2p summary')).toHaveText('Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await original.locator('.open-vaults__select').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await expect(row(a, 'Phone maps')).toHaveCount(0);
        await expect(original.locator('.vault-p2p')).toHaveCount(0);
        await settings(a);
        await manageSharing(a);
        await linkCopies(a);
        await expect(a.getByRole('checkbox', { name: 'Share Travel with Phone' })).toBeVisible();
        await expect(a.getByRole('checkbox', { name: 'Share Travel (2) with Phone' })).toHaveCount(0);
        await expect(a.getByRole('checkbox', { name: 'Sync Travel with Phone' })).not.toBeChecked();
        await expect(a.getByRole('checkbox', { name: 'Sync Travel (2) with Phone' })).toBeChecked();
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await expect(a.locator('#password')).toBeVisible();
        await expect(button(a, 'Pair a device')).toBeVisible();
        await button(a, 'Extensions').click();
        await button(a, 'Mesh').click();
        await expect(a.getByText('Unlock a vault to share it or manage previously paired devices.')).toBeVisible();
        await expect(a.locator('.device-sync__peer')).toHaveCount(0);
        await expect(a.locator('.device-sync__vault')).toHaveCount(0);
        const fresh = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        contexts.push(fresh);
        await server.install(fresh);
        const c = await fresh.newPage();
        await c.goto('/next.html');
        await configure(c, 'Tablet', true);
        await pair(a, c, undefined, true);
        await expect(a.locator('.device-sync__peer')).toHaveCount(1);
        await expect(a.locator('.device-sync__peer')).toContainText('Tablet');
        await expect(a.locator('.device-sync__peer')).not.toContainText('Phone');
        await expect(c.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(c.locator('.device-sync')).not.toContainText('Travel');
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('offline vault removal and unpair notify the peer without deleting other copies', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const server = relay();
    const [travel, work] = await Promise.all([vault('Travel'), vault('Work')]);
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, travel);
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        const pending = () => b.evaluate(() => new Promise<number>((resolve, reject) => {
            const request = indexedDB.open('FilesCache');
            request.onupgradeneeded = () => request.transaction!.abort();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const keys = db.transaction('files').objectStore('files').getAllKeys();
                keys.onsuccess = () => {
                    db.close();
                    resolve(keys.result.filter(k => Array.isArray(k) && k[0] === 'device-sync-removal').length);
                };
                keys.onerror = () => reject(keys.error);
            };
        }));
        await pair(a, b);
        const sharing = await manageSharing(b);
        const share = sharing.getByRole('checkbox', { name: 'Share Travel with Laptop' });
        await share.click();
        await expect(share).toBeChecked();
        // Laptop imported this copy separately. Seeing Phone's offer doesn't opt Laptop in.
        await expect(a.getByText(/Already here/)).toBeVisible({ timeout: 30000 });
        await expect(button(a, 'Open shared vault')).toHaveCount(0);
        await expect(checkbox(b, 'Travel')).toHaveCount(0);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await checkbox(a, 'Travel').click();
        await expect(checkbox(a, 'Travel')).toBeChecked();
        const confirmed = (p: Page) => p.getByText('1 selected · 1 synced before · 1 confirmed this version');
        await Promise.all([a, b].map(p => expect(confirmed(p)).toBeVisible({ timeout: 30000 })));
        await Promise.all([a, b].map(async p => {
            await linkCopies(p, 'Work');
            await checkbox(p, 'Work').click();
            await expect(confirmed(p)).toHaveCount(2, { timeout: 30000 });
            await button(p, 'Back to vault').click();
        }));
        const status = (name: string) => a.locator('.open-vaults__item').filter({ hasText: name }).locator('.vault-p2p summary');
        await activateVaultUtility(b, 'Lock');
        await expect(status('Travel')).toHaveText('Mesh · Waiting for device', { timeout: 15000 });
        await contexts[1].setOffline(true);
        const remove = b.getByRole('button', { name: 'Remove Travel.kdbx from this browser' });
        await b.locator('.vault-row-wrap').filter({ has: remove }).hover();
        b.once('dialog', d => d.dismiss());
        await remove.click();
        expect(await pending()).toBe(0);
        b.once('dialog', d => d.accept());
        await remove.click();
        await expect(remove).toHaveCount(0);
        expect(await pending()).toBe(1);
        await expect(status('Travel')).toHaveText('Mesh · Waiting for device');
        await contexts[1].setOffline(false);
        await expect(status('Travel')).toHaveCount(0, { timeout: 35000 });
        await expect.poll(pending, { timeout: 10000 }).toBe(0);
        await b.locator('.vault-row[data-vault="Work"]').click();
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(status('Work')).toHaveText('Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await edit(b, 'Work Maps', 'Work still syncs');
        await expect(row(a, 'Work still syncs')).toBeVisible({ timeout: 25000 });
        await a.locator('.open-vaults__item').filter({ hasText: 'Travel' }).locator('.open-vaults__select').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await settings(a);
        await linkCopies(a);
        await expect(a.getByText('Sync stopped on the other device')).toBeVisible();
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await expect(checkbox(a, 'Work')).toBeChecked();
        await activateVaultUtility(b, 'Open another vault');
        await open(b, travel);
        await settings(b);
        await manageSharing(b);
        await linkCopies(b);
        await expect(checkbox(b, 'Travel')).not.toBeChecked();
        await expect(checkbox(b, 'Work')).toBeChecked();
        await expect(share).not.toBeChecked();
        await expect(button(b, 'Remove device')).toHaveCount(1);
        // A cancelled unpair cannot revoke either side. A committed unpair
        // survives a reload while the recipient is unavailable.
        b.once('dialog', d => d.dismiss());
        await button(b, 'Remove device').click();
        await expect(checkbox(b, 'Work')).toBeChecked();
        await contexts[0].setOffline(true);
        b.once('dialog', d => d.accept());
        await button(b, 'Remove device').click();
        await expect(button(b, 'Remove device')).toHaveCount(0);
        expect(await pending()).toBe(1);
        await expect(button(a, 'Remove device')).toHaveCount(1);
        await b.reload();
        await expect(b.locator('.vault-row')).toHaveCount(2);
        await contexts[0].setOffline(false);
        await expect(button(a, 'Remove device')).toHaveCount(0, { timeout: 35000 });
        await expect.poll(pending, { timeout: 10000 }).toBe(0);
        await expect(a.getByRole('status').filter({ hasText: 'Phone ended the pairing. Your vaults are unchanged.' })).toBeVisible();
        await expect(checkbox(a, 'Work')).toHaveCount(0);
        await expect(a.locator('.open-vaults__item')).toHaveCount(2);
        await button(a, 'Back to vault').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await expect(a.locator('.vault-p2p')).toHaveCount(0);
        await a.locator('.open-vaults__item').filter({ hasText: 'Work' }).locator('.open-vaults__select').click();
        await expect(row(a, 'Work still syncs')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

for (const legacy of [false, true]) {
    test(legacy ? 'a missing grant from an earlier version is reconciled without a notice' :
        'removing the last vault online stops sync while the devices stay paired', async ({ browser, baseURL }) => {
        test.setTimeout(100000);
        const server = relay();
        const travel = await vault('Travel');
        const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
        try {
            const [a, b] = await Promise.all(contexts.map(async (context, i) => {
                await server.install(context);
                const p = await context.newPage();
                await p.goto('/next.html');
                await open(p, travel);
                await configure(p, i ? 'Device abc123' : 'Laptop');
                return p;
            }));
            await pair(a, b);
            await Promise.all([a, b].map(p => linkCopies(p)));
            await Promise.all([a, b].map(p => checkbox(p, 'Travel').click()));
            const confirmed = a.locator('.device-sync').getByText('Current version confirmed');
            await expect(confirmed).toBeVisible({ timeout: 25000 });
            await button(b, 'Back to vault').click();
            if (legacy) await contexts[1].setOffline(true);
            await activateVaultUtility(b, 'Lock');
            await expect(confirmed).toHaveCount(0, { timeout: 15000 });
            await expect(a.locator('.device-sync').getByText('Waiting for the other device')).toBeVisible();
            await expect(checkbox(a, 'Travel')).toBeChecked();
            const remove = b.getByRole('button', { name: 'Remove Travel.kdbx from this browser' });
            await b.locator('.vault-row-wrap').filter({ has: remove }).hover();
            b.once('dialog', d => d.accept());
            await remove.click();
            await expect(remove).toHaveCount(0);
            if (legacy) {
                // The old build deleted the grant without leaving an outgoing notice.
                await b.evaluate(() => new Promise<void>((resolve, reject) => {
                    const request = indexedDB.open('FilesCache');
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction('files', 'readwrite');
                        const prefix = ['device-sync-removal'];
                        tx.objectStore('files').delete(IDBKeyRange.bound(prefix, [...prefix, []], false, true));
                        tx.onabort = () => reject(tx.error);
                        tx.oncomplete = () => { db.close(); resolve(); };
                    };
                }));
                await contexts[1].setOffline(false);
            }
            await linkCopies(a);
            await expect(a.getByText('Sync stopped on the other device')).toBeVisible({ timeout: 40000 });
            await expect(a.locator('.device-sync-notice')).toContainText('Device abc123 stopped syncing Travel.');
            await expect(checkbox(a, 'Travel')).not.toBeChecked();
            await expect(button(a, 'Remove device')).toHaveCount(1);
            await expect(confirmed).toHaveCount(0);
            await button(a, 'Back to vault').click();
            await expect(row(a, 'Travel Maps')).toBeVisible();
            await expect(a.locator('.vault-p2p')).toHaveCount(0);
        } finally { await Promise.all(contexts.map(context => context.close())); }
    });
}

test('mobile photo returns before visibility and a small QR survives camera downscaling', async ({ browser, baseURL }) => {
    test.setTimeout(105000);
    const server = relay();
    const desktop = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    const mobile = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true });
    try {
        const [a, b] = await Promise.all([desktop, mobile].map(async (ctx, i) => {
            await server.install(ctx);
            const p = await ctx.newPage();
            await p.goto('/next.html');
            await configure(p, i ? 'Phone' : 'Laptop', true);
            return p;
        }));
        const camera = b.locator('.device-sync input[capture]');
        const error = b.locator('.device-sync__pair [role=alert]');
        await camera.setInputFiles({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(128) });
        await expect(error).toContainText('Could not open the photo');
        const blank = await b.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
        await camera.setInputFiles({ name: 'blank.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64') });
        await expect(error).toContainText('No QR code found');
        expect(server.addresses.size).toBe(0);
        await button(a, 'Invite device Show QR code').click();
        // Simulate a small, off-center, tilted pairing code in a 12 MP portrait photo.
        const photo = await a.locator('.device-sync img').evaluate(async (image: HTMLImageElement) => {
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = 3024;
            canvas.height = 4032;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#eee';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.translate(1512, 1136);
            ctx.rotate(0.06);
            ctx.drawImage(image, -125, -125, 250, 250);
            return canvas.toDataURL('image/jpeg', 0.86).split(',')[1];
        });
        await b.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
        await camera.setInputFiles({ name: 'camera.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo, 'base64') });
        await expect(button(b, 'Choose QR photo or file')).toBeVisible();
        await b.evaluate(() => {
            Reflect.deleteProperty(document, 'hidden');
            document.dispatchEvent(new Event('visibilitychange'));
        });
        const code = (p: Page) => p.locator('.device-sync__code');
        await expect(code(b)).toBeVisible({ timeout: 30000 });
        expect(await code(a).textContent()).toBe(await code(b).textContent());
        await button(a, 'Codes match. Pair devices').click();
        await expect(button(b, 'Remove device')).toBeVisible({ timeout: 15000 });
    } finally { await Promise.all([desktop.close(), mobile.close()]); }
});

for (const mode of ['live camera', 'iOS Files']) {
    test(`mobile pairing through ${mode} stops capture and validates the invitation`, async ({ browser, baseURL }) => {
        test.setTimeout(100000);
        const server = relay();
        const desktop = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const mobile = await browser.newContext({
            baseURL, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true,
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
        });
        try {
            const [a, b] = await Promise.all([desktop, mobile].map(async ctx => {
                await server.install(ctx);
                const p = await ctx.newPage();
                await p.goto('/next.html');
                await configure(p, '', true);
                await expect(p.getByText('Enable device sync', { exact: true })).toBeVisible();
                await expect(p.locator('.device-sync__self strong')).toHaveText(
                    ctx === mobile ? 'Mobile browser' : 'Desktop browser');
                await expect(button(p, 'Rename this device')).toBeVisible();
                await expect(p.locator('.device-sync__pair input[type=text]')).toHaveCount(0);
                return p;
            }));
            const capture = await b.evaluateHandle((deny) => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 640;
                const ctx = canvas.getContext('2d')!;
                const tracks: MediaStreamTrack[] = [];
                Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
                    async value(options: MediaStreamConstraints) {
                        if (!options.video || options.audio !== false) throw Error('video only');
                        if (deny) throw new DOMException('Denied', 'NotAllowedError');
                        const stream = canvas.captureStream(10);
                        tracks.push(...stream.getVideoTracks());
                        ctx.fillStyle = 'white';
                        ctx.fillRect(0, 0, 640, 640);
                        return stream;
                    }
                });
                return { ctx, tracks };
            }, mode === 'iOS Files');
            const states = () => capture.evaluate(({ tracks }) => tracks.map(track => track.readyState));
            const scan = button(b, 'Join network Scan QR code');
            let started: number;
            expect(await states()).toEqual([]);
            await scan.click();
            if (mode === 'iOS Files') {
                await expect(b.getByRole('alert')).toContainText('Camera unavailable');
                await expect(button(b, 'Join network Take a QR photo')).toBeVisible();
                const choose = async () => {
                    const dialog = b.waitForEvent('filechooser');
                    await button(b, 'Choose QR photo or file').click();
                    const picker = await dialog;
                    expect(await picker.element().getAttribute('accept')).toBeNull();
                    return picker;
                };
                await (await choose()).setFiles({ name: 'wrong.kwx-pair', mimeType: 'application/octet-stream', buffer: Buffer.from('{}') });
                await expect(b.getByRole('alert')).toContainText('Use the pairing code');
                const expired = JSON.stringify(['kwx2', Date.now() - 1, 'a'.repeat(64), 'b'.repeat(64)]);
                await (await choose()).setFiles({ name: 'expired.kwx-pair', mimeType: '', buffer: Buffer.from(expired) });
                await expect(b.getByRole('alert')).toContainText('10-minute window');
                expect(server.addresses.size).toBe(0);
                await button(a, 'Invite device Show QR code').click();
                await expect(a.locator('.device-sync__pair')).toContainText('10 minutes');
                const download = a.waitForEvent('download');
                await button(a, 'Download invitation').click();
                const invitation = await download;
                expect(invitation.suggestedFilename()).toBe('invite.kwx-pair');
                started = Date.now();
                await (await choose()).setFiles({ name: invitation.suggestedFilename(), mimeType: 'application/octet-stream',
                    buffer: await readFile(await invitation.path()) });
            } else {
                await expect(b.locator('.device-sync video')).toBeVisible();
                await expect.poll(states).toEqual(['live']);
                await button(b, 'Cancel').click();
                await expect.poll(states).toEqual(['ended']);
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'live']);
                await b.evaluate(() => {
                    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                    document.dispatchEvent(new Event('visibilitychange'));
                    Reflect.deleteProperty(document, 'hidden');
                    document.dispatchEvent(new Event('visibilitychange'));
                });
                await expect.poll(states).toEqual(['ended', 'ended']);
                expect(server.addresses.size).toBe(0);
                await button(a, 'Invite device Show QR code').click();
                const src = await a.locator('.device-sync img').getAttribute('src');
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'ended', 'live']);
                started = Date.now();
                await capture.evaluate(async ({ ctx, tracks }, url) => {
                    const img = new Image();
                    img.src = url!;
                    await img.decode();
                    // A camera produces new frames even when the invitation remains stationary.
                    // Drawing just once can leave captureStream stuck on its first blank frame.
                    const track = tracks[tracks.length - 1];
                    const frame = () => {
                        if (track.readyState === 'ended') return;
                        ctx.drawImage(img, 106, 106);
                        window.setTimeout(frame, 100);
                    };
                    frame();
                }, src);
                await expect.poll(states, { timeout: 15000 }).toEqual(['ended', 'ended', 'ended']);
                await expect(b.locator('.device-sync video')).toBeHidden();
            }
            const code = (p: Page) => p.locator('.device-sync__code');
            await expect(code(b)).toBeVisible({ timeout: 30000 });
            await expect(code(a)).toBeVisible({ timeout: 30000 });
            const comparisonMs = Date.now() - started;
            expect(await code(a).textContent()).toBe(await code(b).textContent());
            for (const p of [a, b]) await expect(p.locator('.device-sync__peer')).toHaveCount(0);
            const approved = Date.now();
            await button(a, 'Codes match. Pair devices').click();
            await Promise.all([a, b].map(async p => {
                const peer = p === a ? 'Mobile browser' : 'Desktop browser';
                await expect(p.getByText('Paired with ' + peer, { exact: true })).toBeVisible({ timeout: 15000 });
                await expect(p.locator('.device-sync__peer .device-sync__member-name strong')).toHaveText(peer);
                await expect(button(p, 'Remove device')).toBeVisible();
                await expect(p.getByRole('checkbox', { name: /^(Share|Sync) / })).toHaveCount(0);
            }));
            test.info().annotations.push({ type: 'loopback', description:
                `Invitation to codes ${comparisonMs} ms, approval to both paired ${Date.now() - approved} ms` });
            if (mode === 'live camera') {
                const add = button(b, 'Pair another device');
                await add.click();
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'ended', 'ended', 'live']);
                await add.click();
                await expect.poll(states).toEqual(['ended', 'ended', 'ended', 'ended']);
                await expect(b.locator('.device-sync video')).toHaveCount(0);
                await expect(add).toHaveAttribute('aria-expanded', 'false');
            }
        } finally { await Promise.all([desktop.close(), mobile.close()]); }
    });
}
