import { IoBrowserCache, type BeforeCacheWrite, type CacheCallback } from 'storage/io-browser-cache';
import { StorageBase } from 'storage/storage-base';
import { removedCopyKey } from 'storage/removed-copies';

class StorageCache extends StorageBase {
    name = 'cache';
    enabled = IoBrowserCache.enabled;
    system = true;

    io: IoBrowserCache | null = null;

    init(): this {
        super.init();
        this.io = new IoBrowserCache({
            cacheName: 'FilesCache',
            trackFileChanges: true,
            logger: this.logger!
        });
        return this;
    }

    save(id: string, opts: unknown, data: unknown, callback?: CacheCallback, canWrite?: () => boolean,
        beforeWrite?: BeforeCacheWrite): void {
        this.io!.save(id, data, callback, canWrite, (store, abort) => {
            store.delete(removedCopyKey(id));
            beforeWrite?.(store, abort);
        });
    }

    load(id: string, opts: unknown, callback?: CacheCallback): void {
        this.io!.load(id, callback);
    }

    evict(id: string, callback: CacheCallback, canEvict: () => boolean): void {
        this.io!.evict(id, callback, canEvict);
    }

    remove(id: string, opts?: unknown, callback?: CacheCallback, canRemove?: () => boolean,
        beforeDelete?: (store: IDBObjectStore) => void): void {
        this.io!.remove(id, callback, canRemove, beforeDelete);
    }
}

export { StorageCache };
