import {
    closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
    realpathSync, writeFileSync, type Stats
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDigest } from '@keewebx/crypto';
import { StorageError } from './errors';

function requirePrivate(stat: Stats, directory = false) {
    const valid = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    const mode = directory ? 0o700 : 0o600;
    if (!valid || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== mode) {
        throw new StorageError('unsafe-path');
    }
}

function paths(directory: string, create: boolean) {
    if (!directory.trim() || directory.includes('\0')) throw new StorageError('unsafe-path');
    const root = resolve(directory);
    const parent = dirname(root);
    if (realpathSync(parent) !== parent || !process.geteuid) throw new StorageError('unsafe-path');
    if (create) mkdirSync(root, { mode: 0o700 });
    requirePrivate(lstatSync(root), true);
    return { root, database: join(root, 'revisions.sqlite'), config: join(root, 'config.json') };
}

function exclusiveFile(path: string, contents: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
    } finally { closeSync(fd); }
}

/** Publish the config last. An interrupted initialization cannot be opened or overwritten by init. */
export function createDirectory(directory: string, storeId: string, initialize: (path: string) => void) {
    const { root, database, config } = paths(directory, true);
    exclusiveFile(database, '');
    initialize(database);
    exclusiveFile(config, JSON.stringify({ version: 1, storeId }) + '\n');
    for (const path of [root, dirname(root)]) {
        const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { fsyncSync(fd); } finally { closeSync(fd); }
    }
}

export function openDirectory(directory: string) {
    const { database, config } = paths(directory, false);
    const stat = lstatSync(config);
    requirePrivate(stat);
    if (stat.size > 1024) throw new StorageError('invalid-config');
    const fd = openSync(config, constants.O_RDONLY | constants.O_NOFOLLOW);
    let value: unknown;
    try {
        const contents = readFileSync(fd, 'utf8');
        try { value = JSON.parse(contents); } catch { throw new StorageError('invalid-config'); }
    } finally { closeSync(fd); }
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
        !('version' in value) || value.version !== 1 || !('storeId' in value) || !isDigest(value.storeId)) {
        throw new StorageError('invalid-config');
    }
    requirePrivate(lstatSync(database));
    for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = lstatSync(database + suffix, { throwIfNoEntry: false });
        if (sidecar) requirePrivate(sidecar);
    }
    return { database, storeId: value.storeId };
}
