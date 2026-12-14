import { activateVaultUtility } from '../../core/vault-utilities';
import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import * as kdbx from '../../../modules/db/lib';
import { argon2 } from '../../../modules/db/test/test-support/argon2';

// Install a compatible client and use its visible controls over the production
// tab bridge. App consent and mutations are real; exported KDBX is read separately.
const origin = `http://localhost:${process.env.KEEWEBX_E2E_PORT || 8127}`;
const extension = process.env.KW_E2E_COMMAND_CLIENT_DIR || path.resolve(__dirname, '../../../.cache/extension-command-client');
const password = 'Disposable command vault password';
const timestamp = Date.UTC(2026, 10, 13, 12, 0, 5);
let context: BrowserContext, app: Page, client: Page, profile: string;
const credentials = () => new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
async function fixture(name: string) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(credentials(), name);
    db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
    db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
    const group = db.createGroup(db.createGroup(db.getDefaultGroup(), 'Team'), 'Accounts');
    const entry = db.createEntry(group);
    entry.fields.set('Title', `${name} login`);
    entry.fields.set('URL', `https://${name.toLowerCase()}.example.test/login`);
    entry.fields.set('UserName', `${name}-user`);
    entry.fields.set('Password', kdbx.ProtectedValue.fromString(`${name}-password`));
    entry.fields.set('Recovery code', kdbx.ProtectedValue.fromString(`${name}-recovery`));
    entry.fields.set('Other secret', kdbx.ProtectedValue.fromString(`${name}-unselected-secret`));
    entry.fields.set('otp', kdbx.ProtectedValue.fromString('otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=6&period=30'));
    return { name, buffer: Buffer.from(await db.save()), uuid: kdbx.ByteUtils.bytesToHex(entry.uuid.bytes), group: group.uuid.id };
}
async function open(source: Awaited<ReturnType<typeof fixture>>, additional = false) {
    if (additional) await activateVaultUtility(app, 'Open another vault');
    await app.locator('#open-file-input').setInputFiles({ name: source.name + '.kdbx', mimeType: 'application/octet-stream', buffer: source.buffer });
    await app.locator('#password').fill(password);
    await app.locator('#unlock').click();
    await expect(app.locator('.entry-row').first()).toBeVisible();
    await expect(app.getByRole('dialog', { name: 'Open another vault', exact: true })).toHaveCount(0);
}
async function start(name: string) {
    await client.getByRole('button', { name, exact: true }).click();
}
async function result(ok = true) {
    const output = client.getByRole('status', { name: 'Command result' });
    await expect(output).toHaveText(/^\{/);
    const response = JSON.parse(await output.innerText());
    expect(response.ok, JSON.stringify(response)).toBe(ok);
    return response;
}
async function command(name: string, ok = true) { await start(name); return result(ok); }
async function consent() {
    const dialog = app.getByRole('dialog', { name: 'Allow browser extension access', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await dialog.getByRole('checkbox', { name: 'All databases, including ones opened later' }).uncheck();
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
}
async function sessions() {
    await activateVaultUtility(app, 'Extensions');
    await app.getByRole('button', { name: 'KeeWebX Connect', exact: true }).click();
    return app.getByRole('region', { name: 'Browser extension sessions', exact: true });
}
async function back() { await app.getByRole('button', { name: 'Back to vault', exact: true }).filter({ visible: true }).click(); }
async function readExport(name: string) {
    await activateVaultUtility(app, 'Settings');
    await app.getByRole('tab', { name: 'Database', exact: true }).click();
    const pending = app.waitForEvent('download');
    await app.getByRole('form', { name: `Database settings: ${name}`, exact: true })
        .getByRole('button', { name: 'Download KDBX', exact: true }).click();
    const download = await pending;
    expect(await download.failure()).toBeNull();
    const stream = await download.createReadStream();
    if (!stream) throw new Error('No encrypted download');
    const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    expect(bytes.includes(Buffer.from('new-secret'))).toBe(false);
    await back();
    return kdbx.Kdbx.load(new Uint8Array(bytes).buffer, credentials());
}
function text(entry: kdbx.KdbxEntry, key: string) {
    const value = entry.fields.get(key);
    return value instanceof kdbx.ProtectedValue ? value.getText() : value;
}
function expectedOtp() {
    const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30_000)));
    const hash = createHmac('sha1', '12345678901234567890').update(counter).digest();
    return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
async function otherField() {
    await start('Read other field');
    const entry = app.getByRole('dialog', { name: 'Select an entry', exact: true });
    await entry.getByRole('option').filter({ hasText: 'A login' }).click();
    const field = app.getByRole('dialog', { name: 'Select a field', exact: true });
    await expect(field).toBeVisible();
    await expect(field).not.toContainText('A-recovery');
    await expect(field).not.toContainText('A-unselected-secret');
    await expect(field).not.toContainText('A-password');
    return field;
}
test.beforeEach(async ({}, info) => {
    expect(fs.existsSync(path.join(extension, 'manifest.json')), 'Build compatible command fixture first').toBe(true);
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-commands-'));
    context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
        viewport: { width: info.title.includes('320px') ? 320 : 1280, height: 850 },
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    context.setDefaultTimeout(10_000);
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    app = await context.newPage(); await app.goto(origin + '/next.html');
    await app.clock.setFixedTime(timestamp);
    client = await context.newPage();
    await client.goto(`chrome-extension://${new URL(worker.url()).host}/client.html`);
    await client.getByLabel('App URL').fill(origin + '/next.html');
    await client.getByLabel('Login URL').fill('https://a.example.test/login');
});
test.afterEach(async ({}, info) => {
    if (!context) return;
    if (info.status !== info.expectedStatus) {
        for (const [i, page] of context.pages().entries()) {
            fs.writeFileSync(info.outputPath(`page-${i}.txt`), await page.locator('body').innerText().catch(() => ''));
            await page.screenshot({ path: info.outputPath(`page-${i}.png`) }).catch(() => {});
        }
    }
    await context.tracing.stop({ path: info.outputPath('trace.zip') });
    await context.close(); fs.rmSync(profile, { recursive: true, force: true });
});

for (const width of [1280, 320]) test(`OTP, protected Other, selected Save/update and nested group commands at ${width}px`, async ({}, info) => {
    const a = await fixture('A'), b = await fixture('B');
    await open(a); await open(b, true);
    await command('Connect');
    await start('Read OTP'); await consent();
    expect((await result()).value.totp).toBe(expectedOtp());
    const field = await otherField();
    await field.getByRole('radio', { name: /Recovery code/ }).check();
    await field.getByRole('button', { name: 'Use field', exact: true }).click();
    const other = await result();
    expect(other.value).toMatchObject({ field: 'Recovery code', value: 'A-recovery' });
    expect(JSON.stringify(other)).not.toMatch(/A-password|A-unselected-secret|otpauth/);
    const canceled = await otherField();
    await canceled.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(JSON.stringify(await result(false))).not.toMatch(/A-recovery|A-password|A-unselected-secret/);
    await client.getByLabel('Login URL').fill('https://new.example.test/login');
    await start('Save login');
    const save = app.getByRole('dialog', { name: 'Save login', exact: true });
    const destination = save.getByLabel('Destination group');
    const target = destination.locator('option').filter({ hasText: 'B (2) / B / Team / Accounts' });
    await expect(target).toHaveCount(1);
    await destination.selectOption((await target.getAttribute('value'))!);
    await save.screenshot({ path: info.outputPath('selected-save.png') });
    await save.getByRole('button', { name: 'Allow', exact: true }).click(); await result();
    const login = (await command('Read logins')).value.entries[0];
    expect(login).toMatchObject({ login: 'new-user', password: 'new-secret' });
    // Shared history groups edits until synchronization. Finish the first save
    // through the UI before testing a separate update and its prior revision.
    await activateVaultUtility(app, 'Settings');
    await app.getByRole('tab', { name: 'Saving and content', exact: true }).click();
    await app.getByRole('button', { name: 'Save now', exact: true }).click();
    await expect(app.getByRole('status').filter({ hasText: 'B: saved in this browser.' })).toBeVisible();
    await back();
    await app.clock.setFixedTime(timestamp + 60_000);
    await client.getByLabel('Entry UUID').fill(login.uuid);
    await client.getByLabel('Password', { exact: true }).fill('updated-secret');
    await start('Save login');
    const update = app.getByRole('dialog', { name: 'Update login', exact: true });
    await expect(update.getByLabel('Destination group')).toBeDisabled();
    await expect(update.getByLabel('Destination group').locator('option:checked')).toContainText('B (2) / B / Team / Accounts');
    await update.getByRole('button', { name: 'Allow', exact: true }).click();
    const beforeGroup = await result();
    await start('Create group');
    const group = app.getByRole('dialog', { name: 'Create extension group', exact: true });
    await group.getByRole('combobox', { name: /^Database/ }).selectOption({ label: 'B (2)' });
    expect(await group.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await group.screenshot({ path: info.outputPath('selected-group.png') });
    await group.getByRole('button', { name: 'Allow', exact: true }).click();
    const groupResponse = await result();
    expect(groupResponse.attention).toBeGreaterThan(beforeGroup.attention);
    const created = groupResponse.value;
    expect(created.name).toBe('Nested');
    const existingGroup = await command('Create group');
    expect(existingGroup.value.uuid).toBe(created.uuid);
    expect(existingGroup.attention).toBe(groupResponse.attention);
    const tree = (await command('Read groups')).value.groups.groups;
    expect(tree.map((g: any) => g.name)).toEqual(['A', 'B']);
    const browser = tree[1].children.find((g: any) => g.name === 'Browser');
    expect(browser.children).toContainEqual({ name: 'Nested', uuid: created.uuid, children: [] });
    const section = await sessions();
    await expect(section).toContainText('Passwords read: 4');
    await expect(section).toContainText('Passwords written: 2');
    expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await section.screenshot({ path: info.outputPath('sessions.png') });
    await back();
    const savedA = await readExport('A'), savedB = await readExport('B');
    expect([...savedA.getDefaultGroup().allEntries()]).toHaveLength(1);
    expect([...savedA.getDefaultGroup().allGroups()].some(g => g.name === 'Browser')).toBe(false);
    const entries = [...savedB.getDefaultGroup().allEntries()];
    const saved = entries.find(e => kdbx.ByteUtils.bytesToHex(e.uuid.bytes) === login.uuid)!;
    expect(entries).toHaveLength(2); expect(saved.parentGroup?.uuid.id).toBe(b.group);
    expect(saved.fields.get('Password')).toBeInstanceOf(kdbx.ProtectedValue);
    expect(text(saved, 'Password')).toBe('updated-secret');
    expect(saved.history.some(e => text(e, 'Password') === 'new-secret')).toBe(true);
    const untouched = entries.find(e => kdbx.ByteUtils.bytesToHex(e.uuid.bytes) === b.uuid)!;
    expect(text(untouched, 'Recovery code')).toBe('B-recovery');
    expect(untouched.fields.get('Recovery code')).toBeInstanceOf(kdbx.ProtectedValue);
    const nested = [...savedB.getDefaultGroup().allGroups()].filter(g => g.name === 'Nested');
    expect(nested).toHaveLength(1); expect(kdbx.ByteUtils.bytesToHex(nested[0].uuid.bytes)).toBe(created.uuid);
});

async function approveWithLogin() {
    await command('Connect'); await start('Read logins'); await consent();
    expect((await result()).value.entries[0].password).toBe('A-password');
}
async function delayOtp() {
    // Delay only completion of the browser's real HMAC operation. This is an
    // async boundary fault injection, without app model/protocol/prompt hooks.
    await app.evaluate(() => {
        const original = crypto.subtle.sign.bind(crypto.subtle);
        (window as any).otpPending = false;
        crypto.subtle.sign = async (...args: Parameters<SubtleCrypto['sign']>) => {
            const value = await original(...args);
            if (args[1].algorithm.name !== 'HMAC') return value;
            (window as any).otpPending = true;
            return new Promise<ArrayBuffer>(resolve => { (window as any).releaseOtp = () => {
                crypto.subtle.sign = original; resolve(value);
            }; }).then(value => { (window as any).otpCompleted = true; return value; });
        };
    });
    await start('Read OTP');
    await expect.poll(() => app.evaluate(() => (window as any).otpPending)).toBe(true);
}
for (const guard of ['revoke', 'lock'] as const) test(`pending OTP ${guard} and subsequent command denial`, async () => {
    await open(await fixture('A')); await approveWithLogin();
    const section = await sessions();
    await expect(section).toContainText('Passwords read: 1');
    if (guard === 'lock') await back();
    await delayOtp();
    if (guard === 'revoke') {
        // The counter must update while this mounted panel is already visible.
        await expect(section).toContainText('Passwords read: 2');
        await section.getByRole('checkbox', { name: 'A (1)', exact: true }).click();
    } else await app.locator('#lock').click();
    const denied = await result(false);
    expect(JSON.stringify(denied)).not.toContain(expectedOtp());
    await app.evaluate(() => (window as any).releaseOtp());
    expect(await client.getByRole('status').innerText()).not.toContain(expectedOtp());
    if (guard === 'lock') {
        const status = await command('Status');
        expect(status.value.locked).toBe(true);
        expect(status.events).toContain('database-locked');
    }
    await start('Read OTP');
    if (guard === 'revoke') {
        // Empty scope may produce an empty picker, never another vault's match.
        const picker = app.getByRole('dialog', { name: 'Select an entry', exact: true });
        await expect(picker.getByRole('option')).toHaveCount(0);
        if (await picker.isVisible()) await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else {
        await expect(app.getByText('Unlock to connect a browser extension', { exact: true })).toBeVisible();
        await app.locator('#password').fill('wrong password');
        await app.locator('#unlock').click();
        await expect(app.locator('#unlock-error')).toHaveText('Wrong password');
        await app.getByRole('button', { name: 'Cancel extension request', exact: true }).click();
    }
    expect(JSON.stringify(await result(false))).not.toMatch(/A-password|A-recovery/);
    if (guard === 'lock') {
        await app.locator('#password').fill(password); await app.locator('#unlock').click();
        await expect(app.locator('.entry-row').first()).toBeVisible();
        expect((await command('Read OTP')).value.totp).toBe(expectedOtp());
        expect((await command('Status')).value.locked).toBe(false);
    }
});

test('Save and group cancellation leave independently decrypted vaults unchanged', async () => {
    const a = await fixture('A'), b = await fixture('B');
    await open(a); await open(b, true); await approveWithLogin();
    await start('Save login');
    await app.getByRole('dialog', { name: 'Save login', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await result(false);
    await start('Create group');
    await app.getByRole('dialog', { name: 'Create extension group', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await result(false);
    const section = await sessions(); await expect(section).toContainText('Passwords written: 0'); await back();
    for (const source of [a, b]) {
        const db = await readExport(source.name);
        const entries = [...db.getDefaultGroup().allEntries()];
        expect(entries).toHaveLength(1);
        expect(kdbx.ByteUtils.bytesToHex(entries[0].uuid.bytes)).toBe(source.uuid);
        expect(text(entries[0], 'Password')).toBe(source.name + '-password');
        expect([...db.getDefaultGroup().allGroups()].some(g => g.name === 'Browser')).toBe(false);
    }
});

test('explicitly permitted closed recent vault can be revoked before reopening', async ({}, info) => {
    const a = await fixture('A'), b = await fixture('B');
    await open(a); await open(b, true); await approveWithLogin();
    await app.locator('#lock').click();
    await expect(app.locator('#password')).toBeVisible();
    await app.locator('.vault-row[data-vault="A"]').click();
    await app.locator('#password').fill(password); await app.locator('#unlock').click();
    await expect(app.locator('.entry-row').first()).toBeVisible();
    const section = await sessions();
    const closed = section.getByRole('checkbox', { name: 'B (2) — closed', exact: true });
    await expect(closed).toBeChecked();
    await section.screenshot({ path: info.outputPath('closed-permission.png') });
    await closed.click(); await expect(closed).toHaveCount(0);
    await expect(section.getByRole('checkbox', { name: 'A (1)', exact: true })).toBeChecked();
    await back();
    await activateVaultUtility(app, 'Open another vault');
    await app.getByRole('dialog', { name: 'Open another vault', exact: true }).locator('.vault-row[data-vault="B"]').click();
    await app.locator('#password').fill(password); await app.locator('#unlock').click();
    await expect(app.getByRole('dialog', { name: 'Open another vault', exact: true })).toHaveCount(0);
    await client.getByLabel('Login URL').fill('https://b.example.test/login');
    await start('Read logins');
    const picker = app.getByRole('dialog', { name: 'Select an entry', exact: true });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('option').filter({ hasText: 'B login' })).toHaveCount(0);
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(JSON.stringify(await result(false))).not.toContain('B-password');
    await client.getByLabel('Login URL').fill('https://a.example.test/login');
    expect((await command('Read logins')).value.entries[0].password).toBe('A-password');
    expect((await command('Read groups')).value.groups.groups.map((group: any) => group.name)).toEqual(['A']);
    await start('Save login');
    const save = app.getByRole('dialog', { name: 'Save login', exact: true });
    await expect(save.getByLabel('Destination group').locator('option').filter({ hasText: 'B (' })).toHaveCount(0);
    await save.getByRole('button', { name: 'Cancel', exact: true }).click(); await result(false);
    await start('Create group');
    const group = app.getByRole('dialog', { name: 'Create extension group', exact: true });
    await expect(group.getByRole('combobox').locator('option')).toHaveText(['A (1)']);
    await group.getByRole('button', { name: 'Cancel', exact: true }).click(); await result(false);
});

test('Other field Escape cancels pending disclosure and revoked next request is denied', async () => {
    await open(await fixture('A')); await approveWithLogin();
    const field = await otherField();
    await field.getByRole('radio', { name: /Recovery code/ }).check();
    await app.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    expect(JSON.stringify(await result(false))).not.toMatch(/A-password|A-recovery|A-unselected-secret/);
    const section = await sessions();
    await section.getByRole('checkbox', { name: 'A (1)', exact: true }).click();
    await start('Read other field');
    expect(JSON.stringify(await result(false))).not.toMatch(/A-password|A-recovery|A-unselected-secret/);
    await expect(app.getByRole('dialog', { name: 'Select a field', exact: true })).toHaveCount(0);
});

test('real no-match preference rejects or opens chooser without expanding vault permissions', async () => {
    await open(await fixture('A')); await approveWithLogin();
    await sessions();
    const preference = app.getByLabel('Show the entry chooser when no website matches', { exact: true });
    await preference.uncheck();
    await client.getByLabel('Login URL').fill('https://unmatched.invalid/');
    const denied = await command('Read logins', false);
    expect(denied.error).not.toBe('Command timed out');
    await expect(app.getByRole('dialog', { name: 'Select an entry', exact: true })).toHaveCount(0);
    await preference.check();
    await start('Read logins');
    const picker = app.getByRole('dialog', { name: 'Select an entry', exact: true });
    await expect(picker.getByRole('option')).toHaveCount(1);
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click(); await result(false);
    await app.getByRole('region', { name: 'Browser extension sessions', exact: true }).getByRole('checkbox', { name: 'A (1)', exact: true }).click();
    await command('Read logins', false);
    await expect(picker).toHaveCount(0);
});

test('real locked-focus preference suppresses prompting or offers cancelable unlock', async () => {
    await open(await fixture('A')); await approveWithLogin();
    await sessions();
    await app.getByLabel('Ask to unlock when an extension requests a login', { exact: true }).uncheck();
    await back(); await app.locator('#lock').click();
    await expect(app.locator('#password')).toBeVisible();
    const status = await command('Status');
    const denied = await command('Read logins', false);
    expect(denied.attention).toBe(status.attention);
    expect(denied.error).not.toBe('Command timed out');
    await expect(app.getByRole('button', { name: 'Cancel extension request', exact: true })).toHaveCount(0);
    await app.locator('#password').fill(password); await app.locator('#unlock').click();
    await expect(app.locator('.entry-row').first()).toBeVisible();
    await sessions(); await app.getByLabel('Ask to unlock when an extension requests a login', { exact: true }).check();
    await back(); await app.locator('#lock').click(); await expect(app.locator('#password')).toBeVisible();
    await start('Read logins');
    await app.getByRole('button', { name: 'Cancel extension request', exact: true }).click();
    expect((await result(false)).attention).toBeGreaterThan(denied.attention);
});

async function scopedListing(action = 'List entries') {
    await start(action);
    const dialog = app.getByRole('dialog', { name: 'Allow browser extension access', exact: true });
    await dialog.getByRole('checkbox', { name: 'All databases, including ones opened later' }).uncheck();
    await dialog.getByRole('checkbox', { name: 'B (2)', exact: true }).uncheck();
    await dialog.getByRole('checkbox', { name: 'Allow listing and searching entries', exact: true }).check();
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
    const listing = (await result()).value;
    const entries = [...listing.suggested, ...listing.items];
    expect(entries.map((entry: any) => entry.title)).toEqual(['A login']);
    return entries[0].handle as string;
}
async function reopenRecent(name: string, additional = false) {
    if (additional) await activateVaultUtility(app, 'Open another vault');
    await app.locator(`.vault-row[data-vault="${name}"]`).click();
    await app.locator('#password').fill(password); await app.locator('#unlock').click();
    await expect(app.locator('#password')).toHaveCount(0);
}
async function changeTarget(action: 'Connect' | 'Set backend target') {
    // The two URLs share storage and approval records. The new page must
    // wait for ownership while changing the target cancels the old prompt.
    const base = origin + '/changed-target/';
    await context.route(base + '**', async route => {
        const response = await route.fetch({ url: origin + '/' + route.request().url().slice(base.length) });
        await route.fulfill({ response });
    });
    const previous = app;
    app = await context.newPage(); await app.goto(base + 'index.html');
    await expect(app.locator('#root')).toHaveAttribute('data-app-instance', 'secondary');
    await expect(app.locator('#open-file-input')).toHaveCount(0);
    const prompt = previous.getByRole('dialog', { name: 'Select a field', exact: true });
    await expect(prompt).toBeVisible();
    await client.getByLabel('App URL').fill(app.url());
    await start(action);
    await expect(prompt).toHaveCount(0);
    // Closing the source tab must not be what rejects the pending command.
    const pending = action === 'Connect' ? 'get-any-field' : 'backend-other';
    await expect(client.locator(`li[data-action="${pending}"]`).last()).toContainText('"ok":false');
    await app.bringToFront();
    await previous.close();
    await expect(app.locator('#root')).toHaveAttribute('data-app-instance', 'primary');
    await expect(app.locator('#open-file-input')).toBeAttached();
    return (await result()).value;
}
async function stopCommandWorker() {
    const worker = context.serviceWorkers().find(worker => new URL(worker.url()).host === new URL(client.url()).host);
    if (!worker) throw new Error('Missing installed command worker');
    const cdp = await context.newCDPSession(client);
    const versions = new Map<string, { versionId: string; scriptURL: string; runningStatus: string }>();
    cdp.on('ServiceWorker.workerVersionUpdated', event => {
        for (const version of event.versions) versions.set(version.versionId, version);
    });
    await cdp.send('ServiceWorker.enable');
    await expect.poll(() => [...versions.values()].some(version => version.scriptURL === worker.url() && version.runningStatus === 'running')).toBe(true);
    const version = [...versions.values()].find(version => version.scriptURL === worker.url() && version.runningStatus === 'running')!;
    await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId });
    await expect.poll(() => versions.get(version.versionId)?.runningStatus).toBe('stopped');
    await cdp.detach();
}

for (const interruption of ['app reload', 'tab close', 'background restart', 'target navigation', 'target change'] as const) {
    test(`physical ${interruption} rejects a pending command and renews keys without reusing handles or broadening approval`, async () => {
        const a = await fixture('A'), b = await fixture('B');
        await open(a); await open(b, true);
        const original = (await command('Connect')).value;
        const handle = await scopedListing();
        await client.getByLabel('Entry handle', { exact: true }).fill(handle);
        expect((await command('Read entry fields')).value.values.password).toBe('A-password');
        await otherField();
        let fresh: any;
        if (interruption === 'background restart') {
            await stopCommandWorker();
        } else if (interruption === 'app reload') await app.reload();
        else if (interruption === 'tab close') await app.close();
        else if (interruption === 'target navigation') {
            await app.goto(origin + '/index.html');
            await client.getByLabel('App URL').fill(origin + '/index.html');
        } else {
            fresh = await changeTarget('Connect');
        }
        const interrupted = client.locator('li[data-action="get-any-field"]').last();
        await expect(interrupted).toContainText('"ok":false');
        await expect(interrupted).not.toContainText('Command timed out');
        await expect(interrupted).not.toContainText('A-recovery');
        if (interruption === 'tab close') { app = await context.newPage(); await app.goto(origin + '/next.html'); }
        await expect(app.getByRole('dialog', { name: 'Select a field', exact: true })).toHaveCount(0);
        if (!fresh) fresh = (await command('Connect')).value;
        expect(fresh.identity).toBe(original.identity);
        if (interruption === 'background restart') expect(fresh.bootID).not.toBe(original.bootID);
        for (const key of ['clientID', 'publicKey', 'serverKey']) expect(fresh[key]).not.toBe(original[key]);
        if (interruption !== 'background restart') {
            expect((await command('Status')).value.locked).toBe(true);
            const locked = (await command('List entries')).value;
            expect(locked).toMatchObject({ locked: true, items: [], suggested: [] });
            await reopenRecent('A'); await reopenRecent('B', true);
        }
        const replay = await command('Replay old field request', false);
        expect(replay.error).toContain('Client not connected');
        expect(JSON.stringify(replay)).not.toContain('A-password');
        const listed = (await command('List entries')).value;
        const entries = [...listed.suggested, ...listed.items];
        expect(entries.map((entry: any) => entry.title)).toEqual(['A login']);
        await expect(app.getByRole('dialog', { name: 'Allow browser extension access', exact: true })).toHaveCount(0);
        const expired = await command('Read entry fields', false);
        expect(expired.error).toContain('kwx-expired-handle');
        expect(JSON.stringify(expired)).not.toContain('A-password');
        await client.getByLabel('Entry handle', { exact: true }).fill(entries[0].handle);
        expect((await command('Read entry fields')).value.values.password).toBe('A-password');
        const section = await sessions();
        await expect(section.getByRole('checkbox', { name: 'A (1)', exact: true })).toBeChecked();
        await expect(section.getByRole('checkbox', { name: 'B (2)', exact: true })).not.toBeChecked();
    });
}

for (const interruption of ['app reload', 'background restart', 'target change'] as const) {
    test(`production backend ${interruption} rejects the old pending command and reconnects with retained scoped identity`, async () => {
        await open(await fixture('A')); await open(await fixture('B'), true);
        await command('Set backend target');
        const original = (await command('Connect backend')).value;
        const handle = await scopedListing('Backend list');
        await client.getByLabel('Entry handle', { exact: true }).fill(handle);
        expect((await command('Backend fields')).value.password).toBe('A-password');
        await start('Backend other field');
        await app.getByRole('dialog', { name: 'Select an entry', exact: true })
            .getByRole('option').filter({ hasText: 'A login' }).click();
        await expect(app.getByRole('dialog', { name: 'Select a field', exact: true })).toBeVisible();
        if (interruption === 'app reload') await app.reload();
        else if (interruption === 'background restart') await stopCommandWorker();
        else {
            await changeTarget('Set backend target');
        }
        const interrupted = client.locator('li[data-action="backend-other"]').last();
        await expect(interrupted).toContainText('"ok":false');
        await expect(interrupted).not.toContainText('A-recovery');
        await expect(interrupted).not.toContainText('timed out');
        await expect(app.getByRole('dialog', { name: 'Select a field', exact: true })).toHaveCount(0);
        const fresh = (await command('Connect backend')).value;
        expect(fresh.identity).toBe(original.identity);
        if (interruption === 'background restart') expect(fresh.bootID).not.toBe(original.bootID);
        else {
            const status = (await command('Backend status')).value;
            expect(status.locked).toBe(true); expect(status.features).toContain('entries-v1');
            expect((await command('Backend list')).value).toMatchObject({ locked: true, items: [], suggested: [] });
            await reopenRecent('A'); await reopenRecent('B', true);
        }
        const listed = (await command('Backend list')).value;
        const entries = [...listed.suggested, ...listed.items];
        expect(entries.map((entry: any) => entry.title)).toEqual(['A login']);
        await expect(app.getByRole('dialog', { name: 'Allow browser extension access', exact: true })).toHaveCount(0);
        const expired = await command('Backend fields', false);
        expect(expired.error).toContain('kwx-expired-handle');
        expect(JSON.stringify(expired)).not.toContain('A-password');
        expect((await command('Backend status')).value.features).toContain('entries-v1');
        await client.getByLabel('Entry handle', { exact: true }).fill(entries[0].handle);
        expect((await command('Backend fields')).value.password).toBe('A-password');
    });
}

test('a changed identity after actual worker restart cannot inherit the previous scoped approval', async () => {
    await open(await fixture('A')); await open(await fixture('B'), true);
    const original = (await command('Connect')).value;
    await scopedListing(); await otherField();
    await command('Reset identity on next restart');
    await stopCommandWorker();
    await expect(client.locator('li[data-action="get-any-field"]').last()).toContainText('"ok":false');
    await expect(app.getByRole('dialog', { name: 'Select a field', exact: true })).toHaveCount(0);
    const fresh = (await command('Connect')).value;
    expect(fresh.bootID).not.toBe(original.bootID); expect(fresh.identity).not.toBe(original.identity);
    expect((await command('Status')).value.canList).toBe(false);
    await start('List entries');
    const permission = app.getByRole('dialog', { name: 'Allow browser extension access', exact: true });
    await expect(permission).toBeVisible();
    await expect(permission.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await expect(client.getByRole('status', { name: 'Command result' })).toHaveText('Pending');
    await permission.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(JSON.stringify(await result(false))).not.toMatch(/A-password|B-password|A login|B login/);
    expect((await command('Status')).value.canList).toBe(false);
    const handle = await scopedListing();
    await client.getByLabel('Entry handle', { exact: true }).fill(handle);
    expect((await command('Read entry fields')).value.values.password).toBe('A-password');
});

test('a real HMAC finishing after background restart cannot complete the replacement command', async () => {
    await open(await fixture('A')); await approveWithLogin();
    await delayOtp(); await stopCommandWorker();
    const old = client.locator('li[data-action="get-totp-by-url"]').last();
    await expect(old).toContainText('"ok":false');
    await expect(old).not.toContainText(expectedOtp());
    await command('Connect');
    const field = await otherField();
    await app.evaluate(() => (window as any).releaseOtp());
    await expect.poll(() => app.evaluate(() => (window as any).otpCompleted)).toBe(true);
    await expect(field).toBeVisible();
    await expect(client.getByRole('status', { name: 'Command result' })).toHaveText('Pending');
    await field.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(JSON.stringify(await result(false))).not.toContain(expectedOtp());
    await expect(old).not.toContainText(expectedOtp());
    expect((await command('Read OTP')).value.totp).toBe(expectedOtp());
});
