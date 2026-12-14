import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { Kdbx } from 'kdbxweb';
import { Storage } from 'storage';
import { getSessionAccess } from 'comp/app/session-access';
import { check, hash } from 'comp/device-sync/identity';
import { mergePlan } from 'comp/app/vault-merge';
import { maxBytes } from 'comp/device-sync/transport';
import type { Snapshot, VaultHost } from 'comp/device-sync/exchange';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { beginPendingOperation } from '../../../pending-operations';
import { blocksVaultReplacement } from '../../../pending-drafts';
import { saved, state, update, Peer } from './store';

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
    return canPairDevice(model) && (model.files.hasOpenFiles() || !model.fileInfos.length);
}
export function eligible(model: AppModel, file: FileModel) {
    return allowed(model) && file.active && !(file as FileModel & { readOnly?: boolean }).readOnly && !file.demo && !file.storage && !file.chalResp &&
        model.files.get(file.id) === file && getSessionAccess(model).state === 'open';
}
// Only locally created/imported vaults can be offered to another device.
// A received vault stays editable and can sync without becoming a new source.
export function ownsVault(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return !!info && !info.shareSource;
}
export function hasSavedVersion(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return eligible(model, file) && !!info && !info.storage && !info.cacheInvalid && !file.created && !file.dirty &&
        !file.modified && !file.syncing && !file.syncError;
}
export function clean(model: AppModel, file: FileModel) {
    return hasSavedVersion(model, file) && !blocksVaultReplacement(file.id);
}

// The only layer with access to the unlocked database. Stage and re-open changes
// in isolation. The compare-and-swap also keeps the previous encrypted file.
export function vaultHost(model: AppModel, file: FileModel, pair: Peer, current: () => void, resolving = false): VaultHost & { keepLocal(expected: string): Promise<void> } {
    const id = file.id, epoch = getSessionAccess(model).epoch;
    let database = file.db, seq = file.editSeq;
    const credentials = database.credentials, version = credentialChangeVersion(credentials);
    const root = database.getDefaultGroup().uuid.id;
    function guard() {
        current();
        check(getSessionAccess(model).isCurrent(epoch) && clean(model, file) && file.id === id &&
            file.db === database && file.editSeq === seq && database.credentials === credentials &&
            credentialChangeVersion(credentials) === version, 'vault changed');
    }
    function find(peers: Peer[]) {
        const peer = peers.find(p => p.key === pair.key && p.secret === pair.secret);
        check(peer && !peer.paused && (!resolving || (peer.pending && peer.pendingHead === pair.pendingHead)), 'pair changed');
        return peer;
    }
    async function open(bytes: ArrayBuffer) {
        guard();
        check(bytes.byteLength <= maxBytes, 'size');
        const db = await Kdbx.load(bytes.slice(0), database.credentials);
        guard();
        check(db.getDefaultGroup().uuid.id === root, 'vault mismatch');
        return db;
    }
    async function read() {
        guard();
        const bytes = await saved(id);
        const head = await hash(bytes);
        const peer = find((await state(id)).peers);
        guard();
        return { bytes, head, base: peer.head || '', pending: peer.pendingHead,
            replaces: peer.resolved?.head === head ? peer.resolved.replaces : undefined };
    }
    async function stage(local: Snapshot, bytes: ArrayBuffer, sharedBase: boolean) {
        await open(bytes);
        const pendingHead = await hash(bytes);
        await update(id, record => {
            guard();
            const peer = find(record.peers);
            if (peer.pending && peer.pendingHead !== pendingHead) record.previous = peer.pending;
            peer.pending = bytes;
            peer.pendingHead = pendingHead;
            peer.conflictBase = sharedBase ? local.base : undefined;
        }, local.bytes);
    }
    async function install(local: Snapshot, bytes: ArrayBuffer): Promise<Snapshot> {
        const candidate = await open(bytes);
        const head = await hash(bytes);
        guard();
        const finish = beginPendingOperation(model, id);
        try {
            await update(id, record => {
                guard();
                const peer = find(record.peers);
                if (resolving) peer.resolved = { head, replaces: peer.pendingHead! };
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
            }, local.bytes, bytes, guard);
            // An intervening lock or draft must never be replaced in the live editor.
            guard();
            file.db = database = candidate;
            file.set({ editSeq: ++seq, syncDate: new Date() });
            file.setOpenFile({ passwordLength: file.passwordLength });
            file.reload();
            const info = model.fileInfos.get(id)!;
            info.set({ editState: file.getLocalEditState(), syncDate: file.syncDate });
            model.fileInfos.save();
            check(await hash(await saved(id)) === head, 'readback');
            guard();
        } finally { finish(); }
        return { bytes, head, base: local.base };
    }
    return {
        read, install, stage,
        async equivalent(local, bytes) {
            return mergePlan(undefined, await open(local.bytes), await open(bytes)) === 'equal';
        },
        async keepLocal(expected) {
            const local = await read();
            const pending = pair.pending, incoming = pair.pendingHead;
            check(resolving && local.head === expected && pending && incoming &&
                local.pending === incoming && await hash(pending) === incoming, 'stale review');
            // Only an explicitly reviewed, independently verified branch may
            // replace a peer's matching pending head. A later edit invalidates it.
            await open(local.bytes);
            await open(pending);
            await update(id, record => {
                guard();
                const peer = find(record.peers);
                check(!peer.head && !peer.confirmed && !peer.conflictBase && !peer.base, 'has baseline');
                record.previous = pending;
                peer.resolved = { head: local.head, replaces: incoming };
                delete peer.pending;
                delete peer.pendingHead;
            }, local.bytes, undefined, guard);
        },
        async reconcile(local, bytes, sharedBase) {
            const peer = find((await state(id)).peers);
            const here = await open(local.bytes);
            const there = await open(bytes);
            const base = sharedBase && peer.base && await hash(peer.base) === local.base ? await open(peer.base) : undefined;
            const plan = mergePlan(base, here, there);
            if (plan === 'equal') return local;
            if (typeof plan === 'object' && !plan.conflicts.length) {
                plan.apply();
                const merged = await here.save();
                if (plan.verify(await open(merged))) return install(local, merged);
            }
            await stage(local, bytes, sharedBase);
            return undefined;
        },
        async confirm(local) {
            guard();
            await update(id, record => {
                guard();
                const peer = find(record.peers);
                delete peer.pending;
                delete peer.pendingHead;
                delete peer.conflictBase;
                delete peer.resolved;
                peer.head = local.head;
                peer.base = local.bytes;
                delete peer.awaitingConsent;
                peer.confirmed = Date.now();
            }, local.bytes);
        }
    };
}

/** Rebuild choices from the current encrypted files, never from network-provided labels. */
export async function reviewPlan(file: FileModel, peer: Peer, local: Snapshot, picks: ('local' | 'remote')[] = []) {
    check(peer.base && peer.pending && peer.conflictBase === local.base && await hash(peer.base) === local.base &&
        await hash(peer.pending) === peer.pendingHead, 'missing baseline');
    const credentials = file.db.credentials;
    const load = (bytes: ArrayBuffer) => Kdbx.load(bytes.slice(0), credentials);
    const here = await load(local.bytes);
    const plan = mergePlan(await load(peer.base), here, await load(peer.pending), picks);
    check(typeof plan === 'object', 'manual recovery');
    return {
        conflicts: plan.conflicts,
        async apply() {
            plan.apply();
            const merged = await here.save();
            check(plan.verify(await load(merged)), 'merge verification');
            return merged;
        }
    };
}
