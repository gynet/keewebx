import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadRevisions } from '@keewebx/sync/revision-transfer';
import { setup, wire } from '../../../shared/sync/tests/revision-transfer-fixture';
import { initStore, receiveHeadlessRevisions, storeReceipt, storeVaultHistory } from '../src';
import { expectStored } from './cli-fixture';

test('headless delivery returns application receipts for both versions and drains the sender queue', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-delivery-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const sender = await setup();
        const parent = await sender.enqueue();
        const child = await sender.enqueue();
        expect([...sender.pending.keys()]).toEqual([parent, child]);
        const pending = new Map(sender.pending);
        async function deliver() {
            const replies: string[] = [];
            let uploads = 0;
            const { transport } = wire(frame => {
                if (frame[0] !== 'data') return;
                if (frame[3] === 'stored') replies.push(frame[5]);
                if (frame[3] === 'snapshot') uploads++;
            });
            const [confirmed] = await Promise.all([
                uploadRevisions({ ...sender.from, transport }, sender.queue()),
                receiveHeadlessRevisions(directory, { ...sender.to, transport })
            ]);
            expect(replies).toEqual([parent, child]);
            expect(confirmed).toBe(2);
            expect(sender.pending.size).toBe(0);
            return uploads;
        }
        expect(await deliver()).toBe(2);

        // Restoring an older outbox must only request fresh confirmations.
        const database = join(directory, 'revisions.sqlite');
        const before = readFileSync(database);
        for (const [id, row] of pending) sender.pending.set(id, row);
        expect(await deliver()).toBe(0);
        expect(readFileSync(database)).toEqual(before);

        // Reopen the SQLite store independently of the completed transfer.
        await expectStored(directory, ...sender.source.values());
        const { vaultId } = sender.to;
        expect(await storeVaultHistory(directory, vaultId)).toEqual({ heads: [child], missing: [], pending: [] });
        for (const [revisionId, { bytes }] of sender.source) {
            expect(await storeReceipt(directory, vaultId, revisionId)).toEqual({
                vaultId, revisionId, bytes: bytes.byteLength, recordedAt: expect.any(Number)
            });
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
