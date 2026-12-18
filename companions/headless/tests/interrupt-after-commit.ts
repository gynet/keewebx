// Isolated Bun child. The parent must recover using only the on-disk store.
import type { VaultRevision } from '@keewebx/sync/revision';
import { openStore } from '../src';

const [directory, vaultId, revisionId] = process.argv.slice(2);
const { revision, history }: { revision: VaultRevision; history: number[] } = JSON.parse(await Bun.stdin.text());
if (revision.vaultId !== vaultId || revision.revisionId !== revisionId) throw Error('Unexpected delivery');
const store = openStore(directory);
await store.putIfAbsent({ revision, bytes: Uint8Array.from(history).buffer }, () => {});
// No graceful close and no reply. This must occur after the transaction commits.
process.kill(process.pid, 'SIGKILL');
throw Error('Storage process survived interruption');
