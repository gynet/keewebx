import { expect, test, type Page } from '@playwright/test';
import { checkSaved, editEntry, offlineEditor, openSyncPanel, reopen, stopControls } from './queue-editor';

test.use({ serviceWorkers: 'block' });

// Two authors can record the very same file independently. They share
// one payload, but a merge still has to resolve two distinct parents.
async function matchingBranches(page: Page) {
    const editor = await offlineEditor(page);
    await reopen(page, editor.password, 'Travel');
    await editEntry(page, 'Travel', 'Common version');
    await expect(page.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
    const base = await checkSaved(editor, 'Common version', 1);
    await editEntry(page, 'Common version', 'Same edit');
    await expect(page.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
    const local = await checkSaved(editor, 'Same edit', 2);
    function addSibling() {
        return editor.other.evaluate(async ({ target: { id, vaultId }, parent, data }) => {
            const { open, signer, signRevision, allow } = window.revisionTest;
            const bytes = Uint8Array.from(data).buffer;
            const revision = await signRevision(await signer(), { vaultId, parents: [parent], timestamp: 1 }, bytes);
            const cache = await open('FilesCache');
            try {
                await cache.stores(id, vaultId).snapshots.putIfAbsent({ revision, bytes }, allow);
                return revision.revisionId;
            } finally { cache.db.close(); }
        }, { target: editor.target, parent: base.id, data: local.primary });
    }
    const sibling = await addSibling();
    const { panel } = stopControls(page);
    await openSyncPanel(page);
    await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
    await panel.getByRole('button', { name: 'Review branches' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Both branches can be merged without choosing individual fields.');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    const save = dialog.getByRole('button', { name: 'Save merged version' });
    await expect(save).toBeEnabled();
    return { editor, local, base, sibling, addSibling, dialog, save, panel };
}

test('identical branches converge once without serializing a new file or losing the parentage', { tag: '@queue-smoke' }, async ({ page }) => {
    test.slow();
    const { editor, local, base, sibling, dialog, save, panel } = await matchingBranches(page);
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toContainText('Complete branches · 1');
    await expect(panel).toContainText('Queued uploads · 3');
    await reopen(page, editor.password, 'Same edit');
    const result = await checkSaved(editor, 'Same edit', 4);
    expect(result.primary).toEqual(local.primary);
    expect(result.parents).toEqual([local.id, sibling].sort());
    expect(result.tasks).toEqual([base.id, local.id, result.id].sort());
    await openSyncPanel(page);
    await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
    await expect(panel).toContainText('Complete branches · 1');
    await expect(panel.getByRole('button', { name: 'Review branches' })).toHaveCount(0);
});

test('a late third head prevents the open dialog from applying an obsolete two-way merge', async ({ page }) => {
    test.slow();
    const { editor, addSibling, dialog, save, panel } = await matchingBranches(page);
    await addSibling();
    await expect(panel).toContainText('Complete branches · 3');
    await save.click();
    await expect(dialog.getByRole('alert')).toContainText('Could not apply the reviewed version.');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByRole('button', { name: 'Review branches' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: /Download branch/ })).toHaveCount(3);
    await expect(panel).toContainText('Queued uploads · 2');
    await expect(panel).toContainText('Saved versions · 4');
    await reopen(page, editor.password, 'Same edit');
});
