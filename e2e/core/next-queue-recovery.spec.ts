import { expect, test } from '@playwright/test';
import { loadStorage } from './revision-fixture';

test('two local stores recover a lost confirmation and an out-of-order parent after reopening', { tag: '@queue-smoke' }, async ({ page }) => {
    await loadStorage(page);
    const result = await page.evaluate(async () => {
        const { open, signer, file, vault, nonce, allow, signRevision, revisionNode, revisionQueue,
            revisionGraph, savedReport, failure, observeOutbox, scheduleVaultQueue } = window.revisionTest;
        const [writer, reader] = await Promise.all([signer(), signer()]);
        const author = writer.publicKey, peer = reader.publicKey, grantId = nonce();
        const destination = { key: peer, scope: vault, grantId };
        const writes: number[] = [];

        async function connect() {
            const source = await open('source'), target = await open('target');
            const { queue, snapshots } = source.stores();
            const received = target.stores().snapshots;
            const outbox = revisionQueue(queue, snapshots, author, () => grantId);
            const local = revisionNode(received, reader, vault, () => grantId);
            async function task(id: string) {
                const rows = await outbox.pending(vault, peer);
                const row = rows.find(row => row.revisionId === id);
                if (!row) throw Error('missing persisted task');
                return row;
            }

            async function status() {
                const rows = await received.list(vault);
                const { heads, pending, missing } = await revisionGraph(vault, rows);
                const { queued } = await savedReport(source.db, file, vault);
                return { queued, count: rows.length, heads, pending, missing };
            }

            // Local IndexedDB only. Interrupt between a durable write and its confirmation.
            function retry(row: Awaited<ReturnType<typeof task>>, interrupt = false) {
                return outbox.retry(row, {
                    peer, async publish(id, snapshot, guard, beforePayload) {
                        const receipt = await local.stored(author, id, snapshot.revision);
                        if (receipt) return receipt;
                        await beforePayload();
                        guard();
                        writes.push(new Uint8Array(snapshot.bytes)[0]);
                        const saved = await local.put(author, id, snapshot);
                        if (interrupt) throw Error('interrupted');
                        return saved;
                    }
                });
            }
            return { source, target, queue, task, retry, status, close() { source.db.close(); target.db.close(); } };
        }

        const first = await connect();
        await first.source.save();
        await first.target.save();
        await first.source.authorizeStorage([{ peer, vaultId: vault, grantId }]);
        async function stage(value: number, parents: string[]) {
            const bytes = Uint8Array.of(value).buffer;
            await first.source.edit(store => store.put(bytes, file));
            const revision = await signRevision(writer, { vaultId: vault, parents, timestamp: 1 }, bytes);
            if (!await first.queue.stage(destination, author, { bytes, revision }, allow)) throw Error('expected new work');
            return revision.revisionId;
        }
        const parent = await stage(1, []);
        const child = await stage(2, [parent]);
        const old = await first.task(child);
        const interrupted = await failure(first.retry(old, true));
        first.close();

        const resumed = await connect();
        const before = await resumed.status();
        const confirmed = await resumed.retry(await resumed.task(child));
        const incomplete = await resumed.status();
        resumed.close();

        const final = await connect();
        const stale = await final.retry(old);
        const controller = new AbortController();
        const completed = await new Promise<boolean>((resolve, reject) => {
            observeOutbox(final.source.db, file, vault, controller.signal, async key => {
                try {
                    if (key !== peer) throw Error('unexpected destination');
                    const wake = scheduleVaultQueue(final.source.db.name, file, vault, controller.signal, async () => {
                        resolve(await final.retry(await final.task(parent)));
                    });
                    await wake();
                } catch (error) { reject(error); }
            });
        });
        controller.abort();
        const after = await final.status();
        final.close();
        return { parent, child, interrupted, before, confirmed, incomplete, stale, completed, after, writes };
    });

    const { parent, child } = result;
    const gap = { count: 1, heads: [], pending: [child], missing: [parent] };
    expect(result.interrupted).toBe('interrupted');
    expect(result.before).toEqual({ ...gap, queued: 2 });
    expect(result.confirmed).toBe(true);
    expect(result.incomplete).toEqual({ ...gap, queued: 1 });
    expect(result.stale).toBe(false);
    expect(result.completed).toBe(true);
    expect(result.after).toEqual({ queued: 0, count: 2, heads: [child], pending: [], missing: [] });
    expect(result.writes).toEqual([2, 1]);
});
