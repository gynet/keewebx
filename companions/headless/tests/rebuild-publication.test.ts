import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { checkStore, storeReceipt } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'rebuild-publication-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

async function rebuild(name: string) {
    const source = join(root, 'source');
    const target = join(root, name);
    const make = await snapshots();
    const record = await make(nonce(), 1);
    await seed(source, record);
    const files = () => ['config.json', 'revisions.sqlite'].map(file => readFileSync(join(source, file)));
    const original = files();
    const result = invoke(root, ['rebuild', source, target], 'interfere-rebuild.ts');
    expect(files()).toEqual(original);
    return { source, target, record, result };
}

test('rebuild rejects a different store ID in the staged SQLite snapshot', async () => {
    const { target, result } = await rebuild('changed-id');
    expect(result).toEqual({ status: 1, out: '', error: 'Storage operation failed (invalid-config).\n' });
    expect(existsSync(join(target, 'config.json'))).toBe(false);
});

test('rebuild excludes another SQLite writer until the verified configuration is published', async () => {
    const { source, target, record, result } = await rebuild('competing-writer');
    expect(result).toMatchObject({ status: 0, error: 'SQLITE_BUSY\n' });
    await expectStored(target, record);
    expect(await checkStore(target)).toEqual({ revisions: 1, bytes: record.bytes.byteLength });
    const { vaultId, revisionId } = record.revision;
    expect(await storeReceipt(target, vaultId, revisionId)).toEqual(await storeReceipt(source, vaultId, revisionId));
});
