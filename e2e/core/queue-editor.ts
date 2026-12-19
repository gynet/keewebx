import { expect, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility, openStartAutoSave } from './vault-utilities';

export async function openSyncPanel(page: Page) {
    await activateVaultUtility(page, 'Extensions');
    await page.getByRole('button', { name: 'Mesh', exact: true }).filter({ visible: true }).click();
    return page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
}

interface InitialCopy {
    title: string;
    bytes: number[];
}

export async function openSettings(page: Page, initial?: InitialCopy) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const password = 'disposable fixture';
    const credentials = new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
    const db = initial ? await kdbx.Kdbx.load(Uint8Array.from(initial.bytes).buffer, credentials) :
        kdbx.Kdbx.create(credentials, 'Tasks');
    if (!initial) db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Travel');
    const buffer = initial ? Buffer.from(initial.bytes) : Buffer.from(await db.save());
    await page.goto('/next.html');
    await page.locator('#open-file-input').setInputFiles({
        name: 'Tasks.kdbx', mimeType: 'application/octet-stream', buffer
    });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').filter({ hasText: initial?.title ?? 'Travel' })).toBeVisible();
    const enabled = await openSyncPanel(page);
    const vault = page.locator('.device-sync__vault').filter({ hasText: 'Tasks' });
    await expect(vault).toContainText('Browser storage');
    await expect(enabled).not.toBeChecked();

    return { db, vault, password, enabled };
}

export function testReceiver(page: Page) {
    return page.evaluateHandle(() => window.revisionTest.signer());
}

type Receiver = Awaited<ReturnType<typeof testReceiver>>;

async function selectStorage(other: Page, db: kdbx.Kdbx, peer: string) {
    const target = await other.evaluate(async ({ peer, root }) => {
        const { open, vaultScope, nonce } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
            if (ids.length !== 1) throw Error('expected one synthetic file');
            const destination = { peer, vaultId: await vaultScope(root), grantId: nonce() };
            await cache.authorizeStorage([destination], ids[0]);
            return { id: ids[0], ...destination };
        } finally {
            cache.db.close();
        }
    }, { peer, root: db.getDefaultGroup().uuid.id });
    return target;
}

export async function reopen(page: Page, password: string, title: string) {
    await page.reload();
    await openSavedEditor(page, password, title);
}

export async function openSavedEditor(page: Page, password: string, title: string) {
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.entry-row').filter({ hasText: title })).toBeVisible();
}

export async function editEntry(page: Page, title: string, next: string) {
    await page.locator('.entry-row').filter({ hasText: title }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill(next);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
}

export function simulateOffline(page: Page) {
    return page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false, configurable: true }));
}

// Restore the browser's own connectivity reading for this document.
// Only the app's normal online handler can decide which tasks to resume.
export function goOnline(page: Page) {
    return page.evaluate(() => {
        if (navigator.onLine) throw Error('expected a simulated offline page');
        Reflect.deleteProperty(navigator, 'onLine');
        if (!navigator.onLine) throw Error('browser did not resume');
        window.dispatchEvent(new Event('online'));
    });
}

interface EditorOptions {
    autoSave?: boolean;
    initial?: InitialCopy;
    receiver?: Receiver;
}

async function prepareEditor(page: Page, options: EditorOptions) {
    await simulateOffline(page);
    if (options.autoSave === false) {
        await page.goto('/next.html');
        await (await openStartAutoSave(page)).selectOption('0');
    }
    const { db, password, enabled } = await openSettings(page, options.initial);
    // Only the synthetic profile has this destination. There is no delivery endpoint.
    const other = await page.context().newPage();
    await revisionFixture('storage', new URL(page.url()).origin)(other);
    return {
        other,
        async select(peer: string) {
            const target = await selectStorage(other, db, peer);
            await page.bringToFront();
            await enabled.check();
            return { other, target, password, enabled };
        }
    };
}

export async function offlineEditor(page: Page, options: EditorOptions = {}) {
    const editor = await prepareEditor(page, options);
    const receiver = options.receiver ?? await testReceiver(editor.other);
    return { ...await editor.select(await receiver.evaluate(reader => reader.publicKey)), receiver };
}

export async function remoteEditor(page: Page, peer: string, initial?: InitialCopy) {
    return (await prepareEditor(page, { initial })).select(peer);
}

export type OfflineEditor = Awaited<ReturnType<typeof offlineEditor>>;
export type EditorStorage = Pick<OfflineEditor, 'other' | 'target'>;

export async function checkSaved({ other, target, password }: EditorStorage & Pick<OfflineEditor, 'password'>,
    title: string, count: number) {
    const data = await other.evaluate(async ({ id, vaultId, peer }) => {
        const { open, revisionGraph } = window.revisionTest;
        const cache = await open('FilesCache');
        const { snapshots, queue } = cache.stores(id, vaultId);
        const graph = await revisionGraph(vaultId, await snapshots.list(vaultId));
        const [current] = await cache.values(IDBKeyRange.only(id));
        if (!(current instanceof ArrayBuffer) || graph.heads.length !== 1) throw Error('expected one saved version');
        const head = await snapshots.read(vaultId, graph.heads[0]);
        if (!head) throw Error('missing saved revision');
        const pending = await queue.list(vaultId, peer);
        cache.db.close();
        return {
            id: head.revision.revisionId, revision: head.revision, parents: head.revision.parents, count: graph.revisions.length,
            missing: graph.missing, tasks: pending.map(row => row.revisionId).sort(),
            primary: [...new Uint8Array(current)], history: [...new Uint8Array(head.bytes)]
        };
    }, target);
    expect(data.count).toBe(count);
    expect(data.missing).toEqual([]);
    expect(data.primary).toEqual(data.history);
    const opened = await kdbx.Kdbx.load(Uint8Array.from(data.history).buffer,
        new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
    expect(opened.getDefaultGroup().entries[0].fields.get('Title')).toBe(title);
    return data;
}

export async function addInvalidQueueRow(app: OfflineEditor) {
    await app.other.evaluate(async ({ id, vaultId, peer }) => {
        const { open, fileRecords, nonce } = window.revisionTest;
        const source = await open('FilesCache');
        try {
            const [task] = await source.stores(id, vaultId).queue.list(vaultId, peer);
            if (!task) throw Error('missing queued edit');
            const queue = fileRecords(id, 'revisions', vaultId, 'queue');
            await source.edit(store => store.add(task, queue.key(peer, nonce())));
        } finally { source.db.close(); }
    }, app.target);
}

export async function historyRows({ other, target }: EditorStorage) {
    return other.evaluate(async ({ id, vaultId }) => {
        const { open, fileRecords } = window.revisionTest;
        const source = await open('FilesCache');
        const records = fileRecords(id, 'revisions', vaultId);
        try {
            return {
                queued: (await source.keys(records.range('queue'))).length,
                receipts: (await source.keys(records.range('stored'))).length,
                snapshots: (await source.keys(records.range('metadata'))).length
            };
        } finally {
            source.db.close();
        }
    }, target);
}

export function stopControls(page: Page) {
    const panel = page.locator('.device-sync__vault').filter({ hasText: 'Tasks' });
    const stop = panel.getByRole('button', { name: 'Stop syncing this vault', exact: true });
    async function stopSync(accept: boolean) {
        const [message] = await Promise.all([
            page.waitForEvent('dialog').then(async dialog => {
                const message = dialog.message();
                if (accept) await dialog.accept();
                else await dialog.dismiss();
                return message;
            }),
            stop.click()
        ]);
        expect(message).toContain('Stop syncing Tasks');
        expect(message).toContain('cancels queued uploads');
        expect(message).toContain('Saved files, version history and device pairings are kept');
    }
    return { panel, stop, stopSync };
}

export async function removeFromSyncPanel(page: Page) {
    await page.getByRole('button', { name: 'Back to vault', exact: true }).click();
    await activateVaultUtility(page, 'Lock');
    await expect(page.locator('#password')).toBeVisible();
    const remove = page.getByRole('button', { name: 'Remove Tasks.kdbx from this browser', exact: true });
    await page.locator('.vault-row-wrap').hover();
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    await expect(page.locator('.vault-row')).toHaveCount(0);
    await expect(page.locator('#open-file-error')).toHaveCount(0);
}

export async function expectRemoved({ other, target }: EditorStorage) {
    const stored = await other.evaluate(async id => {
        const { open, fileRecords, vaultStateKey } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            return {
                primary: await cache.keys(IDBKeyRange.only(id)),
                state: await cache.keys(IDBKeyRange.only(vaultStateKey(id))),
                related: await cache.keys(fileRecords(id).range()),
                recent: JSON.parse(localStorage.fileInfo)
            };
        } finally { cache.db.close(); }
    }, target.id);
    expect(stored).toEqual({ primary: [], state: [], related: [], recent: [] });
}
