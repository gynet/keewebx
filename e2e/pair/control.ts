import { expect, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { checkSaved, editEntry, openSavedEditor, simulateOffline, type EditorStorage } from '../core/queue-editor';
import { pendingTasks } from '../core/queue-restart';
import { activateVaultUtility } from '../core/vault-utilities';

// Start in the sole Tasks editor. A normal save in a second vault, targeting
// the same destination, should be independent of actions on the first vault.
export async function addQueuedControl(page: Page, { other, target: primary, password }: EditorStorage & { password: string }) {
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Control');
    db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Control entry');
    await activateVaultUtility(page, 'Open another vault');
    await page.locator('#open-file-input').setInputFiles({
        name: 'Control.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save())
    });
    await openSavedEditor(page, password, 'Control entry');
    const target = await other.evaluate(async ({ primary, root }) => {
        const { open, vaultScope, nonce } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const ids = (await cache.keys()).filter((key): key is string =>
                typeof key === 'string' && key !== primary.id);
            if (ids.length !== 1) throw Error('expected one additional file');
            const destination = { peer: primary.peer, vaultId: await vaultScope(root), grantId: nonce() };
            await cache.authorizeStorage([destination], ids[0]);
            return { id: ids[0], ...destination };
        } finally { cache.db.close(); }
    }, { primary, root: db.getDefaultGroup().uuid.id });
    expect(target.vaultId).not.toBe(primary.vaultId);
    const control = { other, target, password };
    await editEntry(page, 'Control entry', 'Control queued');
    await expect.poll(() => pendingTasks(control)).toHaveLength(1);
    const saved = await checkSaved(control, 'Control queued', 1);
    expect(saved.tasks).toEqual([saved.id]);
    return { ...control, saved };
}

// Opening the control vault changes the most recent selection.
export async function resumePrimary(page: Page, { password }: { password: string }, title: string) {
    await simulateOffline(page);
    await page.bringToFront();
    await page.goto('/next.html');
    await page.locator('.vault-row[data-vault="Tasks"]').click();
    await openSavedEditor(page, password, title);
}
