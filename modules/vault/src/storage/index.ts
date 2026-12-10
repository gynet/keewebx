import { StorageCache } from 'storage/impl/storage-cache';
import { StorageWebDav } from 'storage/impl/storage-webdav';
import { StorageLocalFile } from 'storage/impl/storage-local-file';
import { linkedFileStorage } from 'storage/linked-local-file';
import { getRegisteredStorages } from 'hooks/data-registry';

const Storage: Record<string, unknown> & {
    cache: StorageCache;
    webdav: StorageWebDav;
    [linkedFileStorage]: StorageLocalFile;
} = {
    cache: new StorageCache(),
    webdav: new StorageWebDav(),
    [linkedFileStorage]: new StorageLocalFile()
};

function applyRegisteredStorages(): void {
    for (const [name, factory] of getRegisteredStorages()) {
        Storage[name] = factory();
    }
}

export { Storage, applyRegisteredStorages };
