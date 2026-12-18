import type { Page } from '@playwright/test';
import type { EditorStorage } from '../core/queue-editor';

// The storage fixture keeps one inbox per file. Rebuild its catalog from
// durable rows, without using either editor's pre-delivery bytes or metadata.
export async function readInboxes(storage: Page, ...sources: Pick<EditorStorage, 'target'>[]) {
    return storage.evaluate(async targets => {
        const cache = await window.revisionTest.open('offline-copy');
        const copies = [];
        try {
            for (const { id, vaultId } of targets) {
                // An untouched destination has no file row until its first lookup.
                if (!(await cache.keys(IDBKeyRange.only(id))).length) continue;
                const { snapshots } = cache.stores(id, vaultId);
                for (const { revisionId } of await snapshots.list(vaultId)) {
                    const copy = await snapshots.read(vaultId, revisionId);
                    if (!copy) throw Error('Missing delivered branch');
                    copies.push({ revision: copy.revision, history: [...new Uint8Array(copy.bytes)] });
                }
            }
            return copies;
        } finally { cache.db.close(); }
    }, sources.map(({ target }) => target));
}
