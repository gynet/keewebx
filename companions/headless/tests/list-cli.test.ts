import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RevisionSnapshot } from '@keewebx/sync/revision';
import { storeRevisionIndex, storeVaultIds } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'list-cli-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

const vault = '1'.repeat(64);
const other = 'e'.repeat(64);
const empty = { heads: [], pending: [], missing: [], revisions: [] };

function list<T>(args: string[], expected: T): T {
    const result = invoke(root, ['list', ...args]);
    expect(result).toMatchObject({ status: 0, error: '' });
    const actual: T = JSON.parse(result.out);
    expect(actual).toStrictEqual(expected);
    return actual;
}

function revisions(...records: RevisionSnapshot[]) {
    return records.map(({ revision: { revisionId, parents, timestamp } }) => ({ revisionId, parents, timestamp }))
        .sort((a, b) => a.revisionId.localeCompare(b.revisionId));
}

function sourceFiles(state: string, data = state) {
    return [readFileSync(join(state, 'config.json')), readFileSync(join(data, 'revisions.sqlite'))];
}

test('list discovers a split store and supplies the IDs for exporting a fork and its common parent', async () => {
    const source = { state: join(root, 'store state'), data: join(root, 'store data') };
    const snapshot = await snapshots();
    const unrelated = await snapshot(other, 4);
    const parent = await snapshot(vault, 255);
    const left = await snapshot(vault, 2, [parent.revision.revisionId]);
    const right = await snapshot(vault, 3, [parent.revision.revisionId]);
    await seed(source, unrelated, right, parent, left);
    const before = sourceFiles(source.state, source.data);
    const options = ['--data-dir', source.data];
    const { vaults } = list([source.state, ...options], { vaults: [vault, other] });
    const selected = ['--vault', vaults[0], ...options];
    const report = list([source.state, ...selected], {
        heads: [left.revision.revisionId, right.revision.revisionId].sort(),
        pending: [], missing: [], revisions: revisions(parent, left, right)
    });
    list([source.state, '--vault', vaults[1], ...options], {
        heads: [unrelated.revision.revisionId], pending: [], missing: [], revisions: revisions(unrelated)
    });

    // Choose by the metadata returned by list, then follow the reported parent.
    const branch = report.revisions.find(row => row.timestamp === 2);
    if (!branch) throw Error('Missing listed branch');
    expect(report.heads).toContain(branch.revisionId);
    for (const [id, record] of [[branch.revisionId, left], [branch.parents[0], parent]] as const) {
        const output = join(root, id + '.kdbx');
        expect(invoke(root, ['export', source.state, output, ...selected, '--revision', id])).toEqual({
            status: 0, out: 'Exported 3 bytes.\n', error: ''
        });
        expect(readFileSync(output)).toEqual(Buffer.from(record.bytes));
    }
    expect(sourceFiles(source.state, source.data)).toEqual(before);
    await expectStored(source, parent, left, right, unrelated);
});

test('list separates complete heads, pending descendants and distinct missing ancestors per vault', async () => {
    const source = join(root, 'source');
    const snapshot = await snapshots();
    const complete = await snapshot(vault, 1);
    const missing = ['a'.repeat(64), 'f'.repeat(64)];
    const pending = await snapshot(vault, 2, [missing[1]]);
    const tip = await snapshot(vault, 3, [pending.revision.revisionId]);
    const sibling = await snapshot(vault, 4, [missing[1], missing[0]]);
    const unrelated = await snapshot(other, 5, ['b'.repeat(64)]);
    await seed(source, unrelated, tip, sibling, pending, complete);
    const before = sourceFiles(source);
    list([source], { vaults: [vault, other] });
    list([source, '--vault', vault], {
        heads: [complete.revision.revisionId],
        pending: [pending.revision.revisionId, tip.revision.revisionId, sibling.revision.revisionId].sort(),
        missing, revisions: revisions(complete, pending, tip, sibling)
    });
    list([source, '--vault', other], {
        heads: [], pending: [unrelated.revision.revisionId], missing: ['b'.repeat(64)], revisions: revisions(unrelated)
    });
    list([source, '--vault', '9'.repeat(64)], empty);
    expect(sourceFiles(source)).toEqual(before);
    await expectStored(source, complete, pending, tip, sibling, unrelated);
});

test('listing an empty store or an unknown vault returns empty arrays without creating records', async () => {
    const source = join(root, 'empty');
    await seed(source);
    const before = sourceFiles(source);
    list([source], { vaults: [] });
    list([source, '--vault', vault], empty);
    expect(sourceFiles(source)).toEqual(before);
});

test('list rejects a mixed scan during a commit and sees the new tip on retry', async () => {
    const source = join(root, 'store');
    const make = await snapshots();
    const base = await make(vault, 1);
    const child = await make(vault, 2, [base.revision.revisionId]);
    const second = await make(other, 3);
    await seed(source, base);
    const db = new Database(join(source, 'revisions.sqlite'), { readwrite: true });
    try {
        // Observe both rejections before the writer commits. Waiting on one
        // expectation first can leave the second rejection unhandled.
        const scans = Promise.allSettled([storeVaultIds(source), storeRevisionIndex(source, vault)]);
        db.transaction(() => {
            for (const { revision, bytes } of [child, second]) {
                db.run('INSERT INTO revisions (vaultId, revisionId, metadata, ciphertext) VALUES (?,?,?,?)',
                    [revision.vaultId, revision.revisionId, JSON.stringify(revision), new Uint8Array(bytes)]);
            }
        }).immediate();
        const [ids, index] = await scans;
        expect(ids).toMatchObject({ status: 'rejected', reason: { code: 'busy' } });
        expect(index).toMatchObject({ status: 'rejected', reason: { code: 'busy' } });
    } finally { db.close(); }
    list([source], { vaults: [vault, other] });
    list([source, '--vault', vault], {
        heads: [child.revision.revisionId], pending: [], missing: [], revisions: revisions(base, child)
    });
});

test('list emits no partial index for corrupt metadata and keeps a separate vault usable', async () => {
    const source = join(root, 'store');
    const make = await snapshots();
    const kept = await make(vault, 1);
    const damaged = await make(vault, 2);
    const separate = await make(other, 3);
    await seed(source, kept, damaged, separate);
    const db = new Database(join(source, 'revisions.sqlite'), { readwrite: true });
    try { db.run("UPDATE revisions SET metadata='{}' WHERE revisionId=?", [damaged.revision.revisionId]); }
    finally { db.close(); }
    const before = sourceFiles(source);
    list([source], { vaults: [vault, other] });
    expect(invoke(root, ['list', source, '--vault', vault])).toEqual({
        status: 1, out: '', error: 'Storage operation failed (integrity).\n'
    });
    list([source, '--vault', other], {
        heads: [separate.revision.revisionId], pending: [], missing: [], revisions: revisions(separate)
    });
    expect(sourceFiles(source)).toEqual(before);
});

test('list rejects invalid or repeated options before opening the store', () => {
    for (const args of [
        [],
        ['source', 'extra'],
        ['source', '--vault'],
        ['source', '--vault', 'vault-name'],
        ['source', '--vault', vault, '--vault', other],
        ['source', '--data-dir', 'one', '--data-dir', 'two'],
        ['source', '--vault', vault, '--revision', other],
        ['source', '--source-data-dir', 'backup'],
        ['source', '--output-data-dir', 'copy'],
        ['source', '--apply']
    ]) {
        const result = invoke(root, ['list', ...args]);
        expect(result).toMatchObject({ status: 2, out: '' });
        expect(result.error).toContain('Usage:');
    }
}, 15000);
