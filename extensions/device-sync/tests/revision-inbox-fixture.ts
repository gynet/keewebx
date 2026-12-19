// A headless browser provides the same discovery and data channels as the
// editor. Only local disk operations cross the process boundary to SQLite.
import { vaultMembership, type SignedMembership } from '@keewebx/mesh';
import { rtcDiagnostics, trystero } from '@keewebx/p2p/browser';
import type { RevisionStore, VaultRevision } from '@keewebx/sync/revision';
import { serveRevisionBatches } from '@keewebx/sync/revision-transfer';
import { defaultNetwork } from '../services';
import { revisionTest } from './revision-storage-fixture';
import { revisionTransfer } from './revision-transfer-fixture';

export interface Stored {
    revision: VaultRevision;
    bytes: number[];
}

declare global {
    interface Window {
        readSnapshot(vaultId: string, revisionId: string): Promise<Stored | null>;
        saveSnapshot(snapshot: Stored): Promise<void>;
    }
}

async function localDevice() {
    const cache = await revisionTest.open();
    try { return await revisionTransfer.device(cache); }
    finally { cache.db.close(); }
}

async function prepare(owner: string, vaultId: string) {
    const { secret } = await revisionTransfer.initialize({ empty: true });
    const proof = await vaultMembership(vaultId, owner, null).prove(await localDevice());
    return { ...proof, secret };
}

let state: 'idle' | 'listening' | 'interrupted' | 'failed' = 'idle';
let opened = 0, closed = 0;

function progress() {
    const { discovery, route, failure } = rtcDiagnostics.snapshot();
    return { state, opened, closed, discovery, route, failure };
}

async function start(list: SignedMembership, secret: string, interrupt: boolean) {
    const identity = await localDevice();
    const { vaultId, ownerKey } = list;
    const membership = await vaultMembership(vaultId, ownerKey, null).accept(list);
    const digest = membership.checkpoint.digest;
    const controller = new AbortController();
    const current = () => {
        membership.guard(ownerKey)('submit');
        membership.guard(identity.publicKey)('storage-only');
    };
    current();
    state = 'listening';
    function openBatch(): RevisionStore & { close(): void } {
        opened++;
        return {
            async read(id, revisionId) {
                const row = await window.readSnapshot(id, revisionId);
                if (row) return { revision: row.revision, bytes: Uint8Array.from(row.bytes).buffer };
            },
            async putIfAbsent({ revision, bytes }, guard) {
                guard();
                await window.saveSnapshot({ revision, bytes: [...new Uint8Array(bytes)] });
                // Terminate only after a real commit, before the sender can receive a receipt.
                if (interrupt) controller.abort();
            },
            async list() { throw Error('unexpected list'); },
            close() { closed++; }
        };
    }
    void serveRevisionBatches({
        transport: trystero, network: defaultNetwork(), signal: controller.signal,
        identity, vaultId, peer: { key: ownerKey, secret },
        grant: (id, peer) => id === vaultId && peer === ownerKey ? digest : undefined,
        membership: { digest, async current() { current(); } }
    }, openBatch).catch(() => { state = controller.signal.aborted ? 'interrupted' : 'failed'; });
}

export const revisionInbox = { prepare, start, progress, state: () => state };
Object.assign(window, { revisionInbox });
