import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadRevisions } from '@keewebx/sync/revision-transfer';
import { setup, wire } from '../../../shared/sync/tests/revision-transfer-fixture';
import { initStore, receiveHeadlessRevisions, runHeadlessReceiver, storeReceipt, storeVaultHistory } from '../src';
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

test('a running receiver confirms a restored queue and accepts only the new snapshot on reconnect', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-reconnect-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const sender = await setup();
        const parent = await sender.enqueue();
        const pending = new Map(sender.pending);
        const uploads: string[] = [], receipts: string[] = [];
        function batch() {
            return wire(frame => {
                if (frame[0] !== 'data') return;
                if (frame[3] === 'snapshot') uploads.push(frame[5]);
                if (frame[3] === 'stored') receipts.push(frame[5]);
            }).transport;
        }
        const first = batch(), second = batch();
        const connections = [first, second, wire().transport];
        let listening!: () => void;
        const idle = new Promise<void>(resolve => { listening = resolve; });
        const controller = new AbortController();
        const receiver = runHeadlessReceiver(directory, {
            ...sender.to, signal: controller.signal,
            transport: {
                open(room, events) {
                    const next = connections.shift();
                    if (!next) throw Error('unexpected connection');
                    const channel = next.open(room, events);
                    if (!connections.length) listening();
                    return channel;
                }
            }
        });
        const publish = (transport: typeof first) =>
            Promise.race([receiver, uploadRevisions({ ...sender.from, transport }, sender.queue())]);
        try {
            expect(await publish(first)).toBe(1);
            expect(sender.pending.size).toBe(0);
            for (const [id, row] of pending) sender.pending.set(id, row);
            const child = await sender.enqueue();
            expect(await publish(second)).toBe(2);
            expect(sender.pending.size).toBe(0);
            expect(uploads).toEqual([parent, child]);
            expect(receipts).toEqual([parent, parent, child]);
            // Stop only once the next link is waiting with no publisher.
            await Promise.race([receiver, idle]);
        } finally {
            controller.abort();
            await expect(receiver).rejects.toThrow('revision link aborted');
        }
        await expectStored(directory, ...sender.source.values());
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
