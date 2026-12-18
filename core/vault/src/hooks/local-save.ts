import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { hash } from '@keewebx/crypto';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { ByteUtils } from 'kdbxweb';
import { Storage } from 'storage';
import { pendingFormatFixes } from 'util/kdbxweb/compatibility';
import type { BeforeCacheWrite, CacheCallback } from 'storage/io-browser-cache';

// Only an explicit unlink turns a linked file's pending edit into a browser
// save. Periodic cache updates for a linked file never create local tasks.
export type LocalSaveSource = 'browser' | 'unlink';

export function matchesLocalSaveSource(file: FileModel, source: LocalSaveSource) {
    return source === 'unlink' ? file.storage === linkedFileStorage : !file.storage;
}

interface LocalSaveObserver {
    hasHistory?(file: FileModel): Promise<boolean>;
    prepare(file: FileModel, bytes: ArrayBuffer, current: () => void, source: LocalSaveSource):
        Promise<BeforeCacheWrite | undefined>;
}

const browserCopyChanged = 'The browser copy changed. Reopen this vault before changing the linked file.';
const staleSave = 'The browser copy changed. Reopen this vault before saving.';

function loadCachedCopy(id: string) {
    return new Promise<unknown>((resolve, reject) =>
        Storage.cache.load(id, null, (error, bytes) => error ? reject(error) : resolve(bytes)));
}

// A fresh serialization can take long enough for another tab to commit.
// Queue the comparison before the put in the same transaction.
export function requireCachedCopy(id: string, expected: ArrayBuffer | undefined, message = browserCopyChanged): BeforeCacheWrite {
    return (store, abort) => {
        const request = store.get(id);
        request.onsuccess = () => {
            const actual: unknown = request.result;
            const same = expected === undefined ? actual === undefined :
                actual instanceof ArrayBuffer && ByteUtils.arrayBufferEquals(actual, expected);
            if (!same) abort(Error(message));
        };
    };
}

// A fresh registration invalidates in-flight preparation even when a later
// installation happens to use the same observer object.
const registrations = new WeakMap<AppModel, { observer: LocalSaveObserver }>();

export type LinkCache = { bytes: ArrayBuffer; beforeWrite?: never } | { beforeWrite: BeforeCacheWrite; bytes?: never };

/** A clean unlink preserves the disk version for relinking. A clean link
 * preserves an existing history parent, but ordinary imports still receive
 * a fresh save. Recheck the prior copy if serialization is necessary. */
export async function prepareLinkCache(model: AppModel, file: FileModel, id: string, change: 'link' | 'unlink'):
    Promise<LinkCache> {
    const registration = registrations.get(model);
    const database = file.db;
    const current = () => {
        if (registrations.get(model) !== registration || file.db !== database || file.id !== id) {
            throw Error('Local save expired');
        }
    };
    const cached = await loadCachedCopy(id);
    current();
    if (cached === undefined && change === 'unlink') return { beforeWrite: requireCachedCopy(id, undefined) };
    if (!(cached instanceof ArrayBuffer)) throw Error(browserCopyChanged);
    const status = await Storage[linkedFileStorage].cachedRevision(database, cached);
    current();
    if (status === 'changed') throw Error(browserCopyChanged);
    if (status === 'reusable') {
        if (change === 'unlink') return { bytes: cached };
        if (!pendingFormatFixes(database) && await registration?.observer.hasHistory?.(file)) {
            current();
            return { bytes: cached };
        }
    }
    current();
    return { beforeWrite: requireCachedCopy(id, cached) };
}

export function registerLocalSaves(model: AppModel, observer: LocalSaveObserver) {
    const registration = { observer };
    registrations.set(model, registration);
    return () => {
        if (registrations.get(model) === registration) registrations.delete(model);
    };
}

// The open file owns its baseline even when the optional observer is paused
// or absent. A new database or a different cache key starts a new lifetime.
interface LocalBaseline {
    model: AppModel;
    id: string;
    content: Promise<string | ArrayBuffer>;
    pendingImport: boolean;
}
const baselines = new WeakMap<FileModel['db'], LocalBaseline>();

function baselineFor(model: AppModel, file: FileModel) {
    const baseline = baselines.get(file.db);
    if (baseline?.model === model && baseline.id === file.id) return baseline;
}

/** Imports start before the first cache write. Only its success callback
 * can mark this specific baseline as stored, even if another file opens. */
export function rememberLocalSave(model: AppModel, file: FileModel, bytes: ArrayBuffer, pendingImport = false) {
    if (file.demo) return;
    // The caller may reuse its buffer. Keep the detached bytes only when
    // the browser cannot compute the usual content identifier.
    const copy = bytes.slice(0);
    const baseline = { model, id: file.id, content: hash(copy).catch(() => copy), pendingImport };
    baselines.set(file.db, baseline);
    if (pendingImport) return () => { baseline.pendingImport = false; };
}

export async function openedLocalHash(model: AppModel, file: FileModel) {
    const baseline = baselineFor(model, file);
    const content = await baseline?.content;
    if (typeof content === 'string' && baselineFor(model, file) === baseline) return content;
}

async function guardLocalCopy(baseline: LocalBaseline, source: LocalSaveSource): Promise<BeforeCacheWrite> {
    const { id } = baseline;
    const message = source === 'unlink' ? browserCopyChanged : staleSave;
    const [cached, content] = await Promise.all([loadCachedCopy(id), baseline.content]);
    // The browser primary can be new for a first import or when moving
    // from a linked file with no cached copy. Pin absence in the write too.
    if (cached === undefined && (baseline.pendingImport || source === 'unlink')) {
        return requireCachedCopy(id, undefined, message);
    }
    if (!(cached instanceof ArrayBuffer)) throw Error(message);
    const same = typeof content === 'string' ? await hash(cached) === content :
        ByteUtils.arrayBufferEquals(cached, content);
    if (!same) throw Error(message);
    return requireCachedCopy(id, cached, message);
}

export function saveLocalFile(model: AppModel, file: FileModel, id: string, bytes: ArrayBuffer,
    canContinue: () => boolean, callback: CacheCallback, source: LocalSaveSource = 'browser'): void {
    const registration = registrations.get(model);
    const { db: database, path, id: fileId } = file;
    const baseline = fileId === id ? baselineFor(model, file) : undefined;
    const current = () => {
        // canWrite returning false means a skipped write in the cache API.
        // An expired save must instead report failure to keep edits pending.
        if (registrations.get(model) !== registration || file.id !== fileId || file.db !== database ||
            file.path !== path || !matchesLocalSaveSource(file, source) || !canContinue()) throw Error('Local save expired');
        return true;
    };
    if (fileId !== id) {
        Storage.cache.save(id, null, bytes, callback, current);
        return;
    }
    const prepare = async () => {
        current();
        // The caller and observer may both reuse their buffers across the await.
        const payload = bytes.slice(0);
        let beforeWrite: BeforeCacheWrite | undefined;
        // History transactions require a stored primary. Retrying an
        // interrupted import must establish that primary first.
        if (registration && !baseline?.pendingImport) {
            beforeWrite = await registration.observer.prepare(file, payload.slice(0), current, source);
        }
        if (!beforeWrite && baseline) beforeWrite = await guardLocalCopy(baseline, source);
        current();
        // Opening IndexedDB may yield again. Recheck at transaction creation.
        Storage.cache.save(id, null, payload, error => {
            if (!error && registrations.get(model) === registration && file.db === database && file.id === id) {
                rememberLocalSave(model, file, payload);
            }
            callback(error);
        }, current, beforeWrite);
    };
    void prepare().catch(error => callback(error || Error('Local save preparation failed')));
}
