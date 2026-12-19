import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import {
    chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
    renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { expectRevisionReceipt, revisionNode, signRevision, type RevisionAccess } from '@keewebx/sync/revision';
import {
    checkStore, recoverStore, initStore, openStore, rebuildStore, storeStatus, storeHistory, storeVaultHistory,
    planHistoryRepair, repairVaultHistory, planVaultCompletion, completeVaultHistory, watchStore,
    StorageError, type StorageErrorCode
} from '../src';
import { storageError } from '../src/errors';
import { recordReceipt } from '../src/receipts';
import { connect, listMetadata, readRecord } from '../src/sqlite';

let root: string, directory: string, database: string, config: string;
const handles: { close(): void }[] = [];
beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-'));
    directory = join(root, 'store');
    database = join(directory, 'revisions.sqlite');
    config = join(directory, 'config.json');
});
afterEach(() => {
    while (handles.length) handles.pop()?.close();
    rmSync(root, { recursive: true });
});

function open() {
    const store = openStore(directory);
    handles.push(store);
    return store;
}

async function fails(code: StorageErrorCode, run: () => unknown) {
    let caught: unknown;
    try { await run(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StorageError);
    expect(caught).toMatchObject({ code });
}

const device = () => generateIdentity().then(identity);
const allow = () => {};

async function fixture() {
    initStore(directory);
    const author = await device();
    const bytes = Uint8Array.of(0, 255, 1, 0, 2).buffer;
    const input = { vaultId: nonce(), parents: [], timestamp: 42 };
    const revision = await signRevision(author, input, bytes);
    return { author, input, snapshot: { revision, bytes }, vault: input.vaultId, id: revision.revisionId };
}

test('file writers use EXTRA synchronization and refuse a volatile journal', async () => {
    initStore(directory);
    const db = connect(database, false);
    try {
        expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
        expect(db.query('PRAGMA synchronous').get()).toEqual({ synchronous: 3 });
    } finally { db.close(); }
    await fails('io', () => connect(':memory:', false));
});

test('a node issues a verifiable receipt only for persisted bytes, recoverable after reopen', async () => {
    const { author, snapshot, vault, id } = await fixture();
    const signer = await device();
    const store = open();
    const writeGrant = nonce();
    const writeOnly: RevisionAccess = (target, peer, action) =>
        target === vault && peer === author.publicKey && action === 'write' ? writeGrant : undefined;
    const node = revisionNode(store, signer, vault, writeOnly);
    const request = expectRevisionReceipt(signer.publicKey, snapshot.revision);
    expect(await request.accept(await node.put(author.publicKey, request.requestId, snapshot))).toBe(true);
    // The receiver verifies persisted bytes under the write grant without granting read access.
    await expect(node.read(author.publicKey, id)).rejects.toThrow('access denied');
    await expect(node.history(author.publicKey)).rejects.toThrow('access denied');
    store.close();
    await fails('closed', () => store.read(vault, id));
    await fails('closed', () => node.stored(author.publicKey, nonce(), snapshot.revision));
    const reopened = open();
    const restarted = revisionNode(reopened, signer, vault, writeOnly);
    const retry = expectRevisionReceipt(signer.publicKey, snapshot.revision);
    const receipt = await restarted.stored(author.publicKey, retry.requestId, snapshot.revision);
    if (!receipt) throw Error('missing receipt after reopen');
    expect(await retry.accept(receipt)).toBe(true);
    const first = await reopened.read(vault, id);
    expect(first).toEqual(snapshot);
    if (!first) throw Error('missing snapshot');
    new Uint8Array(first.bytes).fill(0);
    expect(await reopened.read(vault, id)).toEqual(snapshot);
    expect(await reopened.read(nonce(), id)).toBeUndefined();
    expect(await reopened.list(vault)).toEqual([snapshot.revision]);
    expect(await reopened.list(nonce())).toEqual([]);
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: snapshot.bytes.byteLength });
});

test('a replacement grant cannot commit an earlier upload in the SQLite transaction', async () => {
    const { author, snapshot, vault, id } = await fixture();
    const signer = await device();
    const store = open();
    const observer = open();
    let writeGrant = nonce();
    const node = revisionNode({
        ...store,
        putIfAbsent(value, guard) {
            return store.putIfAbsent(value, () => {
                writeGrant = nonce();
                guard();
            });
        }
    }, signer, vault, (target, peer, action) =>
        target === vault && peer === author.publicKey && action === 'write' ? writeGrant : undefined);
    await fails('access-denied', () => node.put(author.publicKey, nonce(), snapshot));
    expect(await observer.read(vault, id)).toBeUndefined();
    expect(await observer.list(vault)).toEqual([]);
});

test('concurrent handles preserve the first signature, deduplicate retries and keep both forks', async () => {
    const { author, snapshot, input, vault, id } = await fixture();
    const a = open(), b = open();
    const retry = { revision: await signRevision(author, input, snapshot.bytes), bytes: snapshot.bytes };
    expect(retry.revision.revisionId).toBe(id);
    expect(retry.revision.signature).not.toBe(snapshot.revision.signature);
    await Promise.all([a.putIfAbsent(snapshot, allow), b.putIfAbsent(retry, allow)]);
    const winner = await a.read(vault, id);
    if (!winner) throw Error('both concurrent writes lost');
    expect([snapshot, retry]).toContainEqual(winner);
    await Promise.all([b.putIfAbsent(snapshot, allow), a.putIfAbsent(retry, allow)]);
    expect(await b.read(vault, id)).toEqual(winner);
    await Promise.all([a, b].map(async (store, i) => {
        const bytes = Uint8Array.of(i).buffer;
        const revision = await signRevision(author, { ...input, parents: [id] }, bytes);
        await store.putIfAbsent({ revision, bytes }, allow);
    }));
    expect(await a.list(vault)).toHaveLength(3);
    expect(await checkStore(directory)).toEqual({ revisions: 3, bytes: 7 });
    expect(storeStatus(directory)).toEqual({ vaults: 1, revisions: 3, bytes: 7 });
});

test('a revoked commit rolls back and corrupt input never enters the store', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    const observer = open();
    let checked = false;
    await fails('access-denied', () => store.putIfAbsent(snapshot, () => {
        checked = true;
        throw Error('revoked');
    }));
    expect(checked).toBe(true);
    await fails('access-denied', () => store.putIfAbsent(snapshot, async () => { throw Error('too late'); }));
    expect(await observer.read(vault, id)).toBeUndefined();
    await fails('invalid-snapshot', () => store.putIfAbsent({ ...snapshot, bytes: Uint8Array.of(1).buffer }, allow));
    await fails('invalid-id', () => store.read(vault, '../x'));
    expect(await checkStore(directory)).toEqual({ revisions: 0, bytes: 0 });
    await store.putIfAbsent(snapshot, allow);
    expect(await observer.read(vault, id)).toEqual(snapshot);
});

test('a revoked guard cannot inspect, write to or close the same handle', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    const nested: Promise<void>[] = [];
    await fails('access-denied', () => store.putIfAbsent(snapshot, () => {
        nested.push(fails('busy', () => store.read(vault, id)));
        nested.push(fails('busy', () => store.list(vault)));
        nested.push(fails('busy', () => store.putIfAbsent(snapshot, allow)));
        nested.push(fails('busy', () => store.close()));
        throw Error('revoked');
    }));
    expect(nested).toHaveLength(4);
    await Promise.all(nested);
    expect(await store.read(vault, id)).toBeUndefined();
    expect(await store.list(vault)).toEqual([]);
    await store.putIfAbsent(snapshot, allow);
    expect(await store.read(vault, id)).toEqual(snapshot);
});

test('extended SQLite failures retain their primary classification without leaking details', () => {
    for (const [code, errno, expected] of [
        ['SQLITE_FULL', 13, 'storage-full'],
        ['SQLITE_READONLY_ROLLBACK', 776, 'recovery-required'],
        ['SQLITE_BUSY_RECOVERY', 261, 'busy'],
        ['SQLITE_BUSY_SNAPSHOT', 517, 'busy'],
        ['SQLITE_LOCKED_SHAREDCACHE', 262, 'busy'],
        ['SQLITE_CORRUPT_INDEX', 779, 'integrity'],
        ['SQLITE_CONSTRAINT_PRIMARYKEY', 1555, 'integrity'],
        ['SQLITE_CONSTRAINT_UNIQUE', 2067, 'integrity'],
        ['SQLITE_IOERR_READ', 266, 'io']
    ] as const) {
        const error = storageError({ name: 'SQLiteError', code, errno, message: 'private path' });
        expect(error).toBeInstanceOf(StorageError);
        expect(error.code).toBe(expected);
        expect(error.message).toBe(expected);
        expect(storageError({ name: 'SQLiteError', errno }).code).toBe(expected);
        expect(storageError({ code }).code).toBe(expected);
    }
    expect(storageError({ code: 'EIO', errno: 5 }).code).toBe('io');
    expect(storageError({ code: 'EACCES', errno: 13 }).code).toBe('unsafe-path');
    expect(storageError({ code: 'ENOSPC' }).code).toBe('storage-full');
    expect(storageError({ code: 'EDQUOT' }).code).toBe('storage-full');
});

test('database contention is bounded and the blocked writer can retry', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    const writer = new Database(database, { readwrite: true });
    try {
        writer.exec('BEGIN IMMEDIATE');
        await fails('busy', () => store.putIfAbsent(snapshot, allow));
        writer.exec('ROLLBACK');
    } finally { writer.close(); }
    expect(await store.read(vault, id)).toBeUndefined();
    await store.putIfAbsent(snapshot, allow);
    expect(await store.read(vault, id)).toEqual(snapshot);
});

test('valid signed metadata cannot be moved to another revision or vault key', async () => {
    const { snapshot, vault } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const db = new Database(database, { readwrite: true });
    try {
        const otherId = nonce();
        db.query('UPDATE revisions SET revisionId=?').run(otherId);
        await fails('integrity', () => store.read(vault, otherId));
        await fails('integrity', () => store.list(vault));
        const otherVault = nonce();
        db.query('UPDATE revisions SET vaultId=?, revisionId=?').run(otherVault, snapshot.revision.revisionId);
        await fails('integrity', () => store.list(otherVault));
        await fails('integrity', () => checkStore(directory));
    } finally { db.close(); }
});

test('a corrupt persisted winner fails both readback and retries without replacing the record', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const db = new Database(database, { readwrite: true });
    try {
        db.exec("UPDATE revisions SET ciphertext=x'01020304'");
        await fails('integrity', () => store.read(vault, id));
        await fails('integrity', () => store.putIfAbsent(snapshot, allow));
        await fails('integrity', () => checkStore(directory));
        expect(db.query('SELECT hex(ciphertext) AS data FROM revisions').get()).toEqual({ data: '01020304' });
        db.exec("UPDATE revisions SET metadata='{}'");
        await fails('integrity', () => store.list(vault));
        await fails('integrity', () => checkStore(directory));
    } finally { db.close(); }
});

test('the maximum signed parent list remains readable within the metadata bound', async () => {
    const { author, vault, snapshot: { bytes } } = await fixture();
    const revision = await signRevision(author, {
        vaultId: vault, parents: Array.from({ length: 64 }, () => nonce()), timestamp: Number.MAX_SAFE_INTEGER
    }, bytes);
    const store = open();
    await store.putIfAbsent({ revision, bytes }, allow);
    expect(await store.list(vault)).toEqual([revision]);
    expect(await store.read(vault, revision.revisionId)).toEqual({ revision, bytes });
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: bytes.byteLength });
});

test('oversized metadata is rejected even if it would parse as valid signed JSON', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const db = new Database(database, { readwrite: true });
    try {
        db.exec("UPDATE revisions SET metadata=metadata || printf('%8192s', '')");
        expect(readRecord(db, vault, id)?.metadata).toBeNull();
        expect(listMetadata(db, vault)).toEqual([{ revisionId: id, metadata: null }]);
        await fails('integrity', () => store.read(vault, id));
        await fails('integrity', () => store.list(vault));
        await fails('integrity', () => checkStore(directory));
        await fails('integrity', () => store.putIfAbsent(snapshot, allow));
    } finally { db.close(); }
});

test('SQLite withholds oversized ciphertext without hiding the row or changing its metadata', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const db = new Database(database, { readwrite: true });
    try {
        db.exec('UPDATE revisions SET ciphertext=zeroblob(32 * 1024 * 1024 + 1)');
        expect(readRecord(db, vault, id)?.ciphertext).toBeNull();
        expect(await store.list(vault)).toEqual([snapshot.revision]);
        await fails('integrity', () => store.read(vault, id));
        await fails('integrity', () => checkStore(directory));
        await fails('integrity', () => store.putIfAbsent(snapshot, allow));
        expect(db.query('SELECT length(ciphertext) AS size FROM revisions').get()).toEqual({ size: 32 * 1024 * 1024 + 1 });
    } finally { db.close(); }
});

test('private permissions, exclusive initialization and no implicit creation', async () => {
    await fails('missing', () => checkStore(directory));
    initStore(directory);
    await fails('already-exists', () => initStore(directory));
    for (const path of [directory, database, config]) {
        const mode = path === directory ? 0o700 : 0o600;
        expect(statSync(path).mode & 0o777).toBe(mode);
        chmodSync(path, mode | 0o040);
        await fails('unsafe-path', () => openStore(directory));
        chmodSync(path, mode);
    }
    rmSync(database);
    await fails('missing', () => openStore(directory));
    expect(() => statSync(database)).toThrow();
});

test('rejects symlinks, hard links and swapped or malformed configuration', async () => {
    initStore(directory);
    const other = join(root, 'other');
    initStore(other);
    const alias = join(root, 'alias');
    symlinkSync(directory, alias);
    await fails('unsafe-path', () => openStore(alias));
    const extra = join(root, 'extra');
    linkSync(database, extra);
    await fails('unsafe-path', () => openStore(directory));
    rmSync(extra);
    writeFileSync(config, readFileSync(join(other, 'config.json')));
    await fails('invalid-config', () => openStore(directory));
    writeFileSync(config, '{');
    await fails('invalid-config', () => openStore(directory));
    rmSync(config);
    symlinkSync(join(other, 'config.json'), config);
    await fails('unsafe-path', () => openStore(directory));
});

test('status counts distinct vaults and embedded zero bytes without modifying storage', async () => {
    const { author, input, snapshot } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const revision = await signRevision(author, { ...input, vaultId: nonce() }, snapshot.bytes);
    await store.putIfAbsent({ revision, bytes: snapshot.bytes }, allow);
    store.close();
    const before = readFileSync(database);
    expect(storeStatus(directory)).toEqual({ vaults: 2, revisions: 2, bytes: 10 });
    expect(readFileSync(database)).toEqual(before);
});

function run(...args: string[]) {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args], { timeout: 3000 });
    return { status: child.exitCode, out: child.stdout.toString(), error: child.stderr.toString() };
}

test('local CLI validates arguments, verifies disk contents and redacts native errors', () => {
    expect(run('serve', directory).status).toBe(2);
    expect(run('start').status).toBe(2);
    expect(run('rebuild', directory).status).toBe(2);
    expect(run('rebuild', directory, '-')).toMatchObject({ status: 2, out: '' });
    expect(run('start', directory)).toEqual({
        status: 1, out: '', error: 'Storage operation failed (missing).\n'
    });
    expect(run('init', directory).status).toBe(0);
    expect(run('status', directory)).toEqual({
        status: 0, out: 'Stored: 0 vaults, 0 revisions, 0 ciphertext bytes.\n', error: ''
    });
    expect(run('status', directory, 'extra').status).toBe(2);
    const destination = join(root, 'rebuilt');
    expect(run('rebuild', directory, destination)).toEqual({
        status: 0, out: 'Rebuilt and verified 0 revisions and 0 ciphertext bytes.\n', error: ''
    });
    expect(run('check', destination)).toEqual(run('check', directory));
    expect(run('rebuild', directory, destination)).toEqual({
        status: 1, out: '', error: 'Storage operation failed (already-exists).\n'
    });
    expect(run('check', directory)).toEqual({
        status: 0, out: 'Verified 0 signed revisions and 0 ciphertext bytes.\n', error: ''
    });
    const saved = readFileSync(config);
    writeFileSync(config, '{}');
    expect(run('start', directory)).toEqual({
        status: 1, out: '', error: 'Storage operation failed (invalid-config).\n'
    });
    writeFileSync(config, saved);
    writeFileSync(database, 'damaged synthetic data');
    const failure = run('check', directory);
    expect(run('status', directory)).toEqual(failure);
    expect(failure.status).toBe(1);
    expect(failure.out).toBe('');
    expect(failure.error).toBe('Storage operation failed (integrity).\n');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`local monitor reports external commits and closes on ${signal}`, async () => {
        const { snapshot } = await fixture();
        const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'watch', directory], {
            stdout: 'pipe', stderr: 'pipe'
        });
        const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
        const output = lines[Symbol.asyncIterator]();
        const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
        try {
            expect((await output.next()).value).toBe('Stored: 0 vaults, 0 revisions, 0 ciphertext bytes.');
            const writer = open();
            await writer.putIfAbsent(snapshot, allow);
            writer.close();
            expect((await output.next()).value).toBe('Stored: 1 vault, 1 revision, 5 ciphertext bytes.');
            child.kill(signal);
            expect(await child.exited).toBe(0);
            expect(await new Response(child.stderr).text()).toBe('');
            expect(storeStatus(directory)).toEqual({ vaults: 1, revisions: 1, bytes: 5 });
        } finally {
            clearTimeout(deadline);
            lines.close();
            if (child.exitCode === null) child.kill('SIGKILL');
            await child.exited;
        }
    }, 10000);
}

test('a rebuilt store preserves forks byte for byte and reopens independently', async () => {
    const { author, input, snapshot, vault, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const forks = [];
    for (const n of [1, 2]) {
        const bytes = Uint8Array.of(n, 0, 255).buffer;
        const revision = await signRevision(author, { ...input, parents: [id] }, bytes);
        await store.putIfAbsent({ revision, bytes }, allow);
        forks.push({ revision, bytes });
    }
    store.close();
    const before = readFileSync(database);
    const destination = join(root, "rebuilt 'copy'");
    expect(await rebuildStore(directory, destination)).toEqual({ revisions: 3, bytes: 11 });
    expect(readFileSync(database)).toEqual(before);
    expect(readFileSync(join(destination, 'config.json'))).not.toEqual(readFileSync(config));
    const copy = openStore(destination);
    handles.push(copy);
    for (const item of [snapshot, ...forks]) {
        expect(await copy.read(vault, item.revision.revisionId)).toEqual(item);
    }
    const bytes = Uint8Array.of(3).buffer;
    const parents = forks.map(item => item.revision.revisionId);
    const revision = await signRevision(author, { ...input, parents }, bytes);
    await copy.putIfAbsent({ revision, bytes }, allow);
    copy.close();
    expect(await checkStore(destination)).toEqual({ revisions: 4, bytes: 12 });
    expect(await checkStore(directory)).toEqual({ revisions: 3, bytes: 11 });
});

test('a failed rebuild never publishes a partial store or changes the source', async () => {
    const { snapshot } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    store.close();
    const db = new Database(database, { readwrite: true });
    try { db.exec("UPDATE revisions SET ciphertext=x'FF'"); } finally { db.close(); }
    const before = readFileSync(database);
    const destination = join(root, 'incomplete');
    await fails('already-exists', () => rebuildStore(directory, directory));
    await fails('unsafe-path', () => rebuildStore(directory, join(directory, 'nested')));
    await fails('integrity', () => rebuildStore(directory, destination));
    expect(existsSync(join(destination, 'config.json'))).toBe(false);
    await fails('missing', () => openStore(destination));
    await fails('already-exists', () => rebuildStore(directory, destination));
    expect(readFileSync(database)).toEqual(before);
});

test('a writer interrupted before commit leaves the previous revision recoverable', async () => {
    const { snapshot, vault, id } = await fixture();
    const writer = open();
    await writer.putIfAbsent(snapshot, allow);
    writer.close();

    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, 'interrupted-writer.ts'), directory],
        { timeout: 10000 });
    expect(child.signalCode).toBe('SIGKILL');
    expect(statSync(database + '-journal').size).toBeGreaterThan(0);
    await fails('recovery-required', () => checkStore(directory));
    const cli = join(import.meta.dir, '../src/cli.ts');
    const check = Bun.spawnSync([process.execPath, cli, 'check', directory]);
    expect(check.exitCode).toBe(1);
    expect(check.stderr.toString()).toContain('recover <directory>');
    expect(existsSync(database + '-journal')).toBe(true);
    const result = Bun.spawnSync([process.execPath, cli, 'recover', directory]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe('');
    expect(existsSync(database + '-journal')).toBe(false);
    const recovered = open();
    expect(await recovered.read(vault, id)).toEqual(snapshot);
    recovered.close();
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: snapshot.bytes.byteLength });
}, 15000);

test('a legacy store can migrate to split directories and back to a separate copy', async () => {
    const { snapshot, vault, id } = await fixture();
    const writer = open();
    await writer.putIfAbsent(snapshot, allow);
    writer.close();
    const state = join(root, 'node state'), data = join(root, 'node data'), copy = join(root, 'copy');
    expect(run('rebuild', directory, state, '--output-data-dir', data).status).toBe(0);
    expect(existsSync(join(state, 'config.json'))).toBe(true);
    expect(existsSync(join(state, 'revisions.sqlite'))).toBe(false);
    expect(existsSync(join(data, 'config.json'))).toBe(false);
    expect(existsSync(join(data, 'revisions.sqlite'))).toBe(true);
    expect(run('status', state, '--data-dir', data)).toEqual(run('status', directory));
    expect(run('check', state, '--data-dir', data)).toEqual(run('check', directory));
    await fails('invalid-config', () => openStore({ state, data: directory }));
    await fails('invalid-config', () => openStore({ state: directory, data }));
    expect(run('rebuild', state, copy, '--data-dir', data).status).toBe(0);
    const reopened = openStore(copy);
    handles.push(reopened);
    expect(await reopened.read(vault, id)).toEqual(snapshot);
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: 5 });
});

test('split directory setup rejects ambiguous paths without creating a partial layout', async () => {
    const state = join(root, 'state'), data = join(root, 'data');
    expect(run('init', state, '--data-dir').status).toBe(2);
    expect(run('init', state, '--output-data-dir', data).status).toBe(2);
    expect(run('init', state, '--data-dir', data, '--data-dir', directory).status).toBe(2);
    await fails('unsafe-path', () => initStore({ state, data: state }));
    expect(run('init', state, '--data-dir', state + '/.')).toMatchObject({ status: 1, out: '' });
    await fails('unsafe-path', () => initStore({ state, data: join(state, 'nested') }));
    expect(existsSync(state)).toBe(false);
    expect(existsSync(data)).toBe(false);
    initStore(directory);
    await fails('unsafe-path', () => openStore({ state: directory, data: directory }));
    expect(await checkStore(directory)).toEqual({ revisions: 0, bytes: 0 });
    expect(run('init', state, '--data-dir', data).status).toBe(0);
    const fresh = join(root, 'fresh');
    await fails('already-exists', () => initStore({ state, data: fresh }));
    expect(existsSync(fresh)).toBe(false);
    await fails('unsafe-path', () => rebuildStore({ state, data }, join(data, 'nested')));
    expect(await checkStore({ state, data })).toEqual({ revisions: 0, bytes: 0 });
});

test('replacing the database retires the old handle without modifying either file', async () => {
    const { snapshot, vault, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const old = join(root, 'original.sqlite');
    const original = readFileSync(database);
    renameSync(database, old);
    writeFileSync(database, original, { mode: 0o600 });
    await fails('store-changed', () => store.read(vault, id));
    await fails('store-changed', () => store.list(vault));
    await fails('store-changed', () => store.putIfAbsent(snapshot, allow));
    store.close();
    expect(readFileSync(old)).toEqual(original);
    expect(readFileSync(database)).toEqual(original);
    expect(await open().read(vault, id)).toEqual(snapshot);
});

test('a configuration change before commit rolls back and requires a fresh handle', async () => {
    const { snapshot } = await fixture();
    const store = open();
    const original = readFileSync(config);
    await fails('store-changed', () => store.putIfAbsent(snapshot, () => {
        writeFileSync(config, '{}');
    }));
    writeFileSync(config, original);
    await fails('store-changed', () => store.putIfAbsent(snapshot, allow));
    store.close();
    expect(await checkStore(directory)).toEqual({ revisions: 0, bytes: 0 });
});

test('an in-place configuration restore with the same size and timestamp retires a pending writer', async () => {
    const { snapshot } = await fixture();
    const other = join(root, 'other');
    initStore(other);
    const original = readFileSync(config);
    const restored = readFileSync(join(other, 'config.json'));
    expect(restored).not.toEqual(original);
    expect(restored.byteLength).toBe(original.byteLength);
    const time = 1_700_000_000;
    utimesSync(config, time, time);
    const before = statSync(config, { bigint: true });
    const store = open();
    await fails('store-changed', () => store.putIfAbsent(snapshot, () => {
        writeFileSync(config, restored);
        utimesSync(config, time, time);
    }));
    const after = statSync(config, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(readFileSync(config)).toEqual(restored);
    writeFileSync(config, original);
    utimesSync(config, time, time);
    await fails('store-changed', () => store.putIfAbsent(snapshot, allow));
    store.close();
    expect(await checkStore(directory)).toEqual({ revisions: 0, bytes: 0 });
});

test('monitor exits after the store directory is replaced even without another commit', async () => {
    initStore(directory);
    const controller = new AbortController();
    const monitor = watchStore(directory, controller.signal);
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
        expect((await monitor.next()).value).toEqual({ vaults: 0, revisions: 0, bytes: 0 });
        renameSync(directory, join(root, 'original'));
        initStore(directory);
        await fails('store-changed', () => monitor.next());
    } finally {
        clearTimeout(timeout);
        controller.abort();
        await monitor.return(undefined);
    }
});

for (const change of ['database', 'state directory', 'row'] as const) {
    test(`rebuilding refuses to publish after an external change to the destination ${change}`, async () => {
        const { snapshot } = await fixture();
        const writer = open();
        await writer.putIfAbsent(snapshot, allow);
        writer.close();
        const state = join(root, 'new-state'), data = join(root, 'new-data');
        const target = join(data, 'revisions.sqlite');
        // Rebuild has staged the SQLite copy and yielded for the first revision check.
        const rebuilding = rebuildStore(directory, { state, data });
        if (change === 'database') {
            renameSync(target, join(data, 'moved.sqlite'));
            writeFileSync(target, 'external contents', { mode: 0o600 });
        } else if (change === 'state directory') {
            renameSync(state, join(root, 'old-state'));
            mkdirSync(state, { mode: 0o700 });
        } else {
            const external = new Database(target, { readwrite: true });
            try { external.exec('DELETE FROM revisions'); } finally { external.close(); }
        }
        await fails('store-changed', () => rebuilding);
        expect(existsSync(join(state, 'config.json'))).toBe(false);
        if (change === 'database') expect(readFileSync(target, 'utf8')).toBe('external contents');
        expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: 5 });
    });
}

test('history separates complete forks from missing ancestors and their descendants across restarts', async () => {
    const { author, input, snapshot, id } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    const branch = async (value: number, parents: string[], vaultId = input.vaultId) => {
        const bytes = Uint8Array.of(value).buffer;
        const revision = await signRevision(author, { vaultId, parents, timestamp: 42 }, bytes);
        return { revision, bytes };
    };
    const left = await branch(1, [id]), right = await branch(2, [id]);
    const missing = await branch(3, [left.revision.revisionId]);
    const pending = await branch(4, [missing.revision.revisionId]);
    const descendant = await branch(5, [pending.revision.revisionId]);
    const sibling = await branch(6, [missing.revision.revisionId]);
    const other = await branch(7, [], nonce());
    for (const item of [descendant, right, left, sibling, pending, other]) await store.putIfAbsent(item, allow);
    store.close();
    expect(await storeHistory(directory)).toEqual({ vaults: 2, forkedVaults: 1, heads: 3, pending: 3, missing: 1 });
    expect(run('history', directory)).toEqual({
        status: 0, error: '',
        out: 'Vaults: 2. Forked vaults: 1. Complete heads: 3. Pending revisions: 3. Missing parents: 1.\n'
    });
    const reopened = open();
    await reopened.putIfAbsent(missing, allow);
    expect(await storeHistory(directory)).toEqual({ vaults: 2, forkedVaults: 1, heads: 4, pending: 0, missing: 0 });
    const merged = await branch(8, [right, sibling, descendant].map(item => item.revision.revisionId));
    await reopened.putIfAbsent(merged, allow);
    expect(await storeHistory(directory)).toEqual({ vaults: 2, forkedVaults: 0, heads: 2, pending: 0, missing: 0 });
});

for (const [name, inspect] of [['checkStore', checkStore], ['recoverStore', recoverStore]] as const) {
    test(`${name} reports busy during a concurrent append and sees both revisions on retry`, async () => {
        const { author, input, snapshot, vault, id } = await fixture();
        const store = open();
        await store.putIfAbsent(snapshot, allow);
        const bytes = Uint8Array.of(7, 0);
        const revision = await signRevision(author, { ...input, parents: [id] }, bytes.buffer);
        const writer = connect(database, false);
        try {
            // Inspection has listed the keys and yielded on the first record.
            // Commit synchronously on a second connection before it resumes.
            const scan = inspect(directory);
            writer.transaction(() => {
                writer.run('INSERT INTO revisions (vaultId, revisionId, metadata, ciphertext) VALUES (?,?,?,?)',
                    [vault, revision.revisionId, JSON.stringify(revision), bytes]);
                recordReceipt(writer, vault, revision.revisionId, bytes.byteLength);
            }).immediate();
            await fails('busy', () => scan);
        } finally { writer.close(); }
        expect(await inspect(directory)).toEqual({ revisions: 2, bytes: snapshot.bytes.byteLength + bytes.byteLength });
        expect(await store.read(vault, revision.revisionId)).toEqual({ revision, bytes: bytes.buffer });
    });

    test(`${name} reports busy when a concurrent change invalidates a later read`, async () => {
        const { author, input, snapshot, id } = await fixture();
        const store = open();
        const bytes = Uint8Array.of(3).buffer;
        const revision = await signRevision(author, { ...input, parents: [id] }, bytes);
        await store.putIfAbsent(snapshot, allow);
        await store.putIfAbsent({ revision, bytes }, allow);
        const writer = connect(database, false);
        try {
            const scan = inspect(directory);
            // Whichever record was read first, the next one has changed.
            writer.exec("UPDATE revisions SET metadata='{}'");
            await fails('busy', () => scan);
        } finally { writer.close(); }
        // An unchanged second scan must still diagnose the damaged records.
        await fails('integrity', () => inspect(directory));
    });
}

test('history refuses mixed snapshots and never counts an invalid record as a branch', async () => {
    initStore(directory);
    expect(await storeHistory(directory)).toEqual({ vaults: 0, forkedVaults: 0, heads: 0, pending: 0, missing: 0 });
    const author = await device();
    const bytes = Uint8Array.of(1).buffer;
    const revision = await signRevision(author, { vaultId: nonce(), parents: [], timestamp: 1 }, bytes);
    const store = open();
    await store.putIfAbsent({ revision, bytes }, allow);
    store.close();
    const reader = storeHistory(directory);
    const db = new Database(database, { readwrite: true });
    try {
        db.exec("UPDATE revisions SET metadata='{}'");
        await fails('busy', () => reader);
        await fails('integrity', () => storeHistory(directory));
        expect(run('history', directory)).toEqual({
            status: 1, out: '', error: 'Storage operation failed (integrity).\n'
        });
    } finally { db.close(); }
});

test('a competing configuration is never replaced by the rebuild publisher', async () => {
    const { snapshot } = await fixture();
    const store = open();
    await store.putIfAbsent(snapshot, allow);
    store.close();
    const target = join(root, 'rebuilt');
    const rebuilding = rebuildStore(directory, target);
    const external = join(target, 'config.json');
    writeFileSync(external, 'other configuration', { flag: 'wx', mode: 0o600 });
    await fails('already-exists', () => rebuilding);
    expect(readFileSync(external, 'utf8')).toBe('other configuration');
    expect(existsSync(config + '.pending')).toBe(false);
    expect(statSync(config).nlink).toBe(1);
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: 5 });
});

test('vault history isolates missing parents, survives retries and rejects a stale read', async () => {
    const { author, input, snapshot, vault, id } = await fixture();
    await fails('invalid-id', () => storeVaultHistory(directory, ''));
    expect(await storeVaultHistory(directory, vault)).toEqual({ heads: [], pending: [], missing: [] });
    const bytes = Uint8Array.of(8).buffer;
    const revision = await signRevision(author, { ...input, parents: [id] }, bytes);
    const child = { revision, bytes };
    const store = open();
    await store.putIfAbsent(child, allow);
    await store.putIfAbsent(child, allow);
    const other = nonce();
    await store.putIfAbsent({ revision: await signRevision(author, { ...input, vaultId: other }, bytes), bytes }, allow);
    store.close();
    expect(await storeVaultHistory(directory, vault)).toEqual({
        heads: [], pending: [revision.revisionId], missing: [id]
    });
    const reopened = open();
    const scan = storeVaultHistory(directory, vault);
    const db = new Database(database, { readwrite: true });
    try {
        db.run('DELETE FROM revisions WHERE vaultId=?', [other]);
        await fails('busy', () => scan);
    } finally { db.close(); }
    await reopened.putIfAbsent(snapshot, allow);
    await reopened.putIfAbsent(child, allow);
    expect(await storeVaultHistory(directory, vault)).toEqual({
        heads: [revision.revisionId], pending: [], missing: []
    });
    expect(storeStatus(directory).revisions).toBe(2);
});

async function recoveryFixture() {
    const { author, input, snapshot, vault, id } = await fixture();
    const backup = join(root, 'backup');
    initStore(backup);
    const source = openStore(backup);
    handles.push(source);
    const target = open();
    async function child(value: number, parents: string[], vaultId = vault) {
        const bytes = Uint8Array.of(value).buffer;
        const revision = await signRevision(author, { ...input, vaultId, parents }, bytes);
        return { revision, bytes };
    }
    const middle = await child(1, [id]);
    const parent = middle.revision.revisionId;
    const first = await child(2, [parent]);
    const second = await child(3, [parent]);
    const unrelated = await child(4, [id]);
    await source.putIfAbsent(unrelated, allow);
    await source.putIfAbsent(middle, allow);
    await target.putIfAbsent(second, allow);
    await target.putIfAbsent(first, allow);
    const tips = [first.revision.revisionId, second.revision.revisionId];
    return { backup, source, target, snapshot, vault, id, parent, middle, tips, unrelated, child };
}

test('repair planning finds shared ancestry once and excludes unrelated backup branches', async () => {
    const { backup, source, target, snapshot, vault, id, parent } = await recoveryFixture();
    const plan = () => planHistoryRepair(directory, backup, vault);
    const before = readFileSync(database);
    expect(await plan()).toEqual({ required: [parent], unavailable: [id] });
    await source.putIfAbsent(snapshot, allow);
    expect(await plan()).toEqual({ required: [id, parent], unavailable: [] });
    expect(await planHistoryRepair(directory, backup, nonce())).toEqual({ required: [], unavailable: [] });
    expect(readFileSync(database)).toEqual(before);
    await target.putIfAbsent(snapshot, allow);
    expect(await plan()).toEqual({ required: [parent], unavailable: [] });
});

function damageBackupMetadata(backup: string, vault: string, id: string) {
    const path = join(backup, 'revisions.sqlite');
    const db = connect(path, false);
    try {
        const update = db.query("UPDATE revisions SET metadata='{}' WHERE vaultId=? AND revisionId=?");
        expect(update.run(vault, id).changes).toBe(1);
    } finally { db.close(); }
    return path;
}

test('repair can use a healthy chain when another branch in the backup has unreadable metadata', async () => {
    const { backup, source, target, snapshot, vault, id, parent, middle, unrelated, tips } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    source.close();
    const path = damageBackupMetadata(backup, vault, unrelated.revision.revisionId);
    const before = readFileSync(path);
    await fails('integrity', () => planVaultCompletion(directory, backup, vault));
    expect(await planHistoryRepair(directory, backup, vault)).toEqual({ required: [id, parent], unavailable: [] });
    expect(await repairVaultHistory(directory, backup, vault, allow)).toEqual({
        heads: tips.sort(), pending: [], missing: []
    });
    expect(await target.read(vault, parent)).toEqual(middle);
    expect(await target.read(vault, unrelated.revision.revisionId)).toBeUndefined();
    expect(readFileSync(path)).toEqual(before);
});

test('repair stops before writing if metadata in the required chain is unreadable', async () => {
    const { backup, source, snapshot, vault, id } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    source.close();
    damageBackupMetadata(backup, vault, id);
    const before = readFileSync(database);
    await fails('integrity', () => planHistoryRepair(directory, backup, vault));
    await fails('integrity', () => repairVaultHistory(directory, backup, vault, allow));
    expect(readFileSync(database)).toEqual(before);
});

test('history repair requires a complete backup and resumes after the last committed ancestor', async () => {
    const { backup, source, target, snapshot, vault, id, parent, middle, unrelated } = await recoveryFixture();
    const repair = (guard = allow) => repairVaultHistory(directory, backup, vault, guard);
    await fails('missing', () => repair());
    expect(storeStatus(directory).revisions).toBe(2);
    await source.putIfAbsent(snapshot, allow);
    source.close();
    target.close();
    let attempts = 0;
    await fails('access-denied', () => repair(() => {
        if (++attempts === 2) throw Error('interrupted');
    }));
    expect(attempts).toBe(2);
    expect(await planHistoryRepair(directory, backup, vault)).toEqual({ required: [parent], unavailable: [] });
    const result = await repair();
    expect(result.heads).toHaveLength(2);
    expect(result.pending).toEqual([]);
    expect(result.missing).toEqual([]);
    const reopened = open();
    expect(await reopened.read(vault, id)).toEqual(snapshot);
    expect(await reopened.read(vault, parent)).toEqual(middle);
    expect(await reopened.read(vault, unrelated.revision.revisionId)).toBeUndefined();
    expect(await repair(() => { throw Error('unexpected write'); })).toEqual(result);
    expect(storeStatus(directory).revisions).toBe(4);
    expect(storeStatus(backup).revisions).toBe(3);
});

test('a changed backup interrupts history repair before another parent is copied', async () => {
    const { backup, source, snapshot, vault, parent, unrelated } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    const db = new Database(join(backup, 'revisions.sqlite'), { readwrite: true });
    try {
        await fails('busy', () => repairVaultHistory(directory, backup, vault, () => {
            db.run('DELETE FROM revisions WHERE revisionId=?', [unrelated.revision.revisionId]);
        }));
        expect(await open().read(vault, parent)).toBeUndefined();
        expect(storeStatus(directory).revisions).toBe(2);
    } finally { db.close(); }
});

test('a killed repair process resumes from persisted ancestry after reopening SQLite', async () => {
    const { backup, source, target, snapshot, vault, id, parent, middle } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    source.close();
    target.close();
    const original = readFileSync(join(backup, 'revisions.sqlite'));
    const child = Bun.spawnSync([
        process.execPath, join(import.meta.dir, 'interrupted-repair.ts'), directory, backup, vault
    ], { timeout: 10000 });
    expect(child.signalCode).toBe('SIGKILL');
    const reopened = open();
    expect(await reopened.read(vault, id)).toEqual(snapshot);
    expect(await reopened.read(vault, parent)).toBeUndefined();
    reopened.close();
    let attempts = 0;
    const repaired = await repairVaultHistory(directory, backup, vault, () => { attempts++; });
    expect(attempts).toBe(1);
    expect(repaired.heads).toHaveLength(2);
    expect(repaired.missing).toEqual([]);
    expect(repaired.pending).toEqual([]);
    expect(await open().read(vault, parent)).toEqual(middle);
    expect((await checkStore(directory)).revisions).toBe(4);
    expect(readFileSync(join(backup, 'revisions.sqlite'))).toEqual(original);
}, 15000);

test('completion requires all shared ancestors before copying even an independent branch', async () => {
    const { backup, source, vault, id, parent, unrelated, child } = await recoveryFixture();
    const independent = await child(5, []);
    await source.putIfAbsent(independent, allow);
    const before = readFileSync(database);
    const plan = await planVaultCompletion(directory, backup, vault);
    expect(plan.unavailable).toEqual([id]);
    const required = [parent, unrelated.revision.revisionId, independent.revision.revisionId];
    expect([...plan.required].sort()).toEqual(required.sort());
    let attempts = 0;
    await fails('missing', () => completeVaultHistory(directory, backup, vault, () => { attempts++; }));
    expect(attempts).toBe(0);
    expect(readFileSync(database)).toEqual(before);
});

test('completion adds source branches to an already complete vault without touching other vaults', async () => {
    const { backup, source, target, snapshot, vault, middle, tips, unrelated, child } = await recoveryFixture();
    // Only the target has the common root. Repair has nothing to do here.
    await target.putIfAbsent(snapshot, allow);
    await target.putIfAbsent(middle, allow);
    const independent = await child(5, []);
    await source.putIfAbsent(independent, allow);
    const other = nonce();
    const targetOnly = await child(6, [], other);
    await target.putIfAbsent(targetOnly, allow);
    await source.putIfAbsent(await child(7, [], other), allow);
    const original = readFileSync(join(backup, 'revisions.sqlite'));
    const branches = [unrelated.revision.revisionId, independent.revision.revisionId];
    expect(await planHistoryRepair(directory, backup, vault)).toEqual({ required: [], unavailable: [] });
    const plan = await planVaultCompletion(directory, backup, vault);
    expect(plan.unavailable).toEqual([]);
    expect([...plan.required].sort()).toEqual(branches.sort());
    expect(await completeVaultHistory(directory, backup, vault, allow)).toEqual({
        copied: plan.required, heads: [...tips, ...branches].sort(), pending: [], missing: []
    });
    expect(await target.read(vault, unrelated.revision.revisionId)).toEqual(unrelated);
    expect(await target.read(vault, independent.revision.revisionId)).toEqual(independent);
    expect(await target.list(other)).toEqual([targetOnly.revision]);
    expect(await target.read(other, targetOnly.revision.revisionId)).toEqual(targetOnly);
    expect(readFileSync(join(backup, 'revisions.sqlite'))).toEqual(original);
});

test('completion resumes after a committed shared root and a second pass performs no writes', async () => {
    const { backup, source, target, snapshot, vault, id, parent, tips, unrelated } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    source.close();
    target.close();
    const plan = () => planVaultCompletion(directory, backup, vault);
    const complete = (guard = allow) => completeVaultHistory(directory, backup, vault, guard);
    const branch = unrelated.revision.revisionId;
    const initial = await plan();
    expect(initial.required[0]).toBe(id);
    expect(initial.required.slice(1).sort()).toEqual([parent, branch].sort());
    let attempts = 0;
    await fails('access-denied', () => complete(() => {
        if (++attempts === 2) throw Error('interrupted');
    }));
    expect(attempts).toBe(2);
    expect(await open().read(vault, id)).toEqual(snapshot);
    const remaining = await plan();
    expect([...remaining.required].sort()).toEqual([parent, branch].sort());
    expect(remaining.unavailable).toEqual([]);
    const finished = { heads: [...tips, branch].sort(), pending: [], missing: [] };
    expect(await complete()).toEqual({ ...finished, copied: remaining.required });
    expect(await storeVaultHistory(directory, vault)).toEqual(finished);
    expect(await plan()).toEqual({ required: [], unavailable: [] });
    const before = readFileSync(database);
    expect(await complete(() => { throw Error('unexpected write'); })).toEqual({ ...finished, copied: [] });
    expect(readFileSync(database)).toEqual(before);
});

test('an empty target accepts all source branches in dependency order and preserves every byte', async () => {
    const { backup, source, snapshot, vault, id, parent, middle, unrelated } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    const empty = join(root, 'empty');
    initStore(empty);
    const plan = await planVaultCompletion(empty, backup, vault);
    const heads = [parent, unrelated.revision.revisionId].sort();
    expect(plan.unavailable).toEqual([]);
    expect(plan.required[0]).toBe(id);
    expect(plan.required.slice(1).sort()).toEqual(heads);
    expect(await completeVaultHistory(empty, backup, vault, allow)).toEqual({
        copied: plan.required, heads, pending: [], missing: []
    });
    const reopened = openStore(empty);
    handles.push(reopened);
    for (const item of [snapshot, middle, unrelated]) {
        expect(await reopened.read(vault, item.revision.revisionId)).toEqual(item);
    }
    expect(storeStatus(empty).revisions).toBe(3);
});

function zeroTargetPayload(vault: string, id: string, size: number) {
    const db = new Database(database, { readwrite: true });
    try {
        const update = db.query('UPDATE revisions SET ciphertext=zeroblob(?) WHERE vaultId=? AND revisionId=?');
        expect(update.run(size, vault, id).changes).toBe(1);
    } finally { db.close(); }
}

for (const damage of ['empty', 'same-length replacement'] as const) {
    test(`completion rejects damaged target bytes before copying a new branch (${damage})`, async () => {
        const { backup, source, target, snapshot, vault, id, middle, unrelated } = await recoveryFixture();
        await source.putIfAbsent(snapshot, allow);
        await target.putIfAbsent(snapshot, allow);
        await target.putIfAbsent(middle, allow);
        const branch = unrelated.revision.revisionId;
        expect(await planVaultCompletion(directory, backup, vault)).toEqual({ required: [branch], unavailable: [] });

        // The common root is already indexed on both sides. Checking only
        // heads or the incoming branch would miss its damaged local copy.
        zeroTargetPayload(vault, id, damage === 'empty' ? 0 : snapshot.bytes.byteLength);
        const before = readFileSync(database);
        let attempts = 0;
        await fails('integrity', () => completeVaultHistory(directory, backup, vault, () => { attempts++; }));
        expect(attempts).toBe(0);
        expect(readFileSync(database)).toEqual(before);
        expect(await target.read(vault, branch)).toBeUndefined();
        expect(await source.read(vault, id)).toEqual(snapshot);
    });
}

test('repair refuses to extend a branch when a stored descendant is unreadable', async () => {
    const { backup, source, snapshot, vault, tips } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    zeroTargetPayload(vault, tips[0], 0);
    const before = readFileSync(database);
    await fails('integrity', () => repairVaultHistory(directory, backup, vault, allow));
    expect(readFileSync(database)).toEqual(before);
});

test('completion and repair check existing records even when the preview has no work', async () => {
    const { backup, source, target, snapshot, vault, id, middle, unrelated } = await recoveryFixture();
    await source.putIfAbsent(snapshot, allow);
    for (const record of [snapshot, middle, unrelated]) await target.putIfAbsent(record, allow);
    zeroTargetPayload(vault, id, 0);
    const before = readFileSync(database);
    expect(await planVaultCompletion(directory, backup, vault)).toEqual({ required: [], unavailable: [] });
    await fails('integrity', () => completeVaultHistory(directory, backup, vault, allow));
    expect(await planHistoryRepair(directory, backup, vault)).toEqual({ required: [], unavailable: [] });
    await fails('integrity', () => repairVaultHistory(directory, backup, vault, allow));
    expect(readFileSync(database)).toEqual(before);
});

test('completion ignores damaged target bytes in a different vault and leaves them untouched', async () => {
    const { backup, source, target, snapshot, vault, id, child } = await recoveryFixture();
    await target.putIfAbsent(snapshot, allow);
    zeroTargetPayload(vault, id, 0);
    const other = nonce();
    const parent = await child(5, [], other);
    await target.putIfAbsent(parent, allow);
    const incoming = await child(6, [parent.revision.revisionId], other);
    const head = incoming.revision.revisionId;
    await source.putIfAbsent(incoming, allow);
    expect(await completeVaultHistory(directory, backup, other, allow)).toEqual({
        copied: [head], heads: [head], pending: [], missing: []
    });
    expect(await target.read(other, parent.revision.revisionId)).toEqual(parent);
    expect(await target.read(other, head)).toEqual(incoming);
    await fails('integrity', () => target.read(vault, id));
});
