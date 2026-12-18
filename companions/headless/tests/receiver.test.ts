import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as transfer from '@keewebx/sync/revision-transfer';
import { receiveHeadlessRevisions } from '../src/receiver';
import { seed, snapshots } from './cli-fixture';

test('an interrupted batch releases its store and a later batch can read the committed copy', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-receiver-'));
    const location = { state: join(root, 'state'), data: join(root, 'data') };
    // The transfer owns the link. Only exercise the wrapper's lifetime with real SQLite handles.
    const link = {} as transfer.RevisionLink;
    const receive = spyOn(transfer, 'receiveRevisions');
    try {
        await seed(location);
        const snapshot = await (await snapshots())('a'.repeat(64), 1);
        const { vaultId, revisionId } = snapshot.revision;
        const interruption = Error('interrupted after commit');
        receive.mockImplementationOnce(async (input, store) => {
            expect(input).toBe(link);
            await store.putIfAbsent(snapshot, () => {});
            throw interruption;
        });
        await expect(receiveHeadlessRevisions(location, link)).rejects.toBe(interruption);
        const first = receive.mock.calls[0][1];
        await expect(first.read(vaultId, revisionId)).rejects.toMatchObject({ code: 'closed' });

        receive.mockImplementationOnce(async (input, store) => {
            expect(input).toBe(link);
            expect(await store.read(vaultId, revisionId)).toEqual(snapshot);
        });
        await receiveHeadlessRevisions(location, link);
        expect(receive).toHaveBeenCalledTimes(2);
        const second = receive.mock.calls[1][1];
        expect(second).not.toBe(first);
        await expect(second.read(vaultId, revisionId)).rejects.toMatchObject({ code: 'closed' });
    } finally {
        receive.mockRestore();
        rmSync(root, { recursive: true, force: true });
    }
});
