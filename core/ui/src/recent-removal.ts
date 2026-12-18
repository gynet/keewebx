import type { AppModel } from 'models/app-model';
import { vaultSync } from './extension-host/vault-sync';
import { Storage } from 'storage';
import { finishRemovedCopy, readRemovedCopies, removedCopyKey } from 'storage/removed-copies';
import { getSessionAccess } from 'comp/app/session-access';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';

export interface PendingRemoval {
    remaining: 'link' | 'recent';
    isCurrent: () => boolean;
    retry: () => Promise<RecentRemovalResult>;
}

type RecentRemovalResult = 'cancelled' | 'removed' | PendingRemoval;

export class RecentRemovalChanged extends Error {
    constructor() {
        super('The vault changed during removal. Check its local copy before retrying.');
    }
}

function removalTarget(model: AppModel, id: string) {
    const info = model.fileInfos.get(id);
    if (!info) throw new RecentRemovalChanged();
    const { storage, path } = info;
    const date = info.openDate?.getTime();
    const opened = !storage && Number.isFinite(date) ? date : undefined;
    const access = getSessionAccess(model), epoch = access.epoch;
    const current = () => model.fileInfos.get(id) === info && info.storage === storage && info.path === path &&
        (opened === undefined || info.openDate?.getTime() === opened) &&
        model.settings.canRemoveLatest && access.state === 'open' && access.isCurrent(epoch) && !model.files.get(id)?.active;
    return { info, storage, path, current, opened };
}

function pendingListUpdate(model: AppModel, id: string, current: () => boolean, opened?: number): PendingRemoval {
    const update = (mode: 'remove' | 'refresh') => current() ? model.fileInfos.tryRemovePersisted(id, mode) : 'changed';
    const pending: PendingRemoval = {
        remaining: 'recent',
        isCurrent: current,
        async retry() {
            if (!current()) throw new RecentRemovalChanged();
            const result = opened === undefined ? update('remove') :
                await finishRemovedCopy(Storage.cache.io!, id, opened, update).catch(() => 'retry');
            if (result === 'changed') throw new RecentRemovalChanged();
            return result === 'removed' ? result : pending;
        }
    };
    return pending;
}

/** Restoring a notice never removes a file, a link or a recent entry. */
export async function pendingRecentRemovals(model: AppModel): Promise<Map<string, PendingRemoval>> {
    const pending = new Map<string, PendingRemoval>();
    const io = Storage.cache.io;
    if (!io || !model.fileInfos.length) return pending;
    const rows = await readRemovedCopies(io);
    for (const [id, stamp] of rows) {
        if (!model.fileInfos.get(id)) continue;
        const { current, opened } = removalTarget(model, id);
        if (opened === stamp && current()) pending.set(id, pendingListUpdate(model, id, current, opened));
    }
    return pending;
}

/** Keep the recent entry until both the browser copy and any local file link are gone. */
export async function removeRecent(model: AppModel, id: string, confirm: () => boolean): Promise<RecentRemovalResult> {
    const { info, storage, path, current, opened } = removalTarget(model, id);
    // Opening the browser database may yield. Repeat the check at the
    // transaction boundary, where a false result alone would mean a no-op.
    const canRemove = () => {
        if (!current()) return false;
        if (!model.fileInfos.matchesPersisted(info)) throw new RecentRemovalChanged();
        return true;
    };
    if (!current()) throw new RecentRemovalChanged();
    if (!confirm()) return 'cancelled';
    if (!canRemove()) throw new RecentRemovalChanged();
    await new Promise<void>((resolve, reject) => {
        Storage.cache.remove(id, null, error => {
            if (error) reject(error);
            else if (!current()) reject(new RecentRemovalChanged());
            else resolve();
        }, canRemove, storage ? undefined : store => {
            vaultSync?.beforeRemoval(store, id);
            if (opened !== undefined) store.put(opened, removedCopyKey(id));
        });
    });

    // Browser bytes, file handles and the recent list commit separately.
    // A retry starts at the first unfinished step.
    async function forgetLink(): Promise<RecentRemovalResult> {
        if (!current()) throw new RecentRemovalChanged();
        if (storage === linkedFileStorage && path) {
            try {
                if (!canRemove()) throw new RecentRemovalChanged();
                await Storage[linkedFileStorage].forget(path, canRemove);
            } catch (error) {
                if (error instanceof RecentRemovalChanged || !current()) throw new RecentRemovalChanged();
                return { remaining: 'link', isCurrent: current, retry: forgetLink };
            }
        }
        return pendingListUpdate(model, id, current, opened).retry();
    }
    return forgetLink();
}
