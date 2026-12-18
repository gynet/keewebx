import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { prepareDirectory } from '../src/files';
import { createRevisions } from '../src/sqlite';
import { openReceiverStore, openStore, storeReceipt } from '../src/store';
import { seed, snapshots } from './cli-fixture';

let root: string, directory: string, database: string;
beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'receipt-read-'));
    directory = join(root, 'store');
    database = join(directory, 'revisions.sqlite');
});
afterEach(() => { rmSync(root, { recursive: true }); });

function edit(statement: string, revisionId: string) {
    const db = new Database(database, { readwrite: true });
    try { expect(db.query(statement).run(revisionId).changes).toBe(1); }
    finally { db.close(); }
}

test.each([
    ['a missing receipt', 'DELETE FROM receipts WHERE revisionId=?'],
    ['a mismatched length', 'UPDATE receipts SET bytes=bytes+1 WHERE revisionId=?'],
    ['an orphan receipt', 'DELETE FROM revisions WHERE revisionId=?']
])('a receiver rejects %s without blocking an unrelated lookup', async (_, statement) => {
    const make = await snapshots();
    const original = await make(nonce(), 1);
    const { vaultId, revisionId } = original.revision;
    const other = await make(vaultId, 2);
    await seed(directory, original, other);
    const receiver = openReceiverStore(directory);
    try {
        expect(await receiver.read(vaultId, revisionId)).toEqual(original);
        edit(statement, revisionId);
        const before = readFileSync(database);
        await expect(receiver.read(vaultId, revisionId)).rejects.toMatchObject({ code: 'integrity' });
        expect(await receiver.read(vaultId, other.revision.revisionId)).toEqual(other);
        expect(await receiver.read(nonce(), revisionId)).toBeUndefined();
        expect(readFileSync(database)).toEqual(before);
    } finally { receiver.close(); }
});

test('ordinary recovery reads can still retrieve intact bytes without a receipt', async () => {
    const make = await snapshots();
    const original = await make(nonce(), 1);
    const { vaultId, revisionId } = original.revision;
    await seed(directory, original);
    edit('DELETE FROM receipts WHERE revisionId=?', revisionId);
    const store = openStore(directory);
    try { expect(await store.read(vaultId, revisionId)).toEqual(original); }
    finally { store.close(); }
});

test('a receiver refuses a mixed lookup and checks the stable result on retry', async () => {
    const make = await snapshots();
    const original = await make(nonce(), 1);
    const { vaultId, revisionId } = original.revision;
    await seed(directory, original);
    const receiver = openReceiverStore(directory);
    try {
        const pending = receiver.read(vaultId, revisionId);
        edit('UPDATE receipts SET recordedAt=recordedAt+1 WHERE revisionId=?', revisionId);
        await expect(pending).rejects.toMatchObject({ code: 'busy' });
        expect(await receiver.read(vaultId, revisionId)).toEqual(original);
        const interrupted = receiver.read(vaultId, revisionId);
        edit('DELETE FROM receipts WHERE revisionId=?', revisionId);
        await expect(interrupted).rejects.toMatchObject({ code: 'busy' });
        await expect(receiver.read(vaultId, revisionId)).rejects.toMatchObject({ code: 'integrity' });
    } finally { receiver.close(); }
});

test('a receiver reads an original format 1 store without creating receipts or upgrading it', async () => {
    const make = await snapshots();
    const original = await make(nonce(), 1);
    const { vaultId, revisionId } = original.revision;
    const target = prepareDirectory(directory);
    const storeId = nonce();
    const db = new Database(database, { readwrite: true });
    try {
        db.exec(`CREATE TABLE store (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
            ${createRevisions}; PRAGMA user_version=1`);
        db.query('INSERT INTO store VALUES (?)').run(storeId);
        db.query('INSERT INTO revisions VALUES (?, ?, ?, ?)').run(
            vaultId, revisionId, JSON.stringify(original.revision), new Uint8Array(original.bytes)
        );
    } finally { db.close(); }
    target.publish(storeId);
    const before = readFileSync(database);
    const receiver = openReceiverStore(directory);
    try {
        expect(await receiver.read(vaultId, revisionId)).toEqual(original);
        expect(await receiver.read(vaultId, nonce())).toBeUndefined();
    } finally { receiver.close(); }
    await expect(storeReceipt(directory, vaultId, revisionId)).rejects.toMatchObject({ code: 'receipt-unavailable' });
    expect(readFileSync(database)).toEqual(before);
});
