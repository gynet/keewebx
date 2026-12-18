import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
    existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
    symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { backupStore, checkStore, rebuildStore, storeReceipt, storeVaultHistory } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string, backups: string;
beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'backup-cli-'));
    backups = join(root, 'backups');
    mkdirSync(backups);
});
afterEach(() => { rmSync(root, { recursive: true }); });

test('backup preserves both branches and restores independently of the original split store', async () => {
    const source = { state: join(root, 'state'), data: join(root, 'data') };
    const make = await snapshots();
    const vault = nonce();
    const parent = await make(vault, 1);
    const left = await make(vault, 2, [parent.revision.revisionId]);
    const right = await make(vault, 3, [parent.revision.revisionId]);
    const other = await make(nonce(), 4);
    await seed(source, parent, left, right, other);
    const receipt = await storeReceipt(source, vault, left.revision.revisionId);
    const config = readFileSync(join(source.state, 'config.json'));
    const database = readFileSync(join(source.data, 'revisions.sqlite'));
    const args = ['backup', 'state', 'copy 1', '--data-dir', 'data', '--backup-dir', 'backups'];
    expect(invoke(root, args)).toEqual({
        status: 0, out: 'Backed up and verified 4 revisions and 12 ciphertext bytes.\n', error: ''
    });
    const copy = join(backups, 'copy 1');
    expect(readFileSync(join(copy, 'config.json'))).not.toEqual(config);
    expect(readFileSync(join(source.state, 'config.json'))).toEqual(config);
    expect(readFileSync(join(source.data, 'revisions.sqlite'))).toEqual(database);

    renameSync(source.state, join(root, 'old state'));
    renameSync(source.data, join(root, 'old data'));
    expect(invoke(root, ['check', copy]).status).toBe(0);
    expect(await rebuildStore(copy, source)).toEqual({ revisions: 4, bytes: 12 });
    await expectStored(source, parent, left, right, other);
    expect(await storeReceipt(source, vault, left.revision.revisionId)).toEqual(receipt);
    expect(await storeVaultHistory(source, vault)).toEqual({
        heads: [left.revision.revisionId, right.revision.revisionId].sort(), missing: [], pending: []
    });
});

test('competing copies never overwrite a name, including a prior unfinished backup', async () => {
    const source = join(root, 'store');
    const make = await snapshots();
    const record = await make(nonce(), 1);
    await seed(source, record);
    const first = backupStore(source, backups, 'first');
    await expect(backupStore(source, backups, 'first')).rejects.toMatchObject({ code: 'already-exists' });
    expect(await first).toEqual({ revisions: 1, bytes: 3 });
    const copy = join(backups, 'first');
    const before = readFileSync(join(copy, 'revisions.sqlite'));
    expect(invoke(root, ['backup', source, 'first', '--backup-dir', backups])).toEqual({
        status: 1, out: '', error: 'Storage operation failed (already-exists).\n'
    });
    expect(readFileSync(join(copy, 'revisions.sqlite'))).toEqual(before);
    await expectStored(copy, record);
    const partial = join(backups, 'partial');
    mkdirSync(partial);
    await expect(backupStore(source, backups, 'partial')).rejects.toMatchObject({ code: 'already-exists' });
    expect(readdirSync(partial)).toEqual([]);
});

test('an external replacement during a backup leaves both versions and the previous copy intact', async () => {
    const source = join(root, 'store');
    const make = await snapshots();
    const record = await make(nonce(), 1);
    await seed(source, record);
    await backupStore(source, backups, 'good');
    const database = join(source, 'revisions.sqlite');
    const original = join(source, 'original.sqlite');
    const before = readFileSync(database);
    // SQLite has staged the snapshot and the first asynchronous readback is pending.
    const pending = backupStore(source, backups, 'second');
    renameSync(database, original);
    writeFileSync(database, 'replacement', { flag: 'wx' });
    await expect(pending).rejects.toMatchObject({ code: 'store-changed' });
    expect(readFileSync(database, 'utf8')).toBe('replacement');
    expect(readFileSync(original)).toEqual(before);
    expect(existsSync(join(backups, 'second', 'config.json'))).toBe(false);
    await expectStored(join(backups, 'good'), record);
});

test('backup requires an existing, independent parent outside both store directories', async () => {
    const source = { state: join(root, 'state'), data: join(root, 'data') };
    await seed(source);
    const alias = join(root, 'alias');
    symlinkSync(backups, alias);
    const file = join(root, 'file');
    writeFileSync(file, 'original');
    const stateChild = join(source.state, 'copies'), dataChild = join(source.data, 'copies');
    mkdirSync(stateChild);
    mkdirSync(dataChild);
    for (const parent of [root, source.state, source.data, stateChild, dataChild, alias, file, '', ' ', 'a\0b']) {
        await expect(backupStore(source, parent, 'copy')).rejects.toMatchObject({ code: 'unsafe-path' });
    }
    await expect(backupStore(source, join(root, 'absent'), 'copy')).rejects.toMatchObject({ code: 'missing' });
    for (const dir of [root, source.state, source.data, stateChild, dataChild, backups]) {
        expect(existsSync(join(dir, 'copy'))).toBe(false);
    }
    expect(readFileSync(file, 'utf8')).toBe('original');
    expect(await checkStore(source)).toEqual({ revisions: 0, bytes: 0 });
});

test('backup accepts only a single name inside the requested backup directory', async () => {
    const source = join(root, 'store');
    await seed(source);
    for (const name of ['', '  ', '.', '..', 'sub/name', '../escape', 'sub\\name', '/copy', 'copy/', 'x\0y']) {
        await expect(backupStore(source, backups, name)).rejects.toMatchObject({ code: 'unsafe-path' });
    }
    expect(readdirSync(backups)).toEqual([]);
    expect(existsSync(join(root, 'escape'))).toBe(false);
});

test('backup refuses missing, duplicate and unrelated options before opening a store', () => {
    const command = ['backup', 'store', 'copy'];
    const args = [...command, '--backup-dir', 'backups'];
    for (const invalid of [
        command,
        ['backup', 'store', '--backup-dir', 'backups'],
        [...args, 'extra'],
        [...args, '--backup-dir', 'other'],
        [...args, '--data-dir', 'data', '--data-dir', 'other'],
        [...args, '--output-data-dir', 'data'],
        [...args, '--source-data-dir', 'data'],
        [...args, '--vault', nonce()],
        [...args, '--revision', nonce()],
        [...args, '--apply'],
        ['init', 'store', '--backup-dir', 'backups'],
        ['rebuild', 'store', 'copy', '--backup-dir', 'backups']
    ]) {
        const result = invoke(root, invalid);
        expect(result).toMatchObject({ status: 2, out: '' });
        expect(result.error).toContain('Usage:');
    }
    expect(readdirSync(root)).toEqual(['backups']);
}, 15000);
