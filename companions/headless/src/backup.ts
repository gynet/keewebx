import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StorageError, storageError } from './errors';
import { requireSeparateDirectories, storeRoots, type StoreLocation } from './files';
import { rebuildStore, type IntegrityReport } from './store';

/** Create an independent, verified store under an existing backup directory. */
export async function backupStore(source: StoreLocation, backupDir: string, name: string): Promise<IntegrityReport> {
    try {
        if (!backupDir.trim() || backupDir.includes('\0') || !name.trim() ||
            name === '.' || name === '..' || name.includes('\0') || name.includes('/') || name.includes('\\')) {
            throw new StorageError('unsafe-path');
        }
        const parent = resolve(backupDir);
        if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) throw new StorageError('unsafe-path');
        for (const root of new Set(Object.values(storeRoots(source)))) {
            requireSeparateDirectories(root, parent);
        }
        return await rebuildStore(source, join(parent, name));
    } catch (error) { throw storageError(error); }
}
