// One SQLite operation per process for the browser trial's synthetic vault.
// Only the caller reads stdout. Never log input, snapshots or storage paths.
import type { VaultRevision } from '@keewebx/sync/revision';
import { initStore, openReceiverStore, storeStatus, storeVaultHistory } from '../src/store';

async function run(directory: string, command: string) {
    if (command === 'init') {
        initStore(directory);
        return null;
    }
    if (command === 'status') return storeStatus(directory);
    if (command !== 'history' && command !== 'read' && command !== 'put') throw Error('unknown operation');
    const input = JSON.parse(await Bun.stdin.text());
    if (command === 'history') return storeVaultHistory(directory, input.vaultId);

    const store = openReceiverStore(directory);
    try {
        if (command === 'read') {
            const snapshot = await store.read(input.vaultId, input.revisionId);
            return snapshot ? { revision: snapshot.revision, bytes: [...new Uint8Array(snapshot.bytes)] } : null;
        }
        const { revision, bytes }: { revision: VaultRevision; bytes: number[] } = input;
        if (!Array.isArray(bytes) || !bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
            throw Error('invalid snapshot bytes');
        }
        await store.putIfAbsent({ revision, bytes: Uint8Array.from(bytes).buffer }, () => {});
        return null;
    } finally { store.close(); }
}

try {
    const [directory, command] = process.argv.slice(2);
    process.stdout.write(JSON.stringify(await run(directory, command)));
} catch {
    console.error('Browser inbox operation failed');
    process.exitCode = 1;
}
