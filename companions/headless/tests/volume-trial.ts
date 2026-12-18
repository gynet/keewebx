import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { generateIdentity, identity, isDigest, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import {
    backupStore, checkStore, initStore, openStore, storeReceipt, storeRevisionIndex,
    type StorageReceipt, type StoreLocation
} from '../src';
import { openDirectory, publishExport } from '../src/files';
import { connect, readRecord } from '../src/sqlite';

export const scenarios = { latest: ['original', 'latest'], fork: ['parent', 'left', 'right'] } as const;
export const names = ['latest', 'fork'] as const;
type TrialRows = Record<keyof typeof scenarios, StorageReceipt[]>;
export type Samples = Map<string, Uint8Array<ArrayBuffer>>;
interface Trial {
    source: string;
    copy: string;
    rows: TrialRows;
}

export function paths(root: string) {
    const source = { state: join(root, 'state'), data: join(root, 'data') };
    const backups = join(root, 'backups');
    return { source, backups, copy: join(backups, 'copy'), marker: join(root, 'volume-trial.json') };
}

export async function prepareTrial(root: string, format: string, samples: Samples) {
    const { source, backups, copy, marker } = paths(root);
    const author = await identity(await generateIdentity());
    mkdirSync(backups, { mode: 0o700 });
    initStore(source);
    const writer = openStore(source);
    const rows: TrialRows = { latest: [], fork: [] };
    try {
        for (const name of names) {
            const vaultId = nonce();
            for (const [index, label] of scenarios[name].entries()) {
                const parents = index === 0 ? [] : [rows[name][0].revisionId];
                const sample = samples.get(label);
                assert.ok(sample, 'Missing synthetic sample');
                const bytes = sample.slice().buffer;
                const revision = await signRevision(author, { vaultId, parents, timestamp: index + 1 }, bytes);
                await writer.putIfAbsent({ revision, bytes }, () => {});
                rows[name].push(await storeReceipt(source, vaultId, revision.revisionId));
            }
        }
    } finally { writer.close(); }
    await backupStore(source, backups, 'copy');
    const trial = {
        format, directory: basename(root), rows,
        source: openDirectory(source).storeId, copy: openDirectory(copy).storeId
    };
    publishExport(source, marker, Buffer.from(JSON.stringify(trial) + '\n'));
}

export async function verifyStore(location: StoreLocation, storeId: string, rows: TrialRows) {
    const { database, storeId: actual } = openDirectory(location);
    assert.equal(actual, storeId, 'The store does not belong to this trial');
    const files: Samples = new Map();
    const receipts = Object.values(rows).flat();
    const bytes = receipts.reduce((sum, receipt) => sum + receipt.bytes, 0);
    assert.deepEqual(await checkStore(location), { revisions: receipts.length, bytes });
    // The normal openStore adapter is writable. Keep this handle strictly read-only.
    const db = connect(database, true);
    try {
        for (const name of names) {
            const records = rows[name];
            const { vaultId } = records[0];
            const { revisions, ...history } = await storeRevisionIndex(location, vaultId);
            const heads = records.slice(1).map(record => record.revisionId).sort();
            assert.deepEqual(history, { heads, missing: [], pending: [] });
            assert.deepEqual([...revisions].sort((a, b) => a.timestamp - b.timestamp),
                records.map(({ revisionId }, index) => ({
                    revisionId, timestamp: index + 1, parents: index === 0 ? [] : [records[0].revisionId]
                })));
            for (const [index, receipt] of records.entries()) {
                const { revisionId } = receipt;
                assert.deepEqual(await storeReceipt(location, vaultId, revisionId), receipt);
                const record = readRecord(db, vaultId, revisionId);
                assert.ok(record?.ciphertext);
                files.set(scenarios[name][index], Uint8Array.from(record.ciphertext));
            }
        }
    } finally { db.close(); }
    return files;
}

export async function verifyTrial(root: string, format: string) {
    assert.match(basename(root), /^keewebx-volume-[A-Za-z0-9]{6}$/, 'Use the printed trial directory');
    assert.equal(realpathSync(root), root);
    const { source, copy, marker } = paths(root);
    const file = lstatSync(marker);
    assert.ok(file.isFile() && file.nlink === 1 && file.size <= 4096, 'Missing or invalid volume trial marker');
    // No paths come from the marker. Check it before opening either database.
    const trial = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(trial.format, format);
    assert.equal(trial.directory, basename(root));
    assert.ok(isDigest(trial.source) && isDigest(trial.copy) && trial.source !== trial.copy);
    assert.deepEqual(Object.keys(trial.rows).sort(), [...names].sort());
    for (const name of names) {
        const records = trial.rows[name];
        assert.ok(Array.isArray(records) && records.length === scenarios[name].length);
        for (const receipt of records) {
            assert.ok(isDigest(receipt.vaultId) && isDigest(receipt.revisionId));
            assert.equal(receipt.vaultId, records[0].vaultId);
            assert.ok(Number.isSafeInteger(receipt.recordedAt));
            assert.ok(Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && receipt.bytes <= 64 * 1024);
        }
    }
    assert.notEqual(trial.rows.latest[0].vaultId, trial.rows.fork[0].vaultId);
    const checked: Trial = trial;
    const files = await verifyStore(source, checked.source, checked.rows);
    assert.deepEqual(await verifyStore(copy, checked.copy, checked.rows), files);
    return { source: checked.source, copy: checked.copy, rows: checked.rows, files };
}
