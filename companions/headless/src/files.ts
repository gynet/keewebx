import {
    closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
    readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats, type Stats
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isDigest } from '@keewebx/crypto';
import { StorageError } from './errors';

export function requirePrivate(stat: Stats, directory = false) {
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
    if (typeof location !== 'string' && (state === data || data.startsWith(state + sep) || state.startsWith(data + sep))) {
        throw new StorageError('unsafe-path');
    }
    return { state, data };
}

// Compose can expose the same directory under two different mount paths.
function atOrBelow(path: string, directory: BigIntStats): boolean {
    for (;;) {
        const current = lstatSync(path, { bigint: true });
        if (current.dev === directory.dev && current.ino === directory.ino) return true;
        const parent = dirname(path);
        if (parent === path) return false;
        path = parent;
    }
}

export function requireSeparateDirectories(left: string, right: string) {
    if (atOrBelow(left, lstatSync(right, { bigint: true })) || atOrBelow(right, lstatSync(left, { bigint: true }))) {
        throw new StorageError('unsafe-path');
    }
}

function paths(location: StoreLocation, create: boolean) {
    const { state, data } = storeRoots(location);
    const roots = new Set([data, state]);
    for (const root of roots) {
        const parent = dirname(root);
        if (realpathSync(parent) !== parent || !process.geteuid) throw new StorageError('unsafe-path');
        if (create && lstatSync(root, { throwIfNoEntry: false })) throw new StorageError('already-exists');
    }
    if (state !== data) {
        if (!create) requireSeparateDirectories(state, data);
        else if (basename(state) === basename(data) &&
            matchingStat(dirname(state), lstatSync(dirname(data), { bigint: true }), false)) {
            throw new StorageError('unsafe-path');
        }
    }
    for (const root of roots) {
        if (create) mkdirSync(root, { mode: 0o700 });
        requirePrivate(lstatSync(root), true);
    }
    return { roots, database: join(data, 'revisions.sqlite'), config: join(state, 'config.json') };
}

function matchingStat(path: string, initial: BigIntStats, fixedContents = true) {
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!now || now.dev !== initial.dev || now.ino !== initial.ino) return;
    if (fixedContents && (now.size !== initial.size || now.mtimeNs !== initial.mtimeNs)) return;
    return now;
}

function exclusiveFile(path: string, contents: string | Uint8Array) {
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    let written: BigIntStats | undefined;
    try {
        writeFileSync(fd, contents);
        // Pin the file we wrote, even if the name changes during a slow flush.
        written = fstatSync(fd, { bigint: true });
        if (written.size !== BigInt(Buffer.byteLength(contents))) throw new StorageError('io');
        fsyncSync(fd);
        return written;
    } catch (error) {
        if (matchingStat(path, written ?? fstatSync(fd, { bigint: true }))) unlinkSync(path);
        throw error;
    } finally { closeSync(fd); }
}

function flushDirectory(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

function assertFile(path: string, written: BigIntStats) {
    if (matchingStat(path, written)?.nlink !== 1n) throw new StorageError('store-changed');
}

function publishFile(pending: string, output: string, contents: string | Uint8Array, beforeLink?: () => void) {
    const written = exclusiveFile(pending, contents);
    return publishLink(pending, output, written, beforeLink);
}

function publishLink(pending: string, output: string, written: BigIntStats, beforeLink?: () => void) {
    try {
        beforeLink?.();
        assertFile(pending, written);
        // The exclusive link is the final check if two publishers race.
        linkSync(pending, output);
    } finally {
        if (matchingStat(pending, written)) unlinkSync(pending);
    }
    return written;
}

// Apple's SQLite requires a nonexistent VACUUM INTO destination. Let SQLite
// create the file in a fresh directory on the same volume, then install the
// flushed snapshot without ever replacing another writer's database.
function createSnapshot(database: string, snapshot: (file: string) => void) {
    const staging = mkdtempSync(join(dirname(database), '.snapshot-'));
    const sameStaging = trackPath(staging);
    const pending = join(staging, 'copy');
    try {
        snapshot(pending);
        if (!sameStaging()) throw new StorageError('store-changed');
        const fd = openSync(pending, constants.O_RDWR | constants.O_NOFOLLOW);
        let written: BigIntStats;
        try {
            written = fstatSync(fd, { bigint: true });
            if (!written.isFile() || written.nlink !== 1n || written.size === 0n) throw new StorageError('io');
            fchmodSync(fd, 0o600);
            fsyncSync(fd);
        } finally { closeSync(fd); }
        return publishLink(pending, database, written);
    } finally {
        if (sameStaging() && !lstatSync(pending, { throwIfNoEntry: false })) rmdirSync(staging);
    }
}

/** Publish complete bytes under a new name, never replacing an existing file. */
export function publishExport(location: StoreLocation, file: string, bytes: Uint8Array) {
    if (file.endsWith(sep)) throw new StorageError('unsafe-path');
    const output = rootPath(file);
    const parent = dirname(output);
    const roots = [...new Set(Object.values(storeRoots(location)))];
    if (roots.some(root => output === root || output.startsWith(root + sep)) || realpathSync(parent) !== parent ||
        roots.some(root => atOrBelow(parent, lstatSync(root, { bigint: true })))) {
        throw new StorageError('unsafe-path');
    }
    if (lstatSync(output, { throwIfNoEntry: false })) throw new StorageError('already-exists');
    const staging = mkdtempSync(join(parent, '.keewebx-export-'));
    const sameStaging = trackPath(staging);
    const pending = join(staging, 'copy');
    let written: BigIntStats;
    try {
        written = publishFile(pending, output, bytes);
    } finally {
        if (sameStaging() && !lstatSync(pending, { throwIfNoEntry: false })) rmdirSync(staging);
    }
    flushDirectory(parent);
    assertFile(output, written);
}

/** Publish the config last. An interrupted initialization cannot be opened or overwritten by init. */
export function prepareDirectory(directory: StoreLocation, snapshot?: (file: string) => void) {
    const { roots, database, config } = paths(directory, true);
    const sameRoots = Array.from(roots, root => trackPath(root));
    const created = snapshot ? createSnapshot(database, snapshot) : exclusiveFile(database, '');
    assertFile(database, created);
    const assertCurrent = trackFiles(() => !!matchingStat(database, created, false), ...sameRoots);
    assertCurrent();
    function publish(storeId: string) {
        assertCurrent();
        const written = publishFile(config + '.pending', config, JSON.stringify({ version: 1, storeId }) + '\n', () => {
            // Persist the database and both directory entries before publishing.
            for (const path of new Set([...roots, ...Array.from(roots, dirname)])) flushDirectory(path);
            assertCurrent();
        });
        flushDirectory(dirname(config));
        assertCurrent();
        assertFile(config, written);
    }
    return { database, assertCurrent, publish };
}

// SQLite may keep reading a renamed file through its open descriptor. Compare
// file identity, allowing SQLite itself to change the database size and time.
function trackPath(path: string, fixedContents = false) {
    const initial = lstatSync(path, { bigint: true });
    return () => !!matchingStat(path, initial, fixedContents);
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

/** Immutable records for a device profile, outside the revision database. */
export function profileFiles(directory: string, create: boolean) {
    const root = rootPath(directory);
    if (realpathSync(dirname(root)) !== dirname(root)) throw new StorageError('unsafe-path');
    if (create && !lstatSync(root, { throwIfNoEntry: false })) {
        mkdirSync(root, { mode: 0o700 });
        flushDirectory(dirname(root));
    }
    requirePrivate(lstatSync(root), true);
    const current = trackFiles(trackPath(root));
    const device = join(root, 'device.v1');
    function publish(path: string, data: Uint8Array, guard: () => void) {
        guard();
        const written = publishFile(path + '.pending', path, data, guard);
        flushDirectory(root);
        guard();
        assertFile(path, written);
    }
    return {
        create(data: Uint8Array) { publish(device, data, current); },
        open() {
            current();
            const stat = lstatSync(device, { throwIfNoEntry: false });
            if (!stat) return;
            requirePrivate(stat);
            if (stat.size > 16384) throw new StorageError('unsafe-path');
            const check = trackFiles(trackPath(device, true));
            const bytes = readConfig(device);
            function ensureCurrent() { current(); check(); }
            ensureCurrent();
            return {
                bytes, ensureCurrent,
                read(id: string) {
                    if (!isDigest(id)) throw new StorageError('unsafe-path');
                    ensureCurrent();
                    const file = join(root, id + '.peer');
                    const info = lstatSync(file);
                    requirePrivate(info);
                    if (info.size > 16384) throw new StorageError('unsafe-path');
                    const checkPeer = trackFiles(trackPath(file, true));
                    const result = readConfig(file);
                    const current = () => { ensureCurrent(); checkPeer(); };
                    current();
                    return {
                        bytes: result, current,
                        remove() {
                            current();
                            unlinkSync(file);
                            flushDirectory(root);
                        }
                    };
                },
                add(id: string, data: Uint8Array) {
                    if (!isDigest(id)) throw new StorageError('unsafe-path');
                    publish(join(root, id + '.peer'), data, ensureCurrent);
                }
            };
        }
    };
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
