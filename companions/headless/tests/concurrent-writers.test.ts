import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import type { RevisionSnapshot } from '@keewebx/sync/revision';
import { checkStore, storeReceipt, storeVaultHistory } from '../src';
import { invoke, seed, snapshots } from './cli-fixture';

const helper = join(import.meta.dir, 'browser-copies.ts');
const preload = join(import.meta.dir, 'writer-ready.ts');
let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'concurrent-writers-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function copy({ revision, bytes }: RevisionSnapshot) {
    return { revision, history: Array.from(new Uint8Array(bytes)) };
}

function launchWriter(directory: string, vault: string) {
    return Bun.spawn([process.execPath, '--no-install', '--preload', preload, helper, 'stage', directory, vault], {
        cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', timeout: 5000
    });
}

async function race(directory: string, versions: RevisionSnapshot[]) {
    const writers: ReturnType<typeof launchWriter>[] = [];
    try {
        for (const { revision } of versions) writers.push(launchWriter(directory, revision.vaultId));
        // Release all inputs together only once every independent process has
        // opened the same store. For format 1 the first commit also migrates it.
        await Promise.all(writers.map(async writer => {
            const output = writer.stdout.getReader();
            try { expect(new TextDecoder().decode((await output.read()).value)).toBe('R'); }
            finally { output.releaseLock(); }
        }));
        await Promise.all(writers.map(async (writer, i) => {
            writer.stdin.write(JSON.stringify([copy(versions[i])]));
            await writer.stdin.end();
            const [status, error] = await Promise.all([writer.exited, new Response(writer.stderr).text()]);
            expect({ status, error }).toEqual({ status: 0, error: '' });
        }));
    } finally {
        for (const writer of writers) if (writer.exitCode === null) writer.kill();
        await Promise.all(writers.map(writer => writer.exited));
    }
}

test.each([1, 2])('independent writers preserve both forks and stable receipts from format %i', async format => {
    const directory = join(root, 'store');
    const database = join(directory, 'revisions.sqlite');
    const vault = nonce();
    const make = await snapshots();
    const parent = await make(vault, 1);
    const parents = [parent.revision.revisionId];
    const left = await make(vault, 2, parents, 33);
    const right = await make(vault, 3, parents, 47);
    await seed(directory, parent);
    if (format === 1) {
        const db = new Database(database, { readwrite: true });
        try { db.exec('DROP TABLE receipts; PRAGMA user_version=1'); }
        finally { db.close(); }
    }
    await race(directory, [left, right, right, left]);
    const versions = [parent, left, right];
    const receipts = await Promise.all(versions.map(({ revision }) =>
        storeReceipt(directory, vault, revision.revisionId)));
    const before = readFileSync(database);
    await race(directory, [right, left]);
    expect(readFileSync(database)).toEqual(before);
    expect(await checkStore(directory)).toEqual({
        revisions: versions.length, bytes: versions.reduce((sum, version) => sum + version.bytes.byteLength, 0)
    });
    expect(await storeVaultHistory(directory, vault)).toEqual({
        heads: [left.revision.revisionId, right.revision.revisionId].sort(), pending: [], missing: []
    });

    const reader = Bun.spawnSync([process.execPath, '--no-install', helper, 'read', directory, vault],
        { cwd: root, timeout: 5000 });
    expect(reader.exitCode).toBe(0);
    const copies = JSON.parse(reader.stdout.toString());
    expect(copies).toHaveLength(3);
    for (const [i, version] of versions.entries()) {
        expect(copies).toContainEqual(copy(version));
        const revisionId = version.revision.revisionId;
        expect(receipts[i]).toEqual({
            vaultId: vault, revisionId, bytes: version.bytes.byteLength,
            recordedAt: format === 1 && version === parent ? null : expect.any(Number)
        });
        const result = invoke(root, ['receipt', directory, '--vault', vault, '--revision', revisionId]);
        expect(result.status).toBe(0);
        expect(JSON.parse(result.out)).toEqual(receipts[i]);
    }
}, 15000);
