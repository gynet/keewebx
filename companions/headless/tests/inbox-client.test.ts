import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { openInbox } from '@keewebx/headless/inbox-client';
import { initStore, storeReceipt, storeStatus } from '../src';
import { expectStored, snapshots } from './cli-fixture';

const cli = join(import.meta.dir, '../src/cli.ts');
let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'inbox-client-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

test('the host drains one write on close and recovers its receipt after a split-store restart', async () => {
    const location = { state: join(root, 'state'), data: join(root, 'data') };
    initStore(location);
    const make = await snapshots();
    const vault = nonce();
    const snapshot = await make(vault, 1, [], 256 * 1024 + 1);
    const id = snapshot.revision.revisionId;
    const first = await openInbox(cli, location, vault);
    try {
        expect(await first.read(id)).toBeUndefined();
        const write = first.put(snapshot);
        const busy = first.read(id);
        const closing = first.close();
        await expect(busy).rejects.toThrow('busy');
        expect(first.close()).toBe(closing);
        await write;
        await closing;
        expect(await first.exited).toBeUndefined();
        await expect(first.read(id)).rejects.toThrow('closed');
    } finally { await first.close(); }

    const original = await storeReceipt(location, vault, id);
    const second = await openInbox(cli, location, vault);
    try {
        const found = await second.read(id);
        expect(found).toEqual(snapshot);
        expect(found?.bytes.byteLength).toBe(snapshot.bytes.byteLength);
        await second.put(snapshot);
    } finally { await second.close(); }
    expect(await storeReceipt(location, vault, id)).toEqual(original);
    expect(storeStatus(location).revisions).toBe(1);
    await expectStored(location, snapshot);
}, 15000);

test('a mismatched vault leaves the worker available for its configured vault', async () => {
    const location = join(root, 'store');
    initStore(location);
    const vault = nonce();
    const make = await snapshots();
    const snapshot = await make(vault, 1);
    const client = await openInbox(cli, location, vault);
    try {
        await expect(client.put(await make(nonce(), 2))).rejects.toThrow('vault');
        await client.put(snapshot);
        expect(await client.read(snapshot.revision.revisionId)).toEqual(snapshot);
    } finally { await client.close(); }
    expect(storeStatus(location).revisions).toBe(1);
});

// Short-lived CLI stand-ins isolate process lifecycle failures from store tests.
function worker(source: string, vault = nonce()) {
    const path = join(root, 'worker.js');
    writeFileSync(path, source);
    return openInbox(path, root, vault);
}

test('an exit before ready rejects startup', async () => {
    await expect(worker('process.exit(1);')).rejects.toThrow('Inbox');
});

test('an idle worker exit is observable before the next request', async () => {
    const client = await worker(`
        process.send({ type: 'ready' });
        setTimeout(() => process.exit(1), 100);
    `);
    const failure = await client.exited;
    expect(failure).toBeInstanceOf(Error);
    await expect(client.read(nonce())).rejects.toBe(failure);
    await expect(client.close()).rejects.toBe(failure);
});

test('an interrupted write never resolves as stored and close reports the same error', async () => {
    const make = await snapshots();
    const vault = nonce();
    const snapshot = await make(vault, 1);
    const client = await worker(`
        process.on('message', () => process.exit(1));
        process.send({ type: 'ready' });
    `, vault);
    await expect(client.put(snapshot)).rejects.toThrow('Inbox');
    const failure = await client.exited;
    expect(failure).toBeInstanceOf(Error);
    await expect(client.close()).rejects.toBe(failure);
});

test('an unrelated reply retires the worker before another read', async () => {
    const client = await worker(`
        process.on('message', () => process.send({ type: 'stored' }));
        process.send({ type: 'ready' });
    `);
    await expect(client.read(nonce())).rejects.toThrow('Unexpected inbox snapshot');
    await expect(client.close()).rejects.toThrow('Unexpected inbox snapshot');
});
