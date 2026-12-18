import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { completeVaultHistory, storeVaultHistory } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'complete-cli-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function run(...args: string[]) {
    return invoke(root, args);
}

function expectResult(result: ReturnType<typeof run>) {
    for (const text of [result.out, result.error]) {
        expect(text).not.toContain(root);
        expect(text).not.toMatch(/[0-9a-f]{64}/i);
    }
    return expect(result);
}

function database(data: string) {
    return readFileSync(join(data, 'revisions.sqlite'));
}

test.each(['complete', 'repair'])('%s previews split stores and copies only the requested branches', async command => {
    const target = { state: join(root, 'target state'), data: join(root, 'target data') };
    const source = { state: join(root, 'source state'), data: join(root, 'source data') };
    const snapshot = await snapshots();
    const vault = nonce(), other = nonce();
    const parent = await snapshot(vault, 1);
    const left = await snapshot(vault, 2, [parent.revision.revisionId]);
    const right = await snapshot(vault, 3, [parent.revision.revisionId]);
    const unrelated = await snapshot(other, 4);
    const pending = await snapshot(other, 5, [unrelated.revision.revisionId]);
    const independent = await snapshot(vault, 6);
    await seed(target, left, right, pending);
    await seed(source, parent, unrelated, independent);
    const args = [command, target.state, source.state, '--vault', vault,
        '--data-dir', target.data, '--source-data-dir', source.data];
    const required = command === 'repair' ? 1 : 2;
    const tips = command === 'repair' ? [left, right] : [left, right, independent];
    const before = database(target.data), backup = database(source.data);
    expectResult(run(...args)).toEqual({
        status: 0, out: `Required revisions: ${required}. Unavailable ancestors: 0.\n`, error: ''
    });
    expect(database(target.data)).toEqual(before);
    expect(database(source.data)).toEqual(backup);

    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: `Copied revisions: ${required}. Complete heads: ${tips.length}.\n`, error: ''
    });
    const repaired = database(target.data);
    // A gap-free vault no longer needs its backup mounted for repair.
    const backupData = command === 'repair' ? join(root, 'detached backup') : source.data;
    if (command === 'repair') renameSync(source.data, backupData);
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: `Copied revisions: 0. Complete heads: ${tips.length}.\n`, error: ''
    });
    expect(database(target.data)).toEqual(repaired);
    expect(database(backupData)).toEqual(backup);
    expect(await storeVaultHistory(target, vault)).toEqual({
        heads: tips.map(tip => tip.revision.revisionId).sort(), pending: [], missing: []
    });
    expect(await storeVaultHistory(target, other)).toEqual({
        heads: [], pending: [pending.revision.revisionId], missing: [unrelated.revision.revisionId]
    });
    await expectStored(target, parent, ...tips, pending);
});

test.each(['complete', 'repair'])('%s rejects an unavailable ancestor before copying any parent', async command => {
    const target = join(root, 'target'), source = join(root, 'source');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const child = await snapshot(vault, 2, [parent.revision.revisionId, nonce()]);
    await seed(target, child);
    await seed(source, parent);
    const before = database(target), backup = database(source);
    const args = [command, target, source, '--vault', vault];
    expectResult(run(...args)).toEqual({
        status: 0, out: 'Required revisions: 1. Unavailable ancestors: 1.\n', error: ''
    });
    expectResult(run(...args, '--apply')).toEqual({
        status: 1, out: '', error: 'Storage operation failed (missing).\n'
    });
    expect(database(target)).toEqual(before);
    expect(database(source)).toEqual(backup);
});

function expectUsage(args: string[]) {
    const result = run(...args);
    expectResult(result).toMatchObject({ status: 2, out: '' });
    expect(result.error).toContain('Usage:');
}

test.each(['complete', 'repair'])('%s requires one vault and rejects duplicate or misplaced options', name => {
    const target = join(root, 'target'), source = join(root, 'source');
    const command = [name, target, source];
    const args = [...command, '--vault', nonce()];
    for (const invalid of [
        command,
        [...command, '--vault', 'a-vault-name'],
        [...command, '--vault', ''],
        [...args, '--apply=false'],
        [...args, '--vault', nonce()],
        [...args, '--apply', '--apply'],
        [...args, '--source-data-dir', source, '--source-data-dir', target],
        [...args, '--output-data-dir', source]
    ]) expectUsage(invalid);
});

test('other commands reject history copy options before opening a store', () => {
    expectUsage(['history', 'target', '--apply']);
    expectUsage(['rebuild', 'target', 'source', '--apply']);
    expectUsage(['check', 'target', '--vault', nonce()]);
});

test('a competing complete process sees only committed revisions and retries its own branch after busy', async () => {
    const target = join(root, 'target'), first = join(root, 'source A'), second = join(root, 'source B');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const left = await snapshot(vault, 2, [parent.revision.revisionId]);
    const right = await snapshot(vault, 3, [parent.revision.revisionId]);
    await seed(target, parent);
    await seed(first, parent, left);
    await seed(second, parent, right);
    const originalA = database(first), originalB = database(second);
    const args = ['complete', target, second, '--vault', vault];

    // The guard runs after INSERT, while the first writer still holds the
    // transaction. Run both child processes here, but assert after commit.
    const during: ReturnType<typeof run>[] = [];
    const result = await completeVaultHistory(target, first, vault, () => {
        during.push(run('complete', target, first, '--vault', vault));
        during.push(run(...args, '--apply'));
    });
    expect(during).toHaveLength(2);
    expectResult(during[0]).toEqual({
        status: 0, out: 'Required revisions: 1. Unavailable ancestors: 0.\n', error: ''
    });
    expectResult(during[1]).toEqual({
        status: 1, out: '', error: 'Storage operation failed (busy).\n'
    });
    const leftId = left.revision.revisionId, rightId = right.revision.revisionId;
    expect(result).toEqual({ copied: [leftId], heads: [leftId], missing: [], pending: [] });
    expectResult(run(...args)).toEqual({
        status: 0, out: 'Required revisions: 1. Unavailable ancestors: 0.\n', error: ''
    });
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 1. Complete heads: 2.\n', error: ''
    });
    const completed = database(target);
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 0. Complete heads: 2.\n', error: ''
    });
    expect(database(target)).toEqual(completed);
    expect(await storeVaultHistory(target, vault)).toEqual({
        heads: [leftId, rightId].sort(), missing: [], pending: []
    });
    await expectStored(target, parent, left, right);
    expect(database(first)).toEqual(originalA);
    expect(database(second)).toEqual(originalB);
}, 15000);

test('repair resumes after recovering an interrupted second insert and leaves independent branches alone', async () => {
    const target = join(root, 'target'), source = join(root, 'source');
    const snapshot = await snapshots();
    const vault = nonce();
    const base = await snapshot(vault, 1);
    // Spill dirty pages to disk so the second insert requires rollback on reopen.
    const large = await snapshot(vault, 2, [base.revision.revisionId], 8 * 1024 * 1024);
    const tip = await snapshot(vault, 3, [large.revision.revisionId]);
    const local = await snapshot(vault, 4), unrelated = await snapshot(vault, 5);
    await seed(target, tip, local);
    await seed(source, base, large, unrelated);
    const backup = database(source);
    const child = Bun.spawnSync([
        process.execPath, '--no-install', join(import.meta.dir, 'interrupted-repair.ts'), target, source, vault
    ], { cwd: root, timeout: 10000 });
    expect(child.signalCode).toBe('SIGKILL');
    expectResult(run('check', target)).toEqual({
        status: 1, out: '', error: expect.stringContaining('Storage operation failed (recovery-required).')
    });
    expectResult(run('recover', target)).toEqual({
        status: 0, out: 'Verified 3 signed revisions and 9 ciphertext bytes.\n', error: ''
    });
    await expectStored(target, base, tip, local);
    const args = ['repair', target, source, '--vault', vault];
    expectResult(run(...args)).toEqual({
        status: 0, out: 'Required revisions: 1. Unavailable ancestors: 0.\n', error: ''
    });
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 1. Complete heads: 2.\n', error: ''
    });
    const repaired = database(target);
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 0. Complete heads: 2.\n', error: ''
    });
    expect(database(target)).toEqual(repaired);
    expect(database(source)).toEqual(backup);
    expect(await storeVaultHistory(target, vault)).toEqual({
        heads: [tip.revision.revisionId, local.revision.revisionId].sort(), pending: [], missing: []
    });
    await expectStored(target, base, large, tip, local);
}, 15000);

test('complete resumes at the first uncommitted revision after SQLite runs out of pages', async () => {
    const target = join(root, 'target'), source = join(root, 'source');
    const snapshot = await snapshots();
    const vault = nonce();
    const base = await snapshot(vault, 1);
    const middle = await snapshot(vault, 2, [base.revision.revisionId]);
    const large = await snapshot(vault, 3, [middle.revision.revisionId], 1024 * 1024);
    await seed(target, base);
    await seed(source, base, middle, large);
    const original = database(source);
    const args = ['complete', target, source, '--vault', vault];
    expectResult(invoke(root, [...args, '--apply'], 'limit-pages.ts')).toEqual({
        status: 1, out: '', error: 'Storage operation failed (storage-full).\n'
    });
    expect(await storeVaultHistory(target, vault)).toEqual({
        heads: [middle.revision.revisionId], missing: [], pending: []
    });
    await expectStored(target, base, middle);
    expectResult(run(...args)).toEqual({
        status: 0, out: 'Required revisions: 1. Unavailable ancestors: 0.\n', error: ''
    });
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 1. Complete heads: 1.\n', error: ''
    });
    expectResult(run(...args, '--apply')).toEqual({
        status: 0, out: 'Copied revisions: 0. Complete heads: 1.\n', error: ''
    });
    await expectStored(target, base, middle, large);
    expect(database(source)).toEqual(original);
});
