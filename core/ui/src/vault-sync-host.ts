import { Kdbx } from 'kdbxweb';
import { matchesLocalSaveSource, rememberLocalSave, type LocalSaveSource } from 'hooks/local-save';
import { getSessionAccess } from 'comp/app/session-access';
import { mergePlan } from 'comp/app/vault-merge';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { blocksVaultReplacement } from './pending-drafts';
import { beginPendingOperation } from './pending-operations';

type EncryptedSnapshot = { bytes: ArrayBuffer; head: string };
type Guard = () => void;

interface VaultSyncAccess {
    current: Guard;
    maxBytes: number;
    hash(bytes: ArrayBuffer): Promise<string>;
    read(): Promise<ArrayBuffer>;
}

interface VaultSyncStorage extends VaultSyncAccess {
    // Compare exact bytes and retain the previous file in the same transaction.
    // Validate again before the transaction can no longer be aborted.
    commit(expected: ArrayBuffer, next: EncryptedSnapshot, validate: Guard): Promise<void>;
}

function check(value: unknown, message: string): asserts value {
    if (!value) throw Error(message);
}

// Expose the stable root only to the trusted local adapter. On the wire the
// offer ID is derived separately for each pairing.
export function vaultRoot(file: FileModel) {
    return file.db.getDefaultGroup().uuid.id;
}

export function isWritableLocalVault(model: AppModel, file: FileModel, source: LocalSaveSource = 'browser') {
    return file.active && !(file as FileModel & { readOnly?: boolean }).readOnly &&
        !file.demo && matchesLocalSaveSource(file, source) && !file.chalResp && model.files.get(file.id) === file;
}

export function canSyncVault(model: AppModel, file: FileModel) {
    return isWritableLocalVault(model, file) && getSessionAccess(model).state === 'open';
}

export function hasSavedVault(model: AppModel, file: FileModel) {
    const info = model.fileInfos.get(file.id);
    return canSyncVault(model, file) && !!info && !info.storage && !info.cacheInvalid &&
        !file.created && !file.dirty && !file.modified && !file.syncing && !file.syncError;
}

// A grant belongs to one unlock, file, database and credential generation.
// Only a successful commit by this grant can advance its database and edit sequence.
function bindVault(model: AppModel, file: FileModel, access: VaultSyncAccess) {
    const session = getSessionAccess(model), epoch = session.epoch, id = file.id;
    function authorized() {
        access.current();
        check(session.isCurrent(epoch) && file.id === id && canSyncVault(model, file), 'vault changed');
    }
    authorized();
    let database = file.db, seq = file.editSeq;
    const { credentials } = database, version = credentialChangeVersion(credentials);
    const { passwordHash, keyFileHash } = credentials;
    const root = database.getDefaultGroup().uuid.id;
    function current() {
        authorized();
        check(file.db === database && database.credentials === credentials &&
            credentialChangeVersion(credentials) === version && credentials.passwordHash === passwordHash &&
            credentials.keyFileHash === keyFileHash && database.getDefaultGroup().uuid.id === root, 'vault changed');
    }
    function guard() {
        current();
        check(file.editSeq === seq && hasSavedVault(model, file) &&
            !blocksVaultReplacement(id), 'vault changed');
    }
    function copy(bytes: ArrayBuffer) {
        check(bytes.byteLength > 0 && bytes.byteLength <= access.maxBytes, 'size');
        return bytes.slice(0);
    }
    async function open(bytes: ArrayBuffer) {
        guard();
        const db = await Kdbx.load(copy(bytes), credentials);
        guard();
        check(db.getDefaultGroup().uuid.id === root, 'vault mismatch');
        return db;
    }
    function publish(candidate: Kdbx, bytes: ArrayBuffer) {
        guard();
        file.db = database = candidate;
        rememberLocalSave(model, file, bytes);
        file.set({ editSeq: ++seq, syncDate: new Date() });
        file.setOpenFile({ passwordLength: file.passwordLength });
        file.reload();
        const info = model.fileInfos.get(id)!;
        info.set({ editState: file.getLocalEditState(), syncDate: file.syncDate });
        model.fileInfos.save();
        guard();
    }
    function onVaultSaved(callback: () => void) {
        current();
        let active = true;
        function unsubscribe() {
            active = false;
            file.off('change:syncing', finished);
            file.off('change:active', closed);
            offSession();
        }
        function closed() { if (!file.active) unsubscribe(); }
        function finished() {
            if (file.syncing) return;
            // setSyncComplete publishes the remaining save flags in the same turn.
            queueMicrotask(() => {
                if (!active) return;
                try { current(); } catch { unsubscribe(); return; }
                if (hasSavedVault(model, file)) {
                    try { callback(); } catch { /* An observer cannot interrupt a local save. */ }
                }
            });
        }
        const offSession = session.subscribeInvalidation(unsubscribe);
        file.on('change:active', closed);
        file.on('change:syncing', finished);
        return unsubscribe;
    }
    async function snapshot() {
        guard();
        const bytes = copy(await access.read());
        // A reused storage key must not grant access to a different vault.
        await open(bytes);
        const head = await access.hash(bytes);
        guard();
        return { bytes, head };
    }
    return { current, guard, open, copy, publish, onVaultSaved, snapshot };
}

// Reading an older encrypted copy never replaces current edits. It still
// requires the same open database, credential generation and unlocked session.
export function vaultReadGuard(model: AppModel, file: FileModel, access: VaultSyncAccess): Guard {
    return bindVault(model, file, access).current;
}

// Catalog transfers have no authority to install a vault or write metadata.
export async function readSharedVault(model: AppModel, file: FileModel, access: VaultSyncAccess) {
    const vault = bindVault(model, file, access);
    return { ...await vault.snapshot(), validate: vault.guard };
}

/** Only encrypted snapshots and merge outcomes cross the exchange boundary. */
export function createVaultSyncHost(model: AppModel, file: FileModel, storage: VaultSyncStorage) {
    const { guard, open, copy, publish, onVaultSaved, snapshot } = bindVault(model, file, storage);
    // Keep the expected bytes private. Callers may mutate or transfer their copy.
    let saved: EncryptedSnapshot | undefined;
    function revision(head: string) {
        guard();
        check(saved && saved.head === head, 'stale revision');
        return saved;
    }
    async function reread() {
        const bytes = copy(await storage.read());
        return { bytes, head: await storage.hash(bytes) };
    }
    async function getEncryptedSnapshot() {
        guard();
        const { bytes, head } = saved ? await reread() : await snapshot();
        guard();
        check(!saved || saved.head === head, 'stale revision');
        saved = { bytes, head };
        return { bytes: bytes.slice(0), head };
    }
    async function verifySnapshot(data: ArrayBuffer) {
        guard();
        const bytes = copy(data);
        await open(bytes);
        const head = await storage.hash(bytes);
        guard();
        return { bytes, head };
    }
    // Two independent saves of the same database may differ on disk.
    // Compare their full contents without using either as a merge base.
    async function equivalentSnapshots(left: ArrayBuffer, right: ArrayBuffer) {
        guard();
        const first = copy(left), second = copy(right);
        return mergePlan(undefined, await open(first), await open(second)) === 'equal';
    }
    async function mergeSnapshots(expected: string, data: ArrayBuffer, base?: ArrayBuffer) {
        const local = revision(expected);
        const bytes = copy(data);
        const here = await open(local.bytes);
        const there = await open(bytes);
        const plan = mergePlan(base && await open(base), here, there);
        revision(expected);
        if (plan === 'equal') return { kind: 'equal' } as const;
        if (typeof plan === 'object' && !plan.conflicts.length) {
            // Saving again changes the file version even if the full planned
            // result already exists on one side. Prefer the existing bytes.
            const existing = plan.apply();
            if (existing === 'local') return { kind: 'current' } as const;
            if (existing === 'remote') return { kind: 'merged', bytes } as const;
            const merged = await here.save();
            const verified = plan.verify(await open(merged));
            revision(expected);
            if (verified) return { kind: 'merged', bytes: merged } as const;
        }
        const head = await storage.hash(bytes);
        revision(expected);
        return { kind: 'review', bytes, head } as const;
    }
    async function applySnapshot(expected: string, data: ArrayBuffer) {
        const local = revision(expected);
        const bytes = copy(data);
        const candidate = await open(bytes);
        const head = await storage.hash(bytes);
        const validate = () => { revision(expected); };
        validate();
        const finish = beginPendingOperation(model, file.id);
        try {
            await storage.commit(local.bytes, { bytes, head }, validate);
            validate();
            check(await storage.hash(await storage.read()) === head, 'readback');
            validate();
            publish(candidate, bytes);
            saved = { bytes, head };
            return { bytes: bytes.slice(0), head };
        } finally { finish(); }
    }
    async function updateMetadata(expected: string, write: (bytes: ArrayBuffer, validate: Guard) => Promise<void>) {
        const local = revision(expected);
        const validate = () => { revision(expected); };
        await write(local.bytes.slice(0), validate);
        validate();
    }
    return {
        assertCurrent: guard, getEncryptedSnapshot, verifySnapshot, equivalentSnapshots,
        mergeSnapshots, applySnapshot, updateMetadata, onVaultSaved
    };
}

/** Field choices are only for the local review dialog, never an exchange result. */
export async function reviewVaultMerge(model: AppModel, file: FileModel, access: VaultSyncAccess,
    expected: string, picks: ('local' | 'remote')[],
    authorize: () => Promise<{ base: EncryptedSnapshot; pending: EncryptedSnapshot }>) {
    const { guard, open } = bindVault(model, file, access);
    const choices = picks.slice();
    async function validate() {
        guard();
        const branches = await authorize();
        guard();
        return branches;
    }
    const { base, pending } = await validate();
    check(await access.hash(base.bytes) === base.head && await access.hash(pending.bytes) === pending.head, 'missing baseline');
    guard();
    const bytes = await access.read();
    check(await access.hash(bytes) === expected, 'stale review');
    const here = await open(bytes);
    const plan = mergePlan(await open(base.bytes), here, await open(pending.bytes), choices);
    check(typeof plan === 'object', 'manual recovery');
    await validate();
    return {
        get conflicts() { guard(); return plan.conflicts.slice(); },
        async apply() {
            await validate();
            plan.apply();
            const merged = await here.save();
            check(plan.verify(await open(merged)), 'merge verification');
            await validate();
            return merged;
        }
    };
}
