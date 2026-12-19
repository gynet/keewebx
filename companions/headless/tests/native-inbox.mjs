import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openInbox } from '../src/inbox-client.ts';

// Reuse the synthetic KDBX trial after its standalone verification.
const executable = realpathSync(process.argv[2]);
const trial = realpathSync(process.argv[3]);
const { rows, format } = JSON.parse(readFileSync(join(trial, 'volume-trial.json'), 'utf8'));
assert.equal(format, 'keewebx-volume-kdbx-v1');
const [parent, tip] = rows.latest;
const { vaultId, revisionId } = tip;

async function withWorker(location, run) {
    const worker = await openInbox({ executable }, location, vaultId);
    try {
        await run(worker);
    } finally { await worker.close(); }
    assert.equal(await worker.exited, undefined);
}

const root = mkdtempSync(join(realpathSync(tmpdir()), 'keewebx-native-'));
try {
    // The already running Node host must be the only runtime we supply.
    const empty = join(root, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;
    const target = { state: join(root, 'target state'), data: join(root, 'target data') };
    const cli = (command, ...args) => execFileSync(executable,
        [command, target.state, '--data-dir', target.data, ...args], { cwd: root, encoding: 'utf8', timeout: 10000 });
    const receipt = () => cli('receipt', '--vault', vaultId, '--revision', revisionId);
    cli('init');

    const snapshots = [];
    await withWorker(join(trial, 'backups', 'copy'), async source => {
        for (const row of [parent, tip]) {
            const snapshot = await source.read(row.revisionId);
            assert.equal(snapshot?.bytes.byteLength, row.bytes);
            snapshots.push(snapshot);
        }
    });
    await withWorker(target, async receiver => {
        assert.equal(await receiver.read(revisionId), undefined);
        for (const snapshot of snapshots) await receiver.put(snapshot);
    });
    const confirmed = receipt();
    await withWorker(target, async restarted => {
        await restarted.put(snapshots[1]);
        for (const snapshot of snapshots) {
            const stored = await restarted.read(snapshot.revision.revisionId);
            assert.ok(isDeepStrictEqual(stored, snapshot), 'Snapshot changed across process restart');
        }
    });
    assert.equal(receipt(), confirmed);
    const index = JSON.parse(cli('list', '--vault', vaultId));
    assert.equal(index.revisions.length, 2);
    assert.deepEqual(index.heads, [revisionId]);
    console.log('PASS native inbox with empty PATH, two KDBX versions and one unchanged receipt after replay');
} finally { rmSync(root, { recursive: true }); }
