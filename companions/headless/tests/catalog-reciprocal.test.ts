import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStore, repairVaultHistory, storeReceipt, storeVaultHistory } from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

test('a reverse completion during merge repair leaves only the uncommitted parent to retry', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'reciprocal-history-'));
    try {
        const a = join(root, 'first'), b = join(root, 'second');
        const vault = 'a'.repeat(64);
        const first = await snapshots(), second = await snapshots();
        const base = await first(vault, 1);
        const left = await first(vault, 2, [base.revision.revisionId]);
        const right = await second(vault, 3, [base.revision.revisionId]);
        const tip = await second(vault, 4, [right.revision.revisionId]);
        const merge = await first(vault, 5, [left.revision.revisionId, tip.revision.revisionId]);
        const history = [base, left, right, tip, merge];
        const bytes = history.reduce((sum, row) => sum + row.bytes.byteLength, 0);
        await seed(a, base, left, merge);
        await seed(b, base, right, tip);
        const apply = (command: 'repair' | 'complete', target: string, source: string) =>
            invoke(root, [command, target, source, '--vault', vault, '--apply']);
        const result = (copied: number) => ({
            status: 0, out: `Copied revisions: ${copied}. Complete heads: 1.\n`, error: ''
        });
        const database = (directory: string) => readFileSync(join(directory, 'revisions.sqlite'));

        // A has committed right and staged tip. The reverse process can use
        // its own tip to finish the merge while changing A's source view.
        let attempts = 0;
        let reverse: ReturnType<typeof apply> | undefined;
        await expect(repairVaultHistory(a, b, vault, () => {
            if (++attempts === 2) reverse = apply('complete', b, a);
        })).rejects.toMatchObject({ code: 'busy' });
        expect(attempts).toBe(2);
        expect(reverse).toEqual(result(2));
        expect(await storeVaultHistory(a, vault)).toEqual({
            heads: [left.revision.revisionId, right.revision.revisionId].sort(),
            pending: [merge.revision.revisionId], missing: [tip.revision.revisionId]
        });
        await expectStored(a, base, left, right, merge);
        const retained = await storeReceipt(a, vault, right.revision.revisionId);
        await expect(storeReceipt(a, vault, tip.revision.revisionId)).rejects.toMatchObject({ code: 'missing' });
        const complete = { heads: [merge.revision.revisionId], pending: [], missing: [] };
        expect(await storeVaultHistory(b, vault)).toEqual(complete);
        await expectStored(b, ...history);

        const beforeRetry = database(b);
        expect(apply('repair', a, b)).toEqual(result(1));
        expect(await storeReceipt(a, vault, right.revision.revisionId)).toEqual(retained);
        const afterRetry = database(a);
        for (const [target, source] of [[a, b], [b, a]]) {
            expect(apply('repair', target, source)).toEqual(result(0));
            expect(apply('complete', target, source)).toEqual(result(0));
            expect(await storeVaultHistory(target, vault)).toEqual(complete);
            expect(await checkStore(target)).toEqual({ revisions: history.length, bytes });
            await expectStored(target, ...history);
        }
        expect(database(a)).toEqual(afterRetry);
        expect(database(b)).toEqual(beforeRetry);
    } finally { rmSync(root, { recursive: true }); }
}, 15000);
