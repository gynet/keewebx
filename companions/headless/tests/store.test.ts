import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
    chmodSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { expectRevisionReceipt, revisionNode, signRevision, type RevisionAccess } from '@keewebx/sync/revision';
import { checkStore, initStore, openStore, StorageError, type StorageErrorCode } from '../src';
import { storageError } from '../src/errors';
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
        ['SQLITE_BUSY_RECOVERY', 261, 'busy'],
        ['SQLITE_BUSY_SNAPSHOT', 517, 'busy'],
        ['SQLITE_LOCKED_SHAREDCACHE', 262, 'busy'],
        ['SQLITE_CORRUPT_INDEX', 779, 'integrity'],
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

test('local CLI validates arguments, verifies disk contents and redacts native errors', () => {
    const run = (...args: string[]) => {
        const child = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args]);
        return { status: child.exitCode, out: child.stdout.toString(), error: child.stderr.toString() };
    };
    expect(run('serve', directory).status).toBe(2);
    expect(run('init', directory).status).toBe(0);
    expect(run('check', directory)).toEqual({
        status: 0, out: 'Verified 0 signed revisions and 0 ciphertext bytes.\n', error: ''
    });
    writeFileSync(database, 'damaged synthetic data');
    const failure = run('check', directory);
    expect(failure.status).toBe(1);
    expect(failure.out).toBe('');
    expect(failure.error).toBe('Storage operation failed (integrity).\n');
});
