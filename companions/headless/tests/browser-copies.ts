// Bun child for the offline browser test. Only synthetic immutable
// snapshots cross the process boundary, never the editor's queue or state.
import type { VaultRevision } from '@keewebx/sync/revision';
import { openStore } from '../src';

interface StoredCopy {
    revision: VaultRevision;
    history: number[];
}

const [action, directory, vaultId] = process.argv.slice(2);
const store = openStore(directory);
try {
    if (action === 'stage') {
        const copies: StoredCopy[] = JSON.parse(await Bun.stdin.text());
        for (const { revision, history } of copies) {
            if (revision.vaultId !== vaultId) throw Error('unexpected vault');
            await store.putIfAbsent({ revision, bytes: Uint8Array.from(history).buffer }, () => {});
        }
    } else if (action === 'read') {
        const copies: StoredCopy[] = [];
        for (const { revisionId } of await store.list(vaultId)) {
            const snapshot = await store.read(vaultId, revisionId);
            if (!snapshot) throw Error('missing version');
            copies.push({ revision: snapshot.revision, history: [...new Uint8Array(snapshot.bytes)] });
        }
        console.log(JSON.stringify(copies));
    } else throw Error('unknown test operation');
} finally { store.close(); }
