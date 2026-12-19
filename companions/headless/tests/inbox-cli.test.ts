import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import type { RevisionSnapshot } from '@keewebx/sync/revision';
import { initStore, storeReceipt, storeStatus, type StorageErrorCode, type StoreLocation } from '../src';
import { expectStored, invoke, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'inbox-cli-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function put({ revision, bytes }: RevisionSnapshot) {
    return { type: 'put', revision, bytes: Buffer.from(bytes).toString('base64') };
}

type Request = (message: object) => Promise<unknown>;

async function withInbox(location: StoreLocation, vault: string,
    run: (child: ChildProcess, request: Request) => Promise<void>, failure?: StorageErrorCode) {
    const paths = typeof location === 'string' ? [location] : [location.state, '--data-dir', location.data];
    const child = spawn(process.execPath, ['--no-install', join(import.meta.dir, '../src/cli.ts'),
        'inbox', ...paths, '--vault', vault], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json'
    });
    const closed = once(child, 'close');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    let stdout = '', stderr = '', replies = 0, consumed = 0;
    child.stdout!.on('data', data => { stdout += data; });
    child.stderr!.on('data', data => { stderr += data; });
    child.on('message', () => { replies++; });
    async function next(message?: object) {
        const reply = once(child, 'message');
        if (message) child.send(message);
        const [value] = await Promise.race([reply, closed.then(() => { throw Error('inbox exited before reply'); })]);
        consumed++;
        return value;
    }
    try {
        expect(await next()).toEqual({ type: 'ready' });
        await run(child, next);
        expect(await closed).toEqual([failure ? 1 : 0, null]);
        expect(replies).toBe(consumed);
        expect(stdout).toBe('');
        expect(stderr).toBe(failure ? `Storage operation failed (${failure}).\n` : '');
    } finally {
        clearTimeout(deadline);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
    }
}

test('a persistent inbox recovers a committed revision after restart and never duplicates its receipt', async () => {
    const location = { state: join(root, 'state'), data: join(root, 'data') };
    initStore(location);
    const make = await snapshots();
    const vault = nonce();
    // Exercise a payload larger than a typical pipe buffer in both directions.
    const first = await make(vault, 1, [], 256 * 1024 + 1);
    const read = { type: 'read', revisionId: first.revision.revisionId };
    const second = await make(vault, 2, [read.revisionId]);
    await withInbox(location, vault, async (child, request) => {
        expect(await request(read)).toEqual({ type: 'missing' });
        expect(await request(put(first))).toEqual({ type: 'stored' });
        child.disconnect();
    });
    const original = await storeReceipt(location, vault, read.revisionId);
    await withInbox(location, vault, async (child, request) => {
        expect(await request(read)).toEqual({ ...put(first), type: 'snapshot' });
        expect(await request(put(first))).toEqual({ type: 'stored' });
        expect(await request(put(second))).toEqual({ type: 'stored' });
        child.kill('SIGTERM');
    });
    expect(storeStatus(location)).toEqual({ vaults: 1, revisions: 2, bytes: first.bytes.byteLength + second.bytes.byteLength });
    expect(await storeReceipt(location, vault, read.revisionId)).toEqual(original);
    await expectStored(location, first, second);
}, 15000);

test('an inbox requires a parent IPC channel', () => {
    const directory = join(root, 'store');
    initStore(directory);
    const result = invoke(root, ['inbox', directory, '--vault', nonce()]);
    expect(result).toEqual({ status: 1, out: '', error: 'Storage operation failed (invalid-config).\n' });
});

test('wrong-vault and malformed writes exit without a receipt or a stored revision', async () => {
    const directory = join(root, 'store');
    initStore(directory);
    const make = await snapshots();
    const vault = nonce();
    const valid = put(await make(vault, 1));
    for (const message of [put(await make(nonce(), 1)), { type: 'put' }, { ...valid, bytes: valid.bytes + '!' }]) {
        await withInbox(directory, vault, async child => { child.send(message); }, 'invalid-snapshot');
        expect(storeStatus(directory).revisions).toBe(0);
    }
}, 20000);

test('replacing the store while the inbox is idle leaves both directories unchanged', async () => {
    const directory = join(root, 'store'), original = join(root, 'original');
    initStore(directory);
    const make = await snapshots();
    const vault = nonce();
    const message = put(await make(vault, 1));
    await withInbox(directory, vault, async child => {
        renameSync(directory, original);
        initStore(directory);
        child.send(message);
    }, 'store-changed');
    expect(storeStatus(directory).revisions).toBe(0);
    expect(storeStatus(original).revisions).toBe(0);
}, 10000);
