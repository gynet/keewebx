// Run in the disposable 2 MiB filesystem described in the README.
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import { prepareDirectory } from '../src/files';
import {
    checkStore, exportRevision, initStore, openStore, planHistoryRepair, rebuildStore, repairVaultHistory, StorageError,
    recoverStore, storeReceipt
} from '../src';

const { blocks, bsize } = statfsSync('/trial');
assert.equal(blocks * bsize, 2 * 1024 * 1024);
const directory = '/trial/store';
initStore(directory);
const author = await identity(await generateIdentity());
const vaultId = nonce();
async function snapshot(size: number, parents: string[]) {
    const bytes = new ArrayBuffer(size);
    const revision = await signRevision(author, { vaultId, parents, timestamp: 1 }, bytes);
    return { revision, bytes };
}

const initial = await snapshot(32, []);
const parent = initial.revision.revisionId;
const oversized = await snapshot(4 * 1024 * 1024, [parent]);
const retry = await snapshot(128, [parent]);
const store = openStore(directory);
try {
    await store.putIfAbsent(initial, () => {});
    const receipt = await storeReceipt(directory, vaultId, parent);
    await assert.rejects(store.putIfAbsent(oversized, () => {}),
        error => error instanceof StorageError && error.code === 'storage-full');
    // The first writable read lets SQLite finish any pending rollback before
    // another, read-only connection can inspect the receipt.
    assert.deepEqual(await store.read(vaultId, parent), initial);
    assert.equal(await store.read(vaultId, oversized.revision.revisionId), undefined);
    assert.deepEqual(await storeReceipt(directory, vaultId, parent), receipt);
    await assert.rejects(storeReceipt(directory, vaultId, oversized.revision.revisionId), { code: 'missing' });
    await store.putIfAbsent(retry, () => {});
} finally { store.close(); }
assert.deepEqual(await checkStore(directory), { revisions: 2, bytes: 160 });
console.log('Capacity failure preserved the first revision and a smaller retry survived reopen.');

// Exercise the first format 1 write with room for a journal and receipt
// table, but not the new payload. The schema change must roll back as well.
const legacy = '/trial/legacy';
await rebuildStore(directory, legacy);
const oldPath = legacy + '/revisions.sqlite';
const old = new Database(oldPath, { readwrite: true });
try { old.exec('DROP TABLE receipts; PRAGMA user_version=1'); }
finally { old.close(); }
const originalLegacy = readFileSync(oldPath);
const upgrading = openStore(legacy);
try {
    await assert.rejects(upgrading.putIfAbsent(oversized, () => {}), { code: 'storage-full' });
} finally { upgrading.close(); }
assert.deepEqual(await recoverStore(legacy), { revisions: 2, bytes: 160 });
assert.deepEqual(readFileSync(oldPath), originalLegacy);
await assert.rejects(storeReceipt(legacy, vaultId, parent), { code: 'receipt-unavailable' });
const resumed = openStore(legacy);
try { await resumed.putIfAbsent(retry, () => {}); }
finally { resumed.close(); }
assert.equal((await storeReceipt(legacy, vaultId, parent)).recordedAt, null);
assert.deepEqual(await checkStore(legacy), { revisions: 2, bytes: 160 });
console.log('A full volume rolled back the format upgrade. A smaller retry upgraded the unchanged legacy store.');

// Leave room for one small ancestor, but too little for the next one.
// Both the backup and the target live on the disposable filesystem.
const backup = '/trial/backup';
initStore(backup);
const ancestor = await snapshot(64, [retry.revision.revisionId]);
const large = await snapshot(512 * 1024, [ancestor.revision.revisionId]);
const tip = await snapshot(256, [large.revision.revisionId]);
const source = openStore(backup);
try {
    await source.putIfAbsent(ancestor, () => {});
    await source.putIfAbsent(large, () => {});
} finally { source.close(); }
const before = readFileSync(backup + '/revisions.sqlite');
const incomplete = openStore(directory);
try { await incomplete.putIfAbsent(tip, () => {}); }
finally { incomplete.close(); }
const free = statfsSync('/trial');
const reserve = free.bavail * free.bsize - 256 * 1024;
assert.ok(reserve > 0);
writeFileSync('/trial/reserve', new Uint8Array(reserve), { flag: 'wx' });
const repair = () => repairVaultHistory(directory, backup, vaultId, () => {});
await assert.rejects(repair(), error => error instanceof StorageError && error.code === 'storage-full');
assert.deepEqual(await planHistoryRepair(directory, backup, vaultId), {
    required: [large.revision.revisionId], unavailable: []
});
assert.deepEqual(await checkStore(directory), { revisions: 4, bytes: 160 + 64 + 256 });
unlinkSync('/trial/reserve');
assert.deepEqual(await repair(), { heads: [tip.revision.revisionId], missing: [], pending: [] });
const reopened = openStore(directory);
try {
    for (const record of [initial, retry, ancestor, large, tip]) {
        assert.deepEqual(await reopened.read(vaultId, record.revision.revisionId), record);
    }
} finally { reopened.close(); }
assert.deepEqual(readFileSync(backup + '/revisions.sqlite'), before);
console.log('Repair kept its first commit, retried the missing ancestor and preserved all five versions and the backup.');

// The two existing stores leave room for a staged copy but not for a
// second revision table. Keep the migration source on a separate volume.
const migrated = '/tmp/migrated';
const expected = await rebuildStore(directory, migrated);
const path = migrated + '/revisions.sqlite';
const migration = new Database(path, { readwrite: true });
try {
    migration.exec(`
        ALTER TABLE revisions RENAME TO original;
        CREATE TABLE revisions AS SELECT * FROM original;
        DROP TABLE original;
    `);
} finally { migration.close(); }
const original = readFileSync(path);
await assert.rejects(rebuildStore(migrated, '/trial/rebuilt'),
    error => error instanceof StorageError && error.code === 'storage-full');
assert.equal(existsSync('/trial/rebuilt/config.json'), false);
const staged = new Database('/trial/rebuilt/revisions.sqlite', { readonly: true });
try {
    assert.deepEqual(staged.query('SELECT count(*) AS rows FROM revisions').get(), { rows: 5 });
} finally { staged.close(); }
assert.deepEqual(await rebuildStore(migrated, '/tmp/retry'), expected);
assert.deepEqual(await checkStore('/tmp/retry'), expected);
assert.deepEqual(readFileSync(path), original);
console.log('A full volume stopped the key rebuild before publication. A fresh destination recovered all five versions.');

const files = readdirSync('/trial').sort();
const output = '/trial/exported.kdbx';
await assert.rejects(exportRevision(directory, vaultId, output, large.revision.revisionId),
    error => error instanceof StorageError && error.code === 'storage-full');
assert.deepEqual(readdirSync('/trial').sort(), files);
assert.equal(await exportRevision(directory, vaultId, output), tip.bytes.byteLength);
assert.deepEqual(readFileSync(output), Buffer.from(tip.bytes));
console.log('A full volume left no partial export or temporary files. The small tip exported on retry.');

// Fill the remaining tmpfs blocks only after the next store's database file exists.
const target = prepareDirectory('/trial/staging');
const remaining = statfsSync('/trial');
writeFileSync('/trial/filler', new Uint8Array(remaining.bavail * remaining.bsize));
assert.equal(statfsSync('/trial').bavail, 0);
assert.throws(() => target.publish(nonce()), { code: 'ENOSPC' });
assert.equal(existsSync('/trial/staging/config.json'), false);
console.log('An interrupted configuration write left no published configuration.');
