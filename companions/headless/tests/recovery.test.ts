import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
    copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { checkStore, openStore, recoverStore, storeReceipt, storeVaultHistory } from '../src';
import { expectStored, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'tail-loss-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function prepareDatabase(path: string, format: number) {
    const db = new Database(path, { readwrite: true });
    try {
        if (format === 1) db.exec('DROP TABLE receipts; PRAGMA user_version=1; VACUUM');
        const row = db.query<{ page_size: number }, []>('PRAGMA page_size').get();
        if (!row) throw Error('missing SQLite page size');
        return row.page_size;
    } finally { db.close(); }
}

test.each([1, 2])('a hot journal restores format %i after simulated loss of uncommitted tail pages', async format => {
    const source = join(root, 'interrupted');
    const database = join(source, 'revisions.sqlite');
    const make = await snapshots();
    const vault = nonce();
    const base = await make(vault, 1);
    const id = base.revision.revisionId;
    const next = await make(vault, 2, [id]);
    await seed(source, base);
    const page = prepareDatabase(database, format);
    const committed = statSync(database).size;
    const receipt = format === 1
        ? { vaultId: vault, revisionId: id, bytes: base.bytes.byteLength, recordedAt: null }
        : await storeReceipt(source, vault, id);

    const child = Bun.spawnSync([process.execPath, '--no-install', join(import.meta.dir, 'interrupted-writer.ts'), source],
        { timeout: 10000 });
    expect(child.signalCode).toBe('SIGKILL');
    const expanded = statSync(database).size;
    const journal = readFileSync(database + '-journal');
    expect(journal.length).toBeGreaterThan(0);
    expect(expanded).toBeGreaterThanOrEqual(committed + page);

    // Model two possible write losses in separate copies of the stopped process's
    // files. Keep the rollback journal and every previously committed page intact.
    for (const size of [expanded - page / 2, committed]) {
        const copy = join(root, String(size));
        const path = join(copy, 'revisions.sqlite');
        mkdirSync(copy, { mode: 0o700 });
        for (const name of ['config.json', 'revisions.sqlite', 'revisions.sqlite-journal']) {
            copyFileSync(join(source, name), join(copy, name));
        }
        truncateSync(path, size);
        await expect(checkStore(copy)).rejects.toMatchObject({ code: 'recovery-required' });
        expect(readFileSync(path + '-journal')).toEqual(journal);
        expect(await recoverStore(copy)).toEqual({ revisions: 1, bytes: base.bytes.byteLength });
        expect(existsSync(path + '-journal')).toBe(false);
        expect(statSync(path).size).toBe(committed);
        expect(await storeVaultHistory(copy, vault)).toEqual({ heads: [id], missing: [], pending: [] });
        await expectStored(copy, base);

        // A format upgrade, its imported receipts and the new insert must roll
        // back together. For an existing receipt index only the old row survives.
        const recovered = new Database(path, { readonly: true });
        try {
            expect(recovered.query('PRAGMA user_version').get()).toEqual({ user_version: format });
            if (format === 1) {
                expect(recovered.query("SELECT name FROM sqlite_schema WHERE name='receipts'").all()).toEqual([]);
            } else expect(recovered.query('SELECT * FROM receipts').all()).toEqual([receipt]);
        } finally { recovered.close(); }

        const writer = openStore(copy);
        try { await writer.putIfAbsent(next, () => {}); }
        finally { writer.close(); }
        await expectStored(copy, base, next);
        expect(await storeReceipt(copy, vault, id)).toEqual(receipt);
        expect(await storeReceipt(copy, vault, next.revision.revisionId)).toEqual({
            vaultId: vault, revisionId: next.revision.revisionId, bytes: next.bytes.byteLength,
            recordedAt: expect.any(Number)
        });
        expect(await checkStore(copy)).toEqual({ revisions: 2, bytes: base.bytes.byteLength + next.bytes.byteLength });
    }
    expect(statSync(database).size).toBe(expanded);
    expect(readFileSync(database + '-journal')).toEqual(journal);
}, 15000);
