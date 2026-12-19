import assert from 'node:assert/strict';
import { expect, type Page } from '@playwright/test';
import { localReceiver } from '../core/queue-delivery';
import { testReceiver, type EditorStorage } from '../core/queue-editor';
import type { Saved } from '../core/queue-forks';
import { readInboxes } from '../pair/inboxes';
import type { StoreCopy } from '../../extensions/keewebx-mesh/tests/local-upload';
import type { Channel } from './channel';

type Request = Parameters<StoreCopy>[0];
type Response = NonNullable<Awaited<ReturnType<StoreCopy>>> | null;

declare global {
    interface Window {
        exchangeCopy(request: Request, online: boolean): ReturnType<StoreCopy>;
    }
}

export function storedReceipts({ other, target }: EditorStorage, versions: Saved[]) {
    return other.evaluate(async ({ target: { id, vaultId, peer, grantId }, revisions }) => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const { queue } = cache.stores(id, vaultId);
            const grant = { key: peer, scope: vaultId, grantId };
            return await Promise.all(revisions.map(revision => queue.stored(grant, revision)));
        } finally { cache.db.close(); }
    }, { target, revisions: versions.map(version => version.revision) });
}

export async function forward(page: Page, channel: Channel, steps: string[]) {
    const remaining = [...steps];
    const unexpected: string[] = [];
    let completed = 0;
    let failure: Error | undefined;
    const send: StoreCopy = async request => {
        const step = remaining.shift();
        const kind = request.bytes ? 'save' : 'lookup';
        if (!step?.endsWith('-' + kind)) {
            unexpected.push(kind);
            throw Error('Unexpected ' + kind + ' for ' + step);
        }
        await channel.send(step, request);
        const response = await channel.receive<Response>(step + '-reply');
        if (response) {
            assert.equal(response.requestId, request.requestId);
            assert.equal(response.revisionId, request.revision.revisionId);
        }
        completed++;
        return response ?? undefined;
    };
    await page.exposeFunction('exchangeCopy', async (request: Request, online: boolean) => {
        try {
            assert.equal(online, true, 'Delivery started while offline');
            return await send(request);
        } catch (error) {
            // The app keeps failed uploads queued. Retain the actual cause for the test.
            failure ??= error instanceof Error ? error : Error('Delivery callback failed');
            throw failure;
        }
    });
    // Sample at invocation, before either the browser or the test can go online.
    await page.addInitScript(() => {
        window.storeFixtureCopy = request => window.exchangeCopy(request, navigator.onLine);
    });
    return async () => {
        await expect.poll(() => {
            if (failure) throw failure;
            return completed;
        }, { timeout: 180_000 }).toBe(steps.length);
        expect(unexpected).toEqual([]);
    };
}

// The receiving page stays alive while the other machine restarts its editor.
// Its file ID and browser profile never travel with the revision.
export async function inbox(page: Page, channel: Channel) {
    const receiver = await testReceiver(page);
    const peer = await receiver.evaluate(reader => reader.publicKey);
    const grantId = await page.evaluate(() => window.revisionTest.nonce());
    let box: ReturnType<typeof localReceiver> | undefined;
    let vault = '';
    const target = () => ({ id: 'received', grantId, peer, vaultId: vault });

    async function receive(step: string, drop = false) {
        const request = await channel.receive<Request>(step);
        assert.equal(!!request.bytes, step.endsWith('-save'));
        vault ||= request.revision.vaultId;
        box ??= localReceiver({ target: target(), receiver });
        const receipt = await box.storeCopy(request);
        assert.equal(!!receipt, !!request.bytes || step === 'retry-lookup');
        // The original receipt is deliberately withheld after durable storage.
        // A retry must recover a fresh receipt without sending the file again.
        await channel.send(step + '-reply', drop ? null : receipt ?? null);
        return request.revision.revisionId;
    }

    async function copy(id: string) {
        const copies = await readInboxes(page, { target: target() });
        const row = copies.find(item => item.revision.revisionId === id);
        assert.ok(row);
        return { ...row, primary: row.history, id };
    }

    return {
        peer,
        target,
        async accept(name: 'base' | 'left' | 'right' | 'merge') {
            const id = await receive(name + '-lookup');
            assert.equal(await receive(name + '-save', name === 'base'), id);
            return copy(id);
        },
        async recover(id: string) {
            assert.equal(await receive('retry-lookup'), id);
            assert.deepEqual(box?.stats, { lookups: 2, payloads: 1, writes: 1 });
            return copy(id);
        },
        stats: () => box?.stats
    };
}
