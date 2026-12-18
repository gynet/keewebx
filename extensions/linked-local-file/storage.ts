import type { Kdbx } from 'kdbxweb';
import { IoBrowserCache } from 'storage/io-browser-cache';
import {
    linkedFileChangedDuringSave, linkedFileConflict, linkedFileIdentity,
    linkedFileMissing, linkedFilePermission, linkedFileStorage
} from './contract';
import { StorageBase } from 'storage/storage-base';
import { IdGenerator } from 'util/generators/id-generator';

type LinkedHandle = FileSystemFileHandle & {
    queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
    requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
    createWritable(options?: { mode: 'exclusive' }): Promise<FileSystemWritableFileStream>;
};

type PickerWindow = Window & {
    showOpenFilePicker?(options: { types: { description: string; accept: Record<string, string[]> }[] }): Promise<LinkedHandle[]>;
};

interface LinkedRecord {
    handle: LinkedHandle;
    vaultId?: string;
}
interface FileRevision { rev: string; }
export interface LocalFileDestination extends FileRevision { id: string; name: string; }

function storageError(error: unknown): unknown {
    if (error instanceof DOMException) {
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return new Error(linkedFilePermission);
        if (error.name === 'NotFoundError') return new Error(linkedFileMissing);
    }
    return error;
}

function conflict(): Error & { revConflict: true } {
    return Object.assign(new Error(linkedFileConflict), { revConflict: true as const });
}

function assertCurrent(canContinue?: () => boolean): void {
    if (canContinue?.() === false) throw new Error('The linked file operation was canceled.');
}

async function revision(data: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** User-selected files only. The handle stays in IndexedDB and never enters settings or messages. */
export class StorageLocalFile extends StorageBase {
    name = linkedFileStorage;
    system = true;
    supportsOpen = true;
    private io!: IoBrowserCache;
    // Only encrypted revisions opened, exported or verified on disk in this session may
    // become a non-empty destination. Equal names and group UUIDs are insufficient.
    private readonly revisions = new WeakMap<Kdbx, {
        opened?: Promise<string | undefined>;
        downloaded?: Promise<string | undefined>;
        cached?: { revision: Promise<string | undefined>; verified: boolean };
    }>();
    private readonly pending = new Map<string, LinkedRecord & FileRevision & {
        empty: boolean; checkedVault?: string;
    }>();

    init(): this {
        super.init();
        const handle = typeof FileSystemFileHandle === 'function' ? FileSystemFileHandle.prototype as LinkedHandle : undefined;
        this.enabled = IoBrowserCache.enabled && typeof window !== 'undefined' && window.top === window &&
            window.isSecureContext &&
            typeof handle?.createWritable === 'function' && typeof handle.queryPermission === 'function' &&
            typeof handle.requestPermission === 'function';
        this.io = new IoBrowserCache({ cacheName: 'LinkedLocalFiles', logger: this.logger! });
        return this;
    }

    private async record(id: string): Promise<LinkedRecord | undefined> {
        const pending = this.pending.get(id);
        if (pending) return pending;
        return new Promise((resolve, reject) => this.io.load(id, (error, value) =>
            error ? reject(error) : resolve(value as LinkedRecord | undefined)));
    }

    private async requiredRecord(id: string | null | undefined): Promise<LinkedRecord> {
        if (!this.enabled) throw new Error('Linked local files are unavailable in this browser.');
        const record = id ? await this.record(id) : undefined;
        if (!record) throw new Error(linkedFileMissing);
        return record;
    }

    get canCreateLink(): boolean {
        return this.enabled && typeof (window as PickerWindow).showOpenFilePicker === 'function';
    }

    async matchingLink(data: ArrayBuffer, links: readonly { id: string; rev: string | null }[]): Promise<string | undefined> {
        if (!this.enabled || !links.length) return;
        const digest = await revision(data);
        const matches = links.filter(link => link.rev === digest);
        if (matches.length === 1) return matches[0].id;
    }

    rememberRevision(database: Kdbx, data: ArrayBuffer, source: 'opened' | 'downloaded'): void {
        if (!this.canCreateLink) return;
        const known = this.revisions.get(database) ?? {};
        known[source] = revision(data).catch(() => undefined);
        if (source === 'opened') known.cached = { revision: known[source], verified: true };
        this.revisions.set(database, known);
    }

    // A browser save can be reused as the source of a clean link. It never
    // makes another file eligible as a destination. An unverified save can
    // detect another writer, but cannot supply the bytes for a link.
    rememberBrowserSave(database: Kdbx, data: ArrayBuffer, verified: boolean): void {
        if (!this.canCreateLink) return;
        const known = this.revisions.get(database) ?? {};
        known.cached = { revision: revision(data).catch(() => undefined), verified };
        this.revisions.set(database, known);
    }

    // A KDBX save uses fresh randomness. Retire the old snapshots only after
    // the new bytes have been read back or successfully opened from disk.
    rememberLinkedRevision(database: Kdbx, rev: string): void {
        const opened = Promise.resolve(rev);
        this.revisions.set(database, { opened, cached: { revision: opened, verified: true } });
    }

    async cachedRevision(database: Kdbx, data: ArrayBuffer): Promise<'changed' | 'reusable' | 'unverified'> {
        const cached = this.revisions.get(database)?.cached;
        const expected = await cached?.revision;
        if (!expected) return 'unverified';
        if (expected !== await revision(data)) return 'changed';
        return cached?.verified ? 'reusable' : 'unverified';
    }

    async checkDestination(database: Kdbx, target: LocalFileDestination): Promise<void> {
        const pending = this.pending.get(target.id);
        if (!pending || pending.rev !== target.rev) throw new Error(linkedFileIdentity);
        if (!pending.empty) {
            const known = this.revisions.get(database);
            if (!known || (pending.rev !== await known.opened && pending.rev !== await known.downloaded)) {
                throw new Error('This file does not match the vault you opened. Select the original or download a new KDBX copy to link.');
            }
        }
        pending.checkedVault = database.getDefaultGroup().uuid.id;
    }

    async chooseDestination(links: readonly string[], canContinue: () => boolean): Promise<LocalFileDestination> {
        if (!this.canCreateLink) throw new Error('Saving a linked file is unavailable in this browser.');
        // A save picker can truncate an existing file before returning its handle.
        // An open picker leaves the original intact, even if unlock is canceled.
        const [handle] = await (window as PickerWindow).showOpenFilePicker!({
            types: [{ description: 'KeePass KDBX', accept: { 'application/octet-stream': ['.kdbx'] } }]
        });
        assertCurrent(canContinue);
        if (!handle || !/\.kdbx$/i.test(handle.name)) throw new Error('Choose a .kdbx database.');
        for (const id of links) {
            const record = await this.record(id);
            if (record && await handle.isSameEntry(record.handle)) throw new Error('This file is already linked to a vault.');
            assertCurrent(canContinue);
        }
        const { data, rev } = await this.snapshot(handle);
        assertCurrent(canContinue);
        if (await handle.queryPermission({ mode: 'readwrite' }) !== 'granted' &&
            await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error(linkedFilePermission);
        assertCurrent(canContinue);
        const id = IdGenerator.uuid();
        this.pending.set(id, { handle, rev, empty: data.byteLength === 0 });
        return { id, rev, name: handle.name };
    }

    // Linking the exact file just unlocked need not rewrite it. A download
    // or an empty target is a separate destination and needs a verified save.
    async openedDestination(database: Kdbx, id: string): Promise<ArrayBuffer | undefined> {
        const target = this.pending.get(id);
        if (!target || target.checkedVault !== database.getDefaultGroup().uuid.id) throw new Error(linkedFileIdentity);
        if (target.empty || target.rev !== await this.revisions.get(database)?.opened) return;
        const { data, rev } = await this.snapshot(target.handle);
        if (rev !== target.rev) throw conflict();
        return data;
    }

    async saveDestination(id: string, data: ArrayBuffer, rev: string, database: Kdbx, canContinue: () => boolean): Promise<string> {
        try {
            const vaultId = database.getDefaultGroup().uuid.id;
            const target = this.pending.get(id);
            if (!target || target.checkedVault !== vaultId || target.rev !== rev) throw new Error(linkedFileIdentity);
            const written = await this.write(id, data, rev, canContinue);
            assertCurrent(canContinue);
            // A handle persistence failure must still allow retrying this verified write.
            this.rememberLinkedRevision(database, written);
            await this.confirmVault(id, vaultId, canContinue);
            return written;
        } catch (error) { throw storageError(error); }
    }

    abandon(id: string): void {
        this.pending.delete(id);
    }

    async requestAccess(id: string): Promise<boolean> {
        try {
            const { handle } = await this.requiredRecord(id);
            const options = { mode: 'readwrite' as const };
            return await handle.queryPermission(options) === 'granted' || await handle.requestPermission(options) === 'granted';
        } catch (error) { throw storageError(error); }
    }

    async fileName(id: string): Promise<string> {
        return (await this.requiredRecord(id)).handle.name;
    }

    async confirmVault(id: string, vaultId: string, canContinue: () => boolean): Promise<void> {
        const record = await this.requiredRecord(id);
        assertCurrent(canContinue);
        if (record.vaultId) {
            if (record.vaultId !== vaultId) throw new Error(linkedFileIdentity);
            return;
        }
        await new Promise<void>((resolve, reject) => this.io.save(id, { handle: record.handle, vaultId },
            error => error ? reject(error) : resolve(), canContinue));
        assertCurrent(canContinue);
        this.pending.delete(id);
    }

    forget(id: string, canForget: () => boolean): Promise<void> {
        return new Promise((resolve, reject) => this.io.remove(id,
            error => error ? reject(error) : resolve(), canForget));
    }

    private async snapshot(handle: LinkedHandle): Promise<{ data: ArrayBuffer; rev: string }> {
        const data = await (await handle.getFile()).arrayBuffer();
        return { data, rev: await revision(data) };
    }

    load(path: string, _opts: unknown, callback: (error: unknown, data?: ArrayBuffer, stat?: FileRevision) => void): void {
        void this.requiredRecord(path).then(({ handle }) => this.snapshot(handle)).then(
            ({ data, rev }) => callback(null, data, { rev }), error => callback(storageError(error))
        );
    }

    stat(path: string, _opts: unknown, callback: (error: unknown, stat?: FileRevision) => void): void {
        this.load(path, null, (error, _data, stat) => callback(error, stat));
    }

    save(path: string, _opts: unknown, data: ArrayBuffer, callback: (error: unknown, stat?: FileRevision) => void,
        expected?: string, canContinue?: () => boolean): void {
        void this.write(path, data, expected, canContinue).then(rev => callback(null, { rev }), error => callback(storageError(error)));
    }

    private async write(path: string, data: ArrayBuffer, expected: string | undefined, canContinue?: () => boolean): Promise<string> {
        if (!expected) throw conflict();
        const { handle } = await this.requiredRecord(path);
        const rev = await revision(data);
        assertCurrent(canContinue);
        if (await handle.queryPermission({ mode: 'readwrite' }) !== 'granted') throw new Error(linkedFilePermission);
        assertCurrent(canContinue);
        if ((await this.snapshot(handle)).rev !== expected) throw conflict();
        assertCurrent(canContinue);
        // Rechecked the digest and permissions above. Identical ciphertext
        // needs no write stream, including when linking an unrepaired vault.
        if (rev === expected) return rev;
        const writer = await handle.createWritable({ mode: 'exclusive' });
        let committed = false;
        try {
            assertCurrent(canContinue);
            await writer.write(data);
            // Writes are staged until close. Check again just before committing so a
            // native application that saved during staging keeps its version.
            if ((await this.snapshot(handle)).rev !== expected) throw conflict();
            assertCurrent(canContinue);
            await writer.close();
            committed = true;
            if ((await this.snapshot(handle)).rev !== rev) throw new Error(linkedFileChangedDuringSave);
            return rev;
        } finally {
            if (!committed) await writer.abort().catch(() => {});
        }
    }
}
