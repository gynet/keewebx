import { expect } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectDelivery } from '../core/queue-delivery';
import { checkSaved, editEntry, historyRows, offlineEditor, reopen, testReceiver } from '../core/queue-editor';
import { checkpoint, pendingTasks, resumeStorage, test } from '../core/queue-restart';
import { loadStorage } from '../core/revision-fixture';
import { readInboxes } from '../pair/inboxes';

type Copy = Awaited<ReturnType<typeof readInboxes>>[number];

function archive(directory: string, vaultId: string) {
    const cli = resolve(__dirname, '../../companions/headless/src/cli.ts');
    const reader = resolve(__dirname, '../../companions/headless/tests/browser-copies.ts');
    const writer = resolve(__dirname, '../../companions/headless/tests/interrupt-after-commit.ts');
    const options = { encoding: 'utf8', timeout: 10_000 } as const;
    execFileSync('bun', ['--no-install', cli, 'init', directory], options);
    const request = (id: string) => [
        '--no-install', cli, 'receipt', directory, '--vault', vaultId, '--revision', id
    ];
    return {
        bytes: () => readFileSync(join(directory, 'revisions.sqlite')),
        interrupt(id: string, copy: Copy) {
            const result = spawnSync('bun', ['--no-install', writer, directory, vaultId, id], {
                ...options, input: JSON.stringify(copy)
            });
            if (result.error) throw result.error;
            expect(result.stderr).toBe('');
            expect(result.signal).toBe('SIGKILL');
            expect(result.stdout).toBe('');
        },
        copies(): unknown {
            return JSON.parse(execFileSync('bun', ['--no-install', reader, 'read', directory, vaultId], options));
        },
        receipt(id: string): unknown {
            return JSON.parse(execFileSync('bun', request(id), options));
        },
        expectMissing(id: string) {
            const result = spawnSync('bun', request(id), options);
            expect(result.status).toBe(1);
            expect(result.stdout).toBe('');
            expect(result.stderr).toContain('Storage operation failed (missing).');
        }
    };
}

// The browser fixture owns the protocol receipt. SQLite independently records
// the received bytes. A local CLI receipt must never clear an editor task.
test('recover a lost confirmation after editor restart and an interrupted SQLite writer',
    async ({ runPair }) => {
        test.setTimeout(120_000);
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'offline-recovery-'));
        try {
            await runPair.withReceiver(async (storage, startSender) => {
                await loadStorage(storage);
                const receiver = await testReceiver(storage);
                const saved = await startSender(async page => {
                    const app = await offlineEditor(page, { receiver });
                    await reopen(page, app.password, 'Travel');
                    await editEntry(page, 'Travel', 'Parent');
                    await expect.poll(() => pendingTasks(app)).toHaveLength(1);
                    const parent = await checkSaved(app, 'Parent', 1);
                    const disk = archive(join(root, 'store'), app.target.vaultId);
                    disk.expectMissing(parent.id);
                    const delivery = await connectDelivery(app, async (stage, id) => {
                        if (stage !== 'write') return;
                        const copies = await readInboxes(storage, app);
                        expect(copies).toEqual([{ revision: parent.revision, history: parent.history }]);
                        disk.interrupt(id, copies[0]);
                    });
                    expect(await delivery.replay(parent.id, true)).toMatchObject({
                        confirmed: false, proof: false, queued: 1, writes: 1
                    });
                    expect(delivery.stats).toEqual({ lookups: 1, payloads: 1, writes: 1 });
                    await editEntry(page, 'Parent', 'Child');
                    await expect.poll(() => pendingTasks(app)).toHaveLength(2);
                    const child = await checkSaved(app, 'Child', 2);
                    expect(child.parents).toEqual([parent.id]);
                    return { state: checkpoint(app), disk, parent, child, tasks: await pendingTasks(app) };
                });

                const { state, disk, parent, child, tasks } = saved;
                const before = disk.bytes();
                expect(disk.copies()).toEqual([{ revision: parent.revision, history: parent.history }]);
                const receipt = disk.receipt(parent.id);
                expect(receipt).toEqual({
                    vaultId: state.target.vaultId, revisionId: parent.id,
                    bytes: parent.history.length, recordedAt: expect.any(Number)
                });
                disk.expectMissing(child.id);
                const remaining = tasks.filter(row => row.revisionId === child.id);
                expect(remaining).toHaveLength(1);
                await startSender(async page => {
                    const app = await resumeStorage(page, state);
                    expect(await pendingTasks(app)).toEqual(tasks);
                    expect(await historyRows(app)).toEqual({ queued: 2, snapshots: 2, receipts: 0 });
                    const delivery = await connectDelivery({ ...app, receiver });
                    expect(await delivery.replay(parent.id)).toEqual({
                        confirmed: true, proof: true, queued: 1, writes: 0,
                        heads: [parent.id], missing: [], bytes: parent.primary
                    });
                    expect(delivery.stats).toEqual({ lookups: 1, payloads: 0, writes: 0 });
                    expect(await pendingTasks(app)).toEqual(remaining);
                });
                await startSender(async page => {
                    const app = await resumeStorage(page, state);
                    expect(await pendingTasks(app)).toEqual(remaining);
                    expect(await historyRows(app)).toEqual({ queued: 1, snapshots: 2, receipts: 1 });
                    expect((await checkSaved(app, 'Child', 2)).primary).toEqual(child.primary);
                });
                expect(disk.receipt(parent.id)).toEqual(receipt);
                expect(disk.bytes()).toEqual(before);
            });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
