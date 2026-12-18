// Synthetic peer for the independent-machine storage trial. The test owns one
// volatile session. Each request reopens SQLite and reconstructs the receiver.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { revisionNode, type VaultRevision } from '@keewebx/sync/revision';
import { channel, sourceCommit } from '../../../e2e/exchange/channel';
import { checkStore, exportRevision, initStore, storeReceipt, storeVaultHistory } from '../src';
import { openReceiverStore } from '../src/store';

interface Offer {
    requestId: string;
    revision: VaultRevision;
    bytes?: number[];
}

async function run(root: string) {
    const directory = join(root, 'store');
    initStore(directory);
    const wire = channel(root, 'runner');
    const device = await identity(await generateIdentity());
    const commit = sourceCommit();
    await wire.send('ready', { commit, peer: device.publicKey });
    const source = await wire.receive<{ commit: string; author: string; vaultId: string }>('source');
    assert.equal(source.commit, commit);
    const { author, vaultId } = source;
    const grant = nonce();
    const database = () => readFileSync(join(directory, 'revisions.sqlite'));

    async function answer({ revision, requestId, bytes }: Offer) {
        const store = openReceiverStore(directory);
        try {
            const node = revisionNode(store, device, vaultId, (id, peer, action) =>
                id === vaultId && peer === author && action === 'write' ? grant : undefined);
            if (!bytes) return await node.stored(author, requestId, revision);
            return await node.put(author, requestId, { revision, bytes: Uint8Array.from(bytes).buffer });
        } finally { store.close(); }
    }

    const ids: string[] = [];
    let total = 0;
    for (const step of ['parent', 'child', 'latest'] as const) {
        const lookup = await wire.receive<Offer>(step + '-lookup');
        assert.equal(lookup.bytes, undefined);
        assert.deepEqual(lookup.revision.parents, ids.slice(-1));
        assert.equal(await answer(lookup), undefined);
        await wire.send(step + '-lookup-reply', null);

        const upload = await wire.receive<Offer>(step + '-save');
        assert.equal(upload.requestId, lookup.requestId);
        assert.deepEqual(upload.revision, lookup.revision);
        const { revision, bytes } = upload;
        assert.ok(bytes?.length);
        const id = revision.revisionId;
        ids.push(id);
        total += bytes.length;
        if (step === 'child') {
            // Lose the writer itself before any confirmation can be made.
            const writer = Bun.spawnSync([process.execPath, '--no-install', join(import.meta.dir, 'interrupt-after-commit.ts'),
                directory, vaultId, id], {
                stdin: Buffer.from(JSON.stringify({ revision, history: bytes })), timeout: 15000
            });
            assert.equal(writer.signalCode, 'SIGKILL');
            assert.equal(writer.stdout.length, 0);
            assert.equal(writer.stderr.length, 0);
        } else {
            const result = await answer(upload);
            assert.ok(result && result.revisionId === id);
            if (step === 'latest') await wire.send(step + '-save-reply', result);
        }

        const receipt = await storeReceipt(directory, vaultId, id);
        assert.equal(receipt.bytes, bytes.length);
        if (step !== 'latest') {
            const before = database();
            // No response reaches the editor until it reconnects with a fresh request.
            await wire.send(step + '-save-reply', null);
            const retry = await wire.receive<Offer>(step + '-retry-lookup');
            assert.equal(retry.bytes, undefined);
            assert.notEqual(retry.requestId, upload.requestId);
            assert.deepEqual(retry.revision, revision);
            const recovered = await answer(retry);
            assert.ok(recovered && recovered.revisionId === id);
            assert.deepEqual(await storeReceipt(directory, vaultId, id), receipt);
            assert.deepEqual(database(), before);
            await wire.send(step + '-retry-lookup-reply', recovered);
        }
        const file = join(root, step + '.kdbx');
        await exportRevision(directory, vaultId, file, id);
        assert.deepEqual(readFileSync(file), Buffer.from(bytes));
        const cli = process.env.KEEWEBX_KEEPASSXC_CLI || (process.env.GITHUB_ACTIONS === 'true' ? 'keepassxc-cli' : '');
        if (cli) {
            const titles = execFileSync(cli, ['ls', '-q', file], {
                encoding: 'utf8', input: 'disposable fixture\n', timeout: 15000
            }).trim().split(/\r?\n/).filter(title => !title.endsWith('/'));
            assert.deepEqual(titles, [step[0].toUpperCase() + step.slice(1)]);
            console.log('Verified exported title with KeePassXC', step);
        }
        console.log('Verified', step, 'from a reopened store');
    }

    assert.deepEqual(await checkStore(directory), { revisions: 3, bytes: total });
    assert.deepEqual(await storeVaultHistory(directory, vaultId), { heads: ids.slice(-1), pending: [], missing: [] });
    await wire.send('verified', ids);
    assert.deepEqual(await wire.receive('complete'), ids);
    console.log('PASS three payloads, two lookup-only recoveries and a fresh delivery');
}

const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-exchange-'));
try { await run(root); }
finally { rmSync(root, { recursive: true, force: true }); }
