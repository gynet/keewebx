// Opt-in, from companions/headless:
//   bun --no-install tests/volume.ts prepare <existing-parent>
//   bun --no-install tests/volume.ts verify <printed-trial-directory>
// The operator chooses when to restart the host. Verification only reads the trial.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { generateIdentity, identity, isDigest, nonce } from '@keewebx/crypto';
import { signRevision } from '@keewebx/sync/revision';
import {
    backupStore, checkStore, initStore, openStore, storeReceipt, storeRevisionIndex,
    type StorageReceipt, type StoreLocation
} from '../src';
import { openDirectory, publishExport } from '../src/files';
import { connect, readRecord } from '../src/sqlite';

const format = 'keewebx-volume-v1';
const scenarios = { latest: ['original', 'latest'], fork: ['parent', 'left', 'right'] };
const names = ['latest', 'fork'] as const;
type TrialRows = Record<keyof typeof scenarios, StorageReceipt[]>;

function paths(root: string) {
    const source = { state: join(root, 'state'), data: join(root, 'data') };
    const backups = join(root, 'backups');
    return { source, backups, copy: join(backups, 'copy'), marker: join(root, 'volume-trial.json') };
}

function payload(label: string) {
    return new TextEncoder().encode(`Synthetic volume trial: ${label}\n`);
}

async function prepare(root: string) {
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
                const bytes = payload(label).buffer;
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

async function verifyStore(location: StoreLocation, storeId: string, rows: TrialRows) {
    const { database, storeId: actual } = openDirectory(location);
    assert.equal(actual, storeId, 'The store does not belong to this trial');
    const labels = Object.values(scenarios).flat();
    const bytes = labels.reduce((sum, label) => sum + payload(label).length, 0);
    assert.deepEqual(await checkStore(location), { revisions: labels.length, bytes });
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
                assert.deepEqual(Uint8Array.from(record.ciphertext), payload(scenarios[name][index]));
            }
        }
    } finally { db.close(); }
}

async function verify(root: string) {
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
    for (const name of names) {
        const records = trial.rows[name];
        assert.ok(Array.isArray(records) && records.length === scenarios[name].length);
        for (const receipt of records) {
            assert.ok(isDigest(receipt.vaultId) && isDigest(receipt.revisionId));
            assert.equal(receipt.vaultId, records[0].vaultId);
            assert.ok(Number.isSafeInteger(receipt.recordedAt));
        }
    }
    assert.notEqual(trial.rows.latest[0].vaultId, trial.rows.fork[0].vaultId);
    await verifyStore(source, trial.source, trial.rows);
    await verifyStore(copy, trial.copy, trial.rows);
    console.log('Verified original and backup. Each has 5 exact payloads and receipts, 1 latest tip and 2 fork tips.');
    console.log('Record any host restart separately. This check cannot establish that a reboot occurred.');
}

function shellQuote(path: string) {
    return `'${path.replaceAll("'", "'\\''")}'`;
}

const script = shellQuote(process.argv[1]);
const [command, path, ...extra] = process.argv.slice(2);
if (!path?.trim() || extra.length || (command !== 'prepare' && command !== 'verify')) {
    console.error(`Usage: bun ${script} prepare <existing-parent> | verify <trial-directory>`);
    process.exitCode = 2;
} else {
    console.log(`${process.platform}/${process.arch} Bun ${Bun.version}`);
    if (command === 'prepare') {
        const root = mkdtempSync(join(realpathSync(path), 'keewebx-volume-'));
        console.log('Trial directory:', root);
        await prepare(root);
        console.log(`bun --no-install ${script} verify ${shellQuote(root)}`);
    } else {
        await verify(resolve(path));
    }
}
