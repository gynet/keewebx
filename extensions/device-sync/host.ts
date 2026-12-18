import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { Storage } from 'storage';
import { getSessionAccess } from 'comp/app/session-access';
import { check, hash } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import type { Snapshot, VaultHost } from '@keewebx/sync/exchange';
import { canSyncVault, createVaultSyncHost, hasSavedVault, readSharedVault, reviewVaultMerge, vaultReadGuard } from 'app/vault-sync-host';
import { blocksVaultReplacement } from 'app/pending-drafts';
import { hasManagementAccess } from './management';
import { openConflictCopies, saved, state, update, type Peer, type VaultState } from './store';
import { scope } from './enrollment';

export function allowed(model: AppModel) {
    return window.isSecureContext && !!window.RTCPeerConnection && !!crypto.subtle &&
        model.settings.canSaveTo && model.settings.canOpen && model.settings.canOpenStorage && model.settings.canOpenSettings && !model.settings.disableOfflineStorage &&
        Storage.cache.enabled && window.top === window;
}
// Pairing is an app action. A locked profile may add a new device, but it
// cannot browse old pairings or disclose anything about its stored vaults.
export function canPairDevice(model: AppModel) {
    return allowed(model) && getSessionAccess(model).state === 'open' &&
        (!model.files.hasOpenFiles() || model.files.some(file => file.active && !file.demo));
}
export function canManageDevices(model: AppModel) {
    return canPairDevice(model) && hasManagementAccess(model);
}
export function eligible(model: AppModel, file: FileModel) {
    return allowed(model) && canSyncVault(model, file);
}
// Only locally created/imported vaults can be offered to another device.
// A received vault stays editable and can sync without becoming a new source.
export function ownsVault(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return !!info && !info.shareSource;
}
export function hasSavedVersion(model: AppModel, file: FileModel) {
    return allowed(model) && hasSavedVault(model, file);
}
export function clean(model: AppModel, file: FileModel) {
    return hasSavedVersion(model, file) && !blocksVaultReplacement(file.id);
}

function grant({ key, secret, grantId, pendingHead, conflictBase }: Peer, resolving: boolean) {
    return ({ peers }: VaultState) => {
        const peer = peers.find(p => p.key === key && p.secret === secret);
        check(peer && peer.grantId === grantId && !peer.paused && !peer.removed &&
            (!resolving || (peer.pending && pendingHead && peer.pendingHead === pendingHead &&
                peer.conflictBase === conflictBase)), 'pair changed');
        return peer;
    };
}

export function vaultAccess(model: AppModel, id: string, current: () => void) {
    return {
        hash, maxBytes, read: () => saved(id),
        current() {
            current();
            check(allowed(model), 'vault changed');
        }
    };
}

export function readSharedCopy(model: AppModel, file: FileModel, current: () => void) {
    return readSharedVault(model, file, vaultAccess(model, file.id, current));
}

export function recoveryGuard(model: AppModel, file: FileModel, current: () => void) {
    return vaultReadGuard(model, file, vaultAccess(model, file.id, current));
}

type DeviceVaultHost = VaultHost & {
    reviewFirstSync(): Promise<string>;
    keepLocal(expected: string): Promise<void>;
    onVaultSaved(callback: () => void): () => void;
};

// Only this adapter understands pairings, consent, staged branches and receipts.
export function vaultHost(model: AppModel, file: FileModel, pair: Peer, current: () => void, resolving = false): DeviceVaultHost {
    const id = file.id, find = grant(pair, resolving);
    // A newer pending branch can arrive without changing the saved vault.
    let observed: Pick<Peer, 'head' | 'pendingHead' | 'conflictBase'> | undefined;
    function forWrite(record: VaultState) {
        const peer = find(record);
        check(observed && observed.head === peer.head && observed.pendingHead === peer.pendingHead &&
            observed.conflictBase === peer.conflictBase, 'stale branch');
        return peer;
    }
    const vault = createVaultSyncHost(model, file, {
        ...vaultAccess(model, id, current),
        commit(expected, next, validate) {
            return update(id, record => {
                validate();
                const peer = forWrite(record);
                if (resolving) peer.resolved = { head: next.head, replaces: peer.pendingHead! };
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
            }, expected, next.bytes, validate);
        }
    });
    async function activePeer() {
        vault.assertCurrent();
        const peer = find(await state(id));
        vault.assertCurrent();
        return peer;
    }
    async function read() {
        await activePeer();
        const { bytes, head } = await vault.getEncryptedSnapshot();
        const peer = await activePeer();
        observed = { head: peer.head, pendingHead: peer.pendingHead, conflictBase: peer.conflictBase };
        return { bytes, head, base: peer.head || '', pending: peer.pendingHead,
            replaces: peer.resolved?.head === head ? peer.resolved.replaces : undefined };
    }
    function change(head: string, edit: (peer: Peer, record: VaultState, bytes: ArrayBuffer) => void) {
        return vault.updateMetadata(head, (bytes, validate) => update(id, record => {
            validate();
            edit(forWrite(record), record, bytes);
        }, bytes, undefined, validate));
    }
    function stage(local: Snapshot, remote: { bytes: ArrayBuffer; head: string }, sharedBase: boolean) {
        return vault.updateMetadata(local.head, async (bytes, validate) => {
            const vaultId = await scope(file);
            const copies = await openConflictCopies(id, vaultId, validate);
            await copies.stage({ bytes, head: local.head }, remote, (record, incoming) => {
                const peer = forWrite(record);
                check(!peer.scope || peer.scope === vaultId, 'wrong vault');
                // Older installations may have a pending copy but no archive.
                if (peer.pending && peer.pendingHead !== incoming.head) record.previous = peer.pending;
                peer.pending = incoming.bytes;
                peer.pendingHead = incoming.head;
                peer.conflictBase = sharedBase ? local.base : undefined;
                delete peer.resolved;
            });
        });
    }
    async function install({ head, base }: Snapshot, bytes: ArrayBuffer): Promise<Snapshot> {
        const installed = await vault.applySnapshot(head, bytes);
        if (observed) {
            delete observed.pendingHead;
            delete observed.conflictBase;
        }
        return { ...installed, base };
    }
    async function firstSync(expected?: string) {
        check(resolving, 'stale review');
        const peer = await activePeer();
        check(!peer.head && !peer.confirmed && !peer.conflictBase && !peer.base, 'has baseline');
        const { pending, pendingHead } = peer;
        observed = { pendingHead };
        const { head } = await vault.getEncryptedSnapshot();
        check((expected === undefined || head === expected) && pending && pendingHead && head !== pendingHead, 'stale review');
        const result = await vault.mergeSnapshots(head, pending);
        check(result.kind === 'review' && result.head === pendingHead, 'stale review');
        return { head, incoming: pendingHead, bytes: result.bytes };
    }
    return {
        read, install, onVaultSaved: vault.onVaultSaved,
        async stage(local, bytes, sharedBase) {
            await stage(local, await vault.verifySnapshot(bytes), sharedBase);
        },
        async equivalent(local, bytes) {
            const result = await vault.mergeSnapshots(local.head, bytes);
            await activePeer();
            return result.kind === 'equal';
        },
        async reviewFirstSync() {
            const { head } = await firstSync();
            await activePeer();
            return head;
        },
        async keepLocal(expected) {
            const { bytes, incoming } = await firstSync(expected);
            await change(expected, (peer, record) => {
                check(!peer.head && !peer.confirmed && !peer.conflictBase && !peer.base, 'has baseline');
                record.previous = bytes;
                peer.resolved = { head: expected, replaces: incoming };
                delete peer.pending;
                delete peer.pendingHead;
            });
        },
        async reconcile(local, bytes, sharedBase) {
            const peer = await activePeer();
            const base = sharedBase && peer.base && await hash(peer.base) === local.base ? peer.base : undefined;
            const result = await vault.mergeSnapshots(local.head, bytes, base);
            if (result.kind === 'equal' || result.kind === 'current') {
                await activePeer();
                return local;
            }
            if (result.kind === 'merged') return install(local, result.bytes);
            await stage(local, result, sharedBase);
            return undefined;
        },
        async confirm({ head }) {
            await change(head, (peer, _record, bytes) => {
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
                delete peer.resolved;
                peer.head = head;
                peer.base = bytes;
                delete peer.awaitingConsent;
                peer.confirmed = Date.now();
            });
        }
    };
}

/** Rebuild choices from local storage for the unlocked conflict dialog. */
export async function reviewPlan(model: AppModel, file: FileModel, peer: Peer, { base, head }: Snapshot,
    current: () => void, picks: ('local' | 'remote')[] = []) {
    const incoming = peer.pendingHead;
    check(peer.base && peer.pending && incoming && peer.conflictBase === base, 'missing baseline');
    const id = file.id, find = grant(peer, true);
    return reviewVaultMerge(model, file, vaultAccess(model, id, current), head, picks, async () => {
        const stored = find(await state(id));
        check(stored.base && stored.pending && stored.head === base && stored.conflictBase === base, 'stale review');
        return { base: { bytes: stored.base, head: base }, pending: { bytes: stored.pending, head: incoming } };
    });
}
