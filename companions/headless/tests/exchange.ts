// Verify the four synthetic revisions read back by each editor. Deliberately
// store a child before its parent, then replay the records after reopening.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RevisionSnapshot, VaultRevision } from '@keewebx/sync/revision';
import { backupStore, exportRevision, initStore, openStore, storeReceipt, storeVaultHistory } from '../src';

interface Copy {
    revision: VaultRevision;
    history: number[];
}

const copies: Copy[] = JSON.parse(await Bun.stdin.text());
assert.equal(copies.length, 4);
const records = copies.map(({ revision, history }) => ({ revision, bytes: Uint8Array.from(history).buffer }));
const [base, left, right, merged] = records;
const ids = records.map(item => item.revision.revisionId);
const vault = base.revision.vaultId;
const root = mkdtempSync(join(realpathSync(tmpdir()), 'exchange-'));
const store = join(root, 'original');

async function insert(...items: RevisionSnapshot[]) {
    const writer = openStore(store);
    try {
        for (const item of items) await writer.putIfAbsent(item, () => {});
    } finally { writer.close(); }
}

try {
    initStore(store);
    await insert(right);
    assert.deepEqual(await storeVaultHistory(store, vault), { heads: [], missing: [ids[0]], pending: [ids[2]] });
    await insert(base, left);
    assert.deepEqual(await storeVaultHistory(store, vault), { heads: ids.slice(1, 3).sort(), missing: [], pending: [] });
    await assert.rejects(exportRevision(store, vault, join(root, 'ambiguous')), { code: 'ambiguous' });
    await insert(merged);
    const receipts = await Promise.all(ids.map(id => storeReceipt(store, vault, id)));
    const original = readFileSync(join(store, 'revisions.sqlite'));
    await insert(...records);
    assert.deepEqual(readFileSync(join(store, 'revisions.sqlite')), original);
    const backups = join(root, 'backups');
    mkdirSync(backups, { mode: 0o700 });
    const copy = join(backups, 'copy');
    const report = await backupStore(store, backups, 'copy');
    assert.equal(report.revisions, 4);
    assert.deepEqual(await storeVaultHistory(copy, vault), { heads: [ids[3]], pending: [], missing: [] });
    for (const [index, title] of ['Common version', 'Left', 'Right', 'Right'].entries()) {
        const file = join(root, index + '.kdbx');
        assert.deepEqual(await storeReceipt(copy, vault, ids[index]), receipts[index]);
        await exportRevision(copy, vault, file, index === 3 ? undefined : ids[index]);
        assert.deepEqual(readFileSync(file), Buffer.from(records[index].bytes));
        const listing = execFileSync(process.env.KEEWEBX_KEEPASSXC_CLI || 'keepassxc-cli', ['ls', '-q', file], {
            input: 'disposable fixture\n', encoding: 'utf8', timeout: 15_000
        });
        assert.deepEqual(listing.trim().split(/\r?\n/).filter(row => !row.endsWith('/')), [title]);
    }
    console.log('SQLite verified out-of-order history, replay, backup, four receipts and four KeePassXC exports');
} finally { rmSync(root, { recursive: true, force: true }); }
