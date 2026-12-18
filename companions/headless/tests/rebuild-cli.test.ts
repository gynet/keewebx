import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { openStore } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'rebuild-cli-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function run(...args: string[]) {
    return invoke(root, args);
}

const integrityFailure = { status: 1, out: '', error: 'Storage operation failed (integrity).\n' };

async function sourceWithoutPrimaryKey(options: { duplicate?: boolean; size?: number } = {}) {
    const source = join(root, 'source');
    const destination = { state: join(root, 'new state'), data: join(root, 'new data') };
    const makeSnapshot = await snapshots();
    const snapshot = await makeSnapshot(nonce(), 1, [], options.size);
    await seed(source, snapshot);

    // A table copied with AS SELECT preserves the rows but loses the composite key.
    const database = join(source, 'revisions.sqlite');
    const db = new Database(database, { readwrite: true });
    try {
        db.exec(`
            ALTER TABLE revisions RENAME TO original;
            CREATE TABLE revisions AS SELECT * FROM original;
        `);
        if (options.duplicate) db.exec('INSERT INTO revisions SELECT * FROM original');
        db.exec('DROP TABLE original');
    } finally { db.close(); }
    const sourceFiles = () => [readFileSync(database), readFileSync(join(source, 'config.json'))];
    const rebuild = (preload?: string) => invoke(root,
        ['rebuild', source, destination.state, '--output-data-dir', destination.data], preload);
    return { source, database, destination, makeSnapshot, snapshot, sourceFiles, rebuild };
}

test('rebuild restores a missing primary key in a writable split store without changing the source', async () => {
    const { source, destination, makeSnapshot, snapshot, sourceFiles, rebuild } = await sourceWithoutPrimaryKey();
    const before = sourceFiles();
    expect(run('check', source)).toEqual(integrityFailure);
    expect(run('recover', source)).toEqual(integrityFailure);
    expect(rebuild()).toEqual({
        status: 0, out: 'Rebuilt and verified 1 revisions and 3 ciphertext bytes.\n', error: ''
    });

    const { vaultId, revisionId } = snapshot.revision;
    const child = await makeSnapshot(vaultId, 2, [revisionId]);
    const copy = openStore(destination);
    try {
        expect(await copy.read(vaultId, revisionId)).toEqual(snapshot);
        await copy.putIfAbsent(snapshot, () => {});
        await copy.putIfAbsent(child, () => {});
    } finally { copy.close(); }
    await expectStored(destination, snapshot, child);
    expect(run('check', destination.state, '--data-dir', destination.data)).toEqual({
        status: 0, out: 'Verified 2 signed revisions and 6 ciphertext bytes.\n', error: ''
    });
    expect(sourceFiles()).toEqual(before);
});

test('rebuild refuses duplicate revision keys without publishing a configuration or changing the source', async () => {
    const { destination, sourceFiles, rebuild } = await sourceWithoutPrimaryKey({ duplicate: true });
    const before = sourceFiles();
    expect(rebuild()).toEqual(integrityFailure);
    expect(existsSync(join(destination.state, 'config.json'))).toBe(false);
    expect(sourceFiles()).toEqual(before);
});

test.each([
    ['an extra column', 'ALTER TABLE revisions ADD COLUMN review TEXT'],
    ['an extra index', 'CREATE INDEX original_order ON revisions(revisionId)'],
    ['a missing payload', 'UPDATE revisions SET ciphertext=NULL'],
    ['a damaged payload', "UPDATE revisions SET ciphertext=x'01'"]
])('a keyless table with %s is left intact for inspection', async (_, change) => {
    const { database, destination, sourceFiles, rebuild } = await sourceWithoutPrimaryKey();
    const db = new Database(database, { readwrite: true });
    try { db.exec(change); } finally { db.close(); }
    const before = sourceFiles();
    expect(rebuild()).toEqual(integrityFailure);
    expect(existsSync(join(destination.state, 'config.json'))).toBe(false);
    expect(sourceFiles()).toEqual(before);
});

test('running out of pages while restoring a missing key leaves a retryable original', async () => {
    const { source, destination, snapshot, sourceFiles, rebuild } = await sourceWithoutPrimaryKey({ size: 1024 * 1024 });
    const before = sourceFiles();
    expect(rebuild('limit-pages.ts')).toEqual({
        status: 1, out: '', error: 'Storage operation failed (storage-full).\n'
    });
    expect(existsSync(join(destination.state, 'config.json'))).toBe(false);
    const retry = join(root, 'retry');
    expect(run('rebuild', source, retry).status).toBe(0);
    await expectStored(retry, snapshot);
    expect(sourceFiles()).toEqual(before);
});

test('an additional unique constraint cannot silently replace another revision during an append', async () => {
    const source = join(root, 'original');
    const destination = join(root, 'rebuilt');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const child = await snapshot(vault, 2, [parent.revision.revisionId]);
    await seed(source, parent);
    const database = join(source, 'revisions.sqlite');
    const writer = openStore(source);
    const db = new Database(database, { readwrite: true });
    try {
        db.exec(`
            ALTER TABLE revisions RENAME TO original;
            CREATE TABLE revisions (
                vaultId TEXT, revisionId TEXT, metadata TEXT NOT NULL, ciphertext BLOB NOT NULL,
                PRIMARY KEY(vaultId, revisionId), UNIQUE(vaultId) ON CONFLICT REPLACE
            ) STRICT, WITHOUT ROWID;
            INSERT INTO revisions SELECT * FROM original;
            DROP TABLE original;
        `);
    } finally { db.close(); }
    const before = readFileSync(database);
    try {
        await expect(writer.putIfAbsent(child, () => {})).rejects.toMatchObject({ code: 'integrity' });
        expect(await writer.read(vault, parent.revision.revisionId)).toEqual(parent);
        expect(await writer.read(vault, child.revision.revisionId)).toBeUndefined();
    } finally { writer.close(); }
    expect(run('check', source)).toEqual(integrityFailure);
    expect(run('rebuild', source, destination)).toEqual(integrityFailure);
    expect(existsSync(join(destination, 'config.json'))).toBe(false);
    expect(readFileSync(database)).toEqual(before);
});
