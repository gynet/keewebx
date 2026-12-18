// Run only as an isolated child. Stop after SQLite stages the insert, before COMMIT.
import './spill-pages';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import { openStore } from '../src';

const store = openStore(process.argv[2]);
const author = await identity(await generateIdentity());
const bytes = new ArrayBuffer(8 * 1024 * 1024);
const revision = await signRevision(author, { vaultId: nonce(), parents: [], timestamp: 1 }, bytes);
await store.putIfAbsent({ revision, bytes }, () => {
    process.kill(process.pid, 'SIGKILL');
});
throw Error('writer survived the simulated interruption');
