import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import {
    checkStore, completeVaultHistory, openStore, rebuildStore, recoverStore, repairVaultHistory, storeReceipt, watchStore
} from '../src';
import { invoke, seed, snapshots } from './cli-fixture';

let root: string, directory: string, database: string;
beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'receipt-cli-'));
    directory = join(root, 'store');
    database = join(directory, 'revisions.sqlite');
});
afterEach(() => { rmSync(root, { recursive: true }); });

function edit(statement: string) {
    const db = new Database(database, { readwrite: true });
    try { db.exec(statement); } finally { db.close(); }
}

async function legacy() {
    const make = await snapshots();
    const base = await make(nonce(), 1);
    const { vaultId, revisionId } = base.revision;
    const child = await make(vaultId, 2, [revisionId]);
    await seed(directory, base);
    edit('DROP TABLE receipts; PRAGMA user_version=1');
    return { vaultId, revisionId, base, child };
}

test('receipt confirms exact bytes after restart, repeated writes and an independent rebuild', async () => {
    const split = { state: directory, data: join(root, 'data') };
    const make = await snapshots();
    const snapshot = await make(nonce(), 1, [], 32);
    const { vaultId, revisionId } = snapshot.revision;
    const start = Date.now();
    await seed(split, snapshot);
    const receipt = await storeReceipt(split, vaultId, revisionId);
    expect(receipt).toEqual({ vaultId, revisionId, bytes: 32, recordedAt: expect.any(Number) });
    expect(receipt.recordedAt).toBeGreaterThanOrEqual(start);
    expect(receipt.recordedAt).toBeLessThanOrEqual(Date.now());
    const args = ['receipt', 'store', '--data-dir', 'data', '--vault', vaultId, '--revision', revisionId];
    const db = join(split.data, 'revisions.sqlite');
    const before = readFileSync(db);
    const result = invoke(root, args);
    expect(result).toMatchObject({ status: 0, error: '' });
    expect(JSON.parse(result.out)).toEqual(receipt);
    expect(readFileSync(db)).toEqual(before);

    const writer = openStore(split);
    try {
        await writer.putIfAbsent(snapshot, () => {});
        const other = await make(vaultId, 2, [revisionId]);
        await writer.putIfAbsent(other, () => {});
    } finally { writer.close(); }
    expect(await storeReceipt(split, vaultId, revisionId)).toEqual(receipt);
    const copy = join(root, 'copy');
    await rebuildStore(split, copy);
    expect(await storeReceipt(copy, vaultId, revisionId)).toEqual(receipt);
    await expect(storeReceipt(split, nonce(), revisionId)).rejects.toMatchObject({ code: 'missing' });
    await expect(storeReceipt(split, vaultId, nonce())).rejects.toMatchObject({ code: 'missing' });
});

test('legacy reads and a rejected first append leave the old format byte for byte intact', async () => {
    const { vaultId, revisionId, child } = await legacy();
    const before = readFileSync(database);
    expect(await checkStore(directory)).toEqual({ revisions: 1, bytes: 3 });
    await expect(storeReceipt(directory, vaultId, revisionId)).rejects.toMatchObject({ code: 'receipt-unavailable' });
    const writer = openStore(directory);
    try {
        await expect(writer.putIfAbsent(child, () => { throw Error(); })).rejects.toMatchObject({ code: 'access-denied' });
    } finally { writer.close(); }
    expect(readFileSync(database)).toEqual(before);
    await expect(storeReceipt(directory, vaultId, revisionId)).rejects.toMatchObject({ code: 'receipt-unavailable' });

    const copy = join(root, 'copy');
    await rebuildStore(directory, copy);
    const imported = { vaultId, revisionId, bytes: 3, recordedAt: null };
    expect(await storeReceipt(copy, vaultId, revisionId)).toEqual(imported);
    expect(readFileSync(database)).toEqual(before);
    const retry = openStore(directory);
    try { await retry.putIfAbsent(child, () => {}); } finally { retry.close(); }
    expect(await storeReceipt(directory, vaultId, revisionId)).toEqual(imported);
    expect(await storeReceipt(directory, vaultId, child.revision.revisionId)).toEqual({
        vaultId, revisionId: child.revision.revisionId, bytes: 3, recordedAt: expect.any(Number)
    });
    expect(await recoverStore(directory)).toEqual({ revisions: 2, bytes: 6 });
});

test('receipt lookup rejects a concurrent change before returning an earlier result', async () => {
    const snapshot = await (await snapshots())(nonce(), 1);
    const { vaultId, revisionId } = snapshot.revision;
    await seed(directory, snapshot);
    const inspecting = storeReceipt(directory, vaultId, revisionId);
    edit('DELETE FROM receipts');
    await expect(inspecting).rejects.toMatchObject({ code: 'busy' });
    await expect(storeReceipt(directory, vaultId, revisionId)).rejects.toMatchObject({ code: 'integrity' });
});

test('migration checks all vaults before creating receipts for legacy data', async () => {
    const { child } = await legacy();
    edit('UPDATE revisions SET ciphertext=zeroblob(3)');
    const independent = await (await snapshots())(nonce(), 2);
    const before = readFileSync(database);
    const writer = openStore(directory);
    try {
        for (const record of [independent, child]) {
            await expect(writer.putIfAbsent(record, () => {})).rejects.toMatchObject({ code: 'integrity' });
        }
    } finally { writer.close(); }
    expect(readFileSync(database)).toEqual(before);
});

test.each([
    ['UPDATE revisions SET ciphertext=zeroblob(3)', 'integrity'],
    ['DELETE FROM receipts', 'integrity'],
    ["UPDATE store SET id='other'", 'invalid-config']
])('a writer leaves externally modified data untouched after %s', async (statement, code) => {
    const make = await snapshots();
    const base = await make(nonce(), 1);
    const child = await make(base.revision.vaultId, 2, [base.revision.revisionId]);
    await seed(directory);
    const writer = openStore(directory);
    try {
        await writer.putIfAbsent(base, () => {});
        edit(statement);
        const before = readFileSync(database);
        let calls = 0;
        await expect(writer.putIfAbsent(child, () => { calls++; })).rejects.toMatchObject({ code });
        expect(calls).toBe(0);
        expect(readFileSync(database)).toEqual(before);
    } finally { writer.close(); }
});

test('missing confirmations stop the monitor and zero-copy repairs without touching the source', async () => {
    const base = await (await snapshots())(nonce(), 1);
    const { vaultId } = base.revision;
    await seed(directory, base);
    const copy = join(root, 'copy');
    await rebuildStore(directory, copy);
    const monitor = watchStore(directory, new AbortController().signal);
    expect((await monitor.next()).value).toMatchObject({ revisions: 1 });
    edit('DELETE FROM receipts');
    const before = readFileSync(database);
    await expect(monitor.next()).rejects.toMatchObject({ code: 'integrity' });
    for (const run of [completeVaultHistory, repairVaultHistory]) {
        await expect(run(directory, copy, vaultId, () => {})).rejects.toMatchObject({ code: 'integrity' });
    }
    expect(readFileSync(database)).toEqual(before);
    expect(await checkStore(copy)).toEqual({ revisions: 1, bytes: 3 });
});

test.each([
    ['a missing receipt', 'DELETE FROM receipts'],
    ['a mismatched length', 'UPDATE receipts SET bytes=7'],
    ['a missing receipt table', 'DROP TABLE receipts'],
    ['an unexpected format downgrade', 'PRAGMA user_version=1'],
    ['a changed payload of the same size', "UPDATE revisions SET ciphertext=x'0700ff'"]
])('a store with %s cannot give a confirmation or publish a rebuilt copy', async (_, statement) => {
    const snapshot = await (await snapshots())(nonce(), 1);
    const { vaultId, revisionId } = snapshot.revision;
    await seed(directory, snapshot);
    edit(statement);
    const before = readFileSync(database);
    expect(invoke(root, ['receipt', directory, '--vault', vaultId, '--revision', revisionId])).toEqual({
        status: 1, out: '', error: 'Storage operation failed (integrity).\n'
    });
    await expect(checkStore(directory)).rejects.toMatchObject({ code: 'integrity' });
    await expect(recoverStore(directory)).rejects.toMatchObject({ code: 'integrity' });
    const dest = join(root, 'copy');
    await expect(rebuildStore(directory, dest)).rejects.toMatchObject({ code: 'integrity' });
    expect(existsSync(join(dest, 'config.json'))).toBe(false);
    expect(readFileSync(database)).toEqual(before);
});

test('a receipt without stored bytes never counts as a successful write', async () => {
    const snapshot = await (await snapshots())(nonce(), 1);
    const { vaultId, revisionId } = snapshot.revision;
    await seed(directory, snapshot);
    edit('DELETE FROM revisions');
    await expect(storeReceipt(directory, vaultId, revisionId)).rejects.toMatchObject({ code: 'missing' });
    await expect(checkStore(directory)).rejects.toMatchObject({ code: 'integrity' });
    const before = readFileSync(database);
    const store = openStore(directory);
    try { await expect(store.putIfAbsent(snapshot, () => {})).rejects.toMatchObject({ code: 'integrity' }); }
    finally { store.close(); }
    expect(readFileSync(database)).toEqual(before);
});

test('receipt requires an explicit pair of IDs and rejects unrelated options', () => {
    const vault = ['--vault', nonce()], version = ['--revision', nonce()];
    const both = [...vault, ...version];
    for (const args of [[], vault, version, [...both, ...version], [...both, 'out'], [...both, '--apply'],
        [...both, '--output-data-dir', 'out'], [...both, '--source-data-dir', 'in'], [...vault, '--revision', 'x']]) {
        const response = invoke(root, ['receipt', directory, ...args]);
        expect(response).toMatchObject({ status: 2, out: '' });
        expect(response.error).toContain('Usage:');
    }
    expect(existsSync(directory)).toBe(false);
});
