import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { exportRevision } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'export-cli-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function sourceFiles(state: string, data = state) {
    return [readFileSync(join(state, 'config.json')), readFileSync(join(data, 'revisions.sqlite'))];
}

function expectExport(args: string[], bytes: ArrayBuffer) {
    expect(invoke(root, ['export', ...args])).toEqual({
        status: 0, out: `Exported ${bytes.byteLength} bytes.\n`, error: ''
    });
    expect(readFileSync(args[1])).toEqual(Buffer.from(bytes));
}

function expectFailure(args: string[], code: string) {
    expect(invoke(root, ['export', ...args])).toEqual({
        status: 1, out: '', error: `Storage operation failed (${code}).\n`
    });
}

test('export reopens a split store and selects the unique complete tip of the requested vault', async () => {
    const source = { state: join(root, 'source state'), data: join(root, 'source data') };
    const snapshot = await snapshots();
    const vault = nonce();
    // The tip has an earlier timestamp than its parent. Another vault has a gap.
    const parent = await snapshot(vault, 255);
    const tip = await snapshot(vault, 2, [parent.revision.revisionId], 8193);
    const unrelated = await snapshot(nonce(), 3, [nonce()]);
    await seed(source, tip, unrelated, parent);
    const before = sourceFiles(source.state, source.data);
    const output = join(root, 'latest copy.kdbx');
    const options = ['--vault', vault, '--data-dir', source.data];
    expectExport([source.state, output, ...options], tip.bytes);
    expectExport([source.state, join(root, 'earlier.kdbx'), ...options, '--revision', parent.revision.revisionId],
        parent.bytes);
    expectFailure([source.state, output, ...options, '--revision', parent.revision.revisionId], 'already-exists');
    expect(readFileSync(output)).toEqual(Buffer.from(tip.bytes));
    expect(sourceFiles(source.state, source.data)).toEqual(before);
    await expectStored(source, parent, tip, unrelated);
});

test('export leaves a fork untouched until a specific branch is requested', async () => {
    const source = join(root, 'source'), output = join(root, 'branch.kdbx');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const left = await snapshot(vault, 2, [parent.revision.revisionId]);
    const right = await snapshot(vault, 255, [parent.revision.revisionId]);
    await seed(source, parent, left, right);
    const before = sourceFiles(source);
    const args = [source, output, '--vault', vault];
    expectFailure(args, 'ambiguous');
    expect(existsSync(output)).toBe(false);
    expectExport([...args, '--revision', left.revision.revisionId], left.bytes);
    expect(sourceFiles(source)).toEqual(before);
    await expectStored(source, parent, left, right);
});

test.each(['one complete tip', 'no complete tip'])('export refuses a missing parent with %s', async other => {
    const source = join(root, 'source'), output = join(root, 'pending.kdbx');
    const snapshot = await snapshots();
    const vault = nonce();
    const complete = await snapshot(vault, 1);
    const pending = await snapshot(vault, 255, [nonce()]);
    const records = other === 'one complete tip' ? [complete, pending] : [pending];
    await seed(source, ...records);
    const before = sourceFiles(source);
    const args = [source, output, '--vault', vault];
    expectFailure(args, 'incomplete');
    expect(existsSync(output)).toBe(false);
    expectExport([...args, '--revision', pending.revision.revisionId], pending.bytes);
    expect(sourceFiles(source)).toEqual(before);
    await expectStored(source, ...records);
});

test('export never substitutes the current tip for a missing revision or a revision from another vault', async () => {
    const source = join(root, 'source'), output = join(root, 'missing.kdbx');
    const snapshot = await snapshots();
    const vault = nonce();
    const current = await snapshot(vault, 1);
    const other = await snapshot(nonce(), 2);
    await seed(source, current, other);
    const before = sourceFiles(source);
    for (const id of [nonce(), other.revision.revisionId]) {
        expectFailure([source, output, '--vault', vault, '--revision', id], 'missing');
        expect(existsSync(output)).toBe(false);
    }
    expectFailure([source, output, '--vault', nonce()], 'missing');
    expect(existsSync(output)).toBe(false);
    expect(sourceFiles(source)).toEqual(before);
    await expectStored(source, current, other);
});

test('export reports a concurrent commit before publishing and picks the new tip on retry', async () => {
    const source = join(root, 'store'), output = join(root, 'copy.kdbx');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const child = await snapshot(vault, 2, [parent.revision.revisionId]);
    await seed(source, parent);
    const db = new Database(join(source, 'revisions.sqlite'), { readwrite: true });
    try {
        const exporting = exportRevision(source, vault, output);
        // The export has read the old metadata and yielded to the verifier.
        db.run('INSERT INTO revisions (vaultId, revisionId, metadata, ciphertext) VALUES (?,?,?,?)',
            [vault, child.revision.revisionId, JSON.stringify(child.revision), new Uint8Array(child.bytes)]);
        await expect(exporting).rejects.toMatchObject({ code: 'busy' });
    } finally { db.close(); }
    expect(existsSync(output)).toBe(false);
    expectExport([source, output, '--vault', vault], child.bytes);
});

test('export never falls back to a parent when the selected bytes are damaged', async () => {
    const source = join(root, 'store'), output = join(root, 'copy.kdbx');
    const snapshot = await snapshots();
    const vault = nonce();
    const parent = await snapshot(vault, 1);
    const child = await snapshot(vault, 2, [parent.revision.revisionId]);
    await seed(source, parent, child);
    const db = new Database(join(source, 'revisions.sqlite'), { readwrite: true });
    try { db.run("UPDATE revisions SET ciphertext=x'00' WHERE revisionId=?", [child.revision.revisionId]); }
    finally { db.close(); }
    const args = [source, output, '--vault', vault];
    expectFailure(args, 'integrity');
    expectFailure([...args, '--revision', child.revision.revisionId], 'integrity');
    expect(existsSync(output)).toBe(false);
    expectExport([...args, '--revision', parent.revision.revisionId], parent.bytes);
});

test('export rejects destinations at or inside either split store directory', async () => {
    const source = { state: join(root, 'state'), data: join(root, 'data') };
    const snapshot = await snapshots();
    const vault = nonce();
    const current = await snapshot(vault, 1);
    await seed(source, current);
    const before = sourceFiles(source.state, source.data);
    const options = ['--vault', vault, '--data-dir', source.data];
    for (const directory of [source.state, source.data]) {
        const output = join(directory, 'copy.kdbx');
        expectFailure([source.state, directory, ...options], 'unsafe-path');
        expectFailure([source.state, output, ...options], 'unsafe-path');
        expect(existsSync(output)).toBe(false);
    }
    expect(sourceFiles(source.state, source.data)).toEqual(before);
    await expectStored(source, current);
});

test('two exporters targeting one name publish only the winning file', async () => {
    const source = join(root, 'store'), output = join(root, 'copy.kdbx');
    const make = await snapshots();
    const vault = nonce();
    const records = [await make(vault, 1, [], 65536), await make(vault, 2, [], 65536)];
    await seed(source, ...records);
    const results = await Promise.all(records.map(async ({ revision }) => {
        const child = Bun.spawn([process.execPath, '--no-install', join(import.meta.dir, '../src/cli.ts'),
            'export', source, output, '--vault', vault, '--revision', revision.revisionId],
            { cwd: root, stdout: 'pipe', stderr: 'pipe' });
        const [status, out, error] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()
        ]);
        return { status, out, error };
    }));
    const winner = results.findIndex(result => result.status === 0);
    expect(winner).not.toBe(-1);
    expect(results[winner]).toEqual({ status: 0, out: 'Exported 65536 bytes.\n', error: '' });
    expect(results[1 - winner]).toEqual({ status: 1, out: '', error: 'Storage operation failed (already-exists).\n' });
    expect(readFileSync(output)).toEqual(Buffer.from(records[winner].bytes));
    expect(readdirSync(root).sort()).toEqual(['copy.kdbx', 'store']);
    await expectStored(source, ...records);
});

test('export validates its destination, vault and optional revision before opening the store', () => {
    const command = ['export', 'source', 'copy.kdbx'];
    const args = [...command, '--vault', nonce()];
    for (const invalid of [
        command,
        ['export', 'source', '--vault', nonce()],
        [...args, 'extra.kdbx'],
        [...command, '--vault', 'vault-name'],
        [...args, '--vault', nonce()],
        [...args, '--revision', 'version-name'],
        [...args, '--revision', nonce(), '--revision', nonce()],
        [...args, '--data-dir', 'data', '--data-dir', 'other'],
        [...args, '--source-data-dir', 'backup'],
        [...args, '--output-data-dir', 'data'],
        [...args, '--apply'],
        ['history', 'source', '--revision', nonce()]
    ]) {
        const result = invoke(root, invalid);
        expect(result).toMatchObject({ status: 2, out: '' });
        expect(result.error).toContain('Usage:');
    }
    expect(existsSync(join(root, 'copy.kdbx'))).toBe(false);
}, 15000);
