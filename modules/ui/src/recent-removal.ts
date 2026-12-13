import type { AppModel } from 'models/app-model';
import { queueRemovals } from './extensions/core/device-sync/store';
import { Storage } from 'storage';
import { getSessionAccess } from 'comp/app/session-access';
import { linkedFileStorage } from 'storage/linked-local-file';

/** Keep the recent record until the encrypted cache deletion commits. */
export async function removeRecent(model: AppModel, id: string): Promise<void> {
    const info = model.fileInfos.get(id);
    const access = getSessionAccess(model), epoch = access.epoch;
    const current = () => !!info && model.fileInfos.get(id) === info && model.settings.canRemoveLatest &&
        access.state === 'open' && access.isCurrent(epoch) && !model.files.get(id)?.active;
    if (!current()) throw new Error('The vault changed. Select it again before removing it.');
    await new Promise<void>((resolve, reject) => {
        Storage.cache.remove(id, null, error => {
            if (error) reject(error);
            else if (!current()) reject(new Error('The vault changed during removal. Check its local copy before retrying.'));
            else resolve();
        }, current, info?.storage ? undefined : store => queueRemovals(store, id));
    });
    if (!current()) throw new Error('The vault changed during removal. Check its local copy before retrying.');
    if (info?.storage === linkedFileStorage && info.path) {
        await Storage[linkedFileStorage].forget(info.path, current);
        if (!current()) throw new Error('The vault changed. Select it again before removing it.');
    }
    model.fileInfos.remove(id);
    model.fileInfos.save();
}
