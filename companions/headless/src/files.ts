import {
    closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
    mkdtempSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type Stats
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isDigest } from '@keewebx/crypto';
import { StorageError } from './errors';

function requirePrivate(stat: Stats, directory = false) {
    const valid = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    const mode = directory ? 0o700 : 0o600;
    if (!valid || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== mode) {
        throw new StorageError('unsafe-path');
    }
}

export type StoreLocation = string | { readonly state: string; readonly data: string };

function rootPath(directory: string) {
    if (!directory.trim() || directory.includes('\0')) throw new StorageError('unsafe-path');
    return resolve(directory);
}

export function storeRoots(location: StoreLocation) {
    const state = rootPath(typeof location === 'string' ? location : location.state);
    const data = typeof location === 'string' ? state : rootPath(location.data);
    if (data.startsWith(state + sep) || state.startsWith(data + sep)) throw new StorageError('unsafe-path');
    return { state, data };
}

function paths(location: StoreLocation, create: boolean) {
    const { state, data } = storeRoots(location);
    const roots = new Set([data, state]);
    for (const root of roots) {
        const parent = dirname(root);
        if (realpathSync(parent) !== parent || !process.geteuid) throw new StorageError('unsafe-path');
        if (create && lstatSync(root, { throwIfNoEntry: false })) throw new StorageError('already-exists');
    }
    for (const root of roots) {
        if (create) mkdirSync(root, { mode: 0o700 });
        requirePrivate(lstatSync(root), true);
    }
    return { roots, database: join(data, 'revisions.sqlite'), config: join(state, 'config.json') };
}

function exclusiveFile(path: string, contents: string | Uint8Array) {
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
    } finally { closeSync(fd); }
}

function flushDirectory(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Publish complete bytes under a new name, never replacing an existing file. */
export function publishExport(location: StoreLocation, file: string, bytes: Uint8Array) {
    if (file.endsWith(sep)) throw new StorageError('unsafe-path');
    const output = rootPath(file);
    const parent = dirname(output);
    const roots = Object.values(storeRoots(location));
    if (roots.some(root => output === root || output.startsWith(root + sep)) || realpathSync(parent) !== parent) {
        throw new StorageError('unsafe-path');
    }
    // The exclusive link is also the final check if two exporters race.
    if (lstatSync(output, { throwIfNoEntry: false })) throw new StorageError('already-exists');
    const staging = mkdtempSync(join(parent, '.keewebx-export-'));
    const pending = join(staging, 'copy');
    try {
        exclusiveFile(pending, bytes);
        linkSync(pending, output);
    } finally {
        rmSync(pending, { force: true });
        rmdirSync(staging);
    }
    flushDirectory(parent);
}

/** Publish the config last. An interrupted initialization cannot be opened or overwritten by init. */
export function prepareDirectory(directory: StoreLocation) {
    const { roots, database, config } = paths(directory, true);
    exclusiveFile(database, '');
    const assertCurrent = trackFiles(trackPath(database), trackPath(dirname(config)));
    function publish(storeId: string) {
        assertCurrent();
        const pending = config + '.pending';
        exclusiveFile(pending, JSON.stringify({ version: 1, storeId }) + '\n');
        // Persist the database and both directory entries before publishing. A
        // same-directory link creates the final name atomically without replacing
        // a configuration another process may have created in the meantime.
        for (const path of new Set([...roots, ...Array.from(roots, dirname)])) flushDirectory(path);
        assertCurrent();
        linkSync(pending, config);
        unlinkSync(pending);
        flushDirectory(dirname(config));
    }
    return { database, assertCurrent, publish };
}

// SQLite may keep reading a renamed file through its open descriptor. Compare
// file identity, allowing SQLite itself to change the database size and time.
function trackPath(path: string, fixedContents = false) {
    const initial = lstatSync(path, { bigint: true });
    return () => {
        const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        return !!now && now.dev === initial.dev && now.ino === initial.ino &&
            (!fixedContents || (now.size === initial.size && now.mtimeNs === initial.mtimeNs));
    };
}

function trackFiles(...matches: (() => boolean)[]) {
    let changed = false;
    return function assertCurrent() {
        if (changed || !matches.every(match => match())) {
            changed = true;
            throw new StorageError('store-changed');
        }
    };
}

function readConfig(config: string) {
    const fd = openSync(config, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return readFileSync(fd); }
    finally { closeSync(fd); }
}

export function openDirectory(directory: StoreLocation) {
    const { database, config } = paths(directory, false);
    const sameDatabase = trackPath(database);
    const sameConfigFile = trackPath(config, true);
    const stat = lstatSync(config);
    requirePrivate(stat);
    if (stat.size > 1024) throw new StorageError('invalid-config');
    const contents = readConfig(config);
    // An in-place restore can preserve the inode, byte count and modification
    // time. Compare the small configuration with the exact bytes we parsed.
    const assertCurrent = trackFiles(sameDatabase, sameConfigFile, () => readConfig(config).equals(contents));
    let value: unknown;
    try { value = JSON.parse(contents.toString('utf8')); }
    catch { throw new StorageError('invalid-config'); }
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
        !('version' in value) || value.version !== 1 || !('storeId' in value) || !isDigest(value.storeId)) {
        throw new StorageError('invalid-config');
    }
    requirePrivate(lstatSync(database));
    for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = lstatSync(database + suffix, { throwIfNoEntry: false });
        if (sidecar) requirePrivate(sidecar);
    }
    return { database, storeId: value.storeId, assertCurrent };
}
