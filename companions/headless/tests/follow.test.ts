import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { nonce } from '@keewebx/crypto';
import type { RevisionSnapshot } from '@keewebx/sync/revision';
import {
    followVaultHistory, initStore, openStore, storeReceipt, storeStatus, storeVaultHistory, type StoreLocation
} from '../src';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'follow-store-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function split(name: string) {
    return { state: join(root, name + '-state'), data: join(root, name + '-data') };
}

async function append(location: StoreLocation, ...items: RevisionSnapshot[]) {
    const writer = openStore(location);
    try {
        for (const item of items) await writer.putIfAbsent(item, () => {});
    } finally { writer.close(); }
}

test('watch requires explicit application to a different store and one selected vault', async () => {
    const target = join(root, 'target'), source = join(root, 'source');
    const vault = nonce();
    initStore(target);
    initStore(source);
    const args = [target, source, '--vault', vault, '--watch'];
    for (const command of [
        ['complete', ...args], ['repair', ...args, '--apply'], ['start', target, '--watch'],
        ['complete', ...args, '--apply', '--watch'], ['complete', target, source, '--apply', '--watch']
    ]) expect(invoke(root, command).status).toBe(2);
    const same = followVaultHistory(target, target, vault, new AbortController().signal);
    await expect(same.next()).rejects.toMatchObject({ code: 'invalid-config' });
    expect(storeStatus(target).revisions).toBe(0);
});

test('the CLI follows one vault across split stores, preserves competing edits and resumes without writing twice', async () => {
    const source = split('source'), target = split('target');
    const vault = nonce(), other = nonce(), make = await snapshots();
    const parent = await make(vault, 1);
    const branch = (n: number) => make(vault, n, [parent.revision.revisionId]);
    const left = await branch(2), right = await branch(3);
    await seed(source, parent, await make(other, 4));
    await seed(target, parent, left);
    const cli = join(import.meta.dir, '../src/cli.ts');
    const args = ['complete', target.state, source.state, '--data-dir', target.data,
        '--source-data-dir', source.data, '--vault', vault, '--apply', '--watch'];
    const child = Bun.spawn([process.execPath, '--no-install', cli, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
    const output = lines[Symbol.asyncIterator]();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10000);
    try {
        expect((await output.next()).value).toBe('Copied revisions: 0. Complete heads: 1.');
        await append(source, right);
        expect((await output.next()).value).toBe('Copied revisions: 1. Complete heads: 2.');
        child.kill('SIGTERM');
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stderr).text()).toBe('');
    } finally {
        clearTimeout(deadline);
        lines.close();
        if (child.exitCode === null) child.kill('SIGKILL');
        await child.exited;
    }
    expect(storeStatus(target).revisions).toBe(3);
    expect((await storeVaultHistory(target, vault)).heads).toEqual(
        [left.revision.revisionId, right.revision.revisionId].sort());
    expect((await storeVaultHistory(source, vault)).heads).toEqual([right.revision.revisionId]);
    await expectStored(target, parent, left, right);
    const receipt = await storeReceipt(target, vault, right.revision.revisionId);
    const database = () => readFileSync(join(target.data, 'revisions.sqlite'));
    const original = database();
    const abort = new AbortController();
    const resumed = followVaultHistory(target, source, vault, abort.signal);
    try {
        expect((await resumed.next()).value).toEqual({ state: 'complete', copied: 0, heads: 2 });
        abort.abort();
        expect((await resumed.next()).done).toBe(true);
    } finally { await resumed.return(undefined); }
    expect(await storeReceipt(target, vault, right.revision.revisionId)).toEqual(receipt);
    expect(database()).toEqual(original);
}, 15000);

for (const side of ['source', 'target']) {
    test(`a missing parent arriving on the ${side} wakes a pending copy`, async () => {
        const source = split('source'), target = split('target');
        const vault = nonce(), make = await snapshots();
        const parent = await make(vault, 1);
        const child = await make(vault, 2, [parent.revision.revisionId]);
        await seed(source, child);
        initStore(target);
        const updates = followVaultHistory(target, source, vault, AbortSignal.timeout(6000));
        try {
            expect((await updates.next()).value).toEqual({ state: 'waiting', missing: 1 });
            expect(storeStatus(target).revisions).toBe(0);
            await append(side === 'target' ? target : source, parent);
            expect((await updates.next()).value).toEqual({
                state: 'complete', copied: side === 'source' ? 2 : 1, heads: 1
            });
            await expectStored(target, parent, child);
        } finally { await updates.return(undefined); }
    }, 8000);

    test(`replacing the ${side} ends the watch without writing to a new store`, async () => {
        const source = split('source'), target = split('target');
        initStore(source);
        initStore(target);
        const vault = nonce(), make = await snapshots();
        const updates = followVaultHistory(target, source, vault, AbortSignal.timeout(6000));
        try {
            expect((await updates.next()).value).toEqual({ state: 'complete', copied: 0, heads: 0 });
            const replaced = side === 'target' ? target : source;
            renameSync(replaced.data, join(root, 'previous-data'));
            renameSync(replaced.state, join(root, 'previous-state'));
            initStore(replaced);
            await append(source, await make(vault, 1));
            await expect(updates.next()).rejects.toMatchObject({ code: 'store-changed' });
            expect(storeStatus(target).revisions).toBe(0);
        } finally { await updates.return(undefined); }
    }, 8000);
}

test('a transient writer lock is retried even when the source has no further changes', async () => {
    const source = split('source'), target = split('target');
    initStore(source);
    initStore(target);
    const vault = nonce(), make = await snapshots();
    const updates = followVaultHistory(target, source, vault, AbortSignal.timeout(10000));
    const writer = new Database(join(target.data, 'revisions.sqlite'));
    try {
        expect((await updates.next()).value).toEqual({ state: 'complete', copied: 0, heads: 0 });
        await append(source, await make(vault, 1));
        writer.exec('BEGIN IMMEDIATE');
        expect((await updates.next()).value).toEqual({ state: 'busy' });
        writer.exec('ROLLBACK');
        expect((await updates.next()).value).toEqual({ state: 'complete', copied: 1, heads: 1 });
    } finally {
        writer.close();
        await updates.return(undefined);
    }
}, 12000);

test('a running receiver continues to use the original directories when its caller reuses the options', async () => {
    const source = split('source'), target = split('target'), next = split('next');
    const options = { ...target };
    const vault = nonce(), make = await snapshots();
    for (const directory of [source, target, next]) initStore(directory);
    const updates = followVaultHistory(options, source, vault, AbortSignal.timeout(6000));
    try {
        expect((await updates.next()).value).toEqual({ state: 'complete', copied: 0, heads: 0 });
        Object.assign(options, next);
        await append(source, await make(vault, 1));
        expect((await updates.next()).value).toEqual({ state: 'complete', copied: 1, heads: 1 });
        expect(storeStatus(target).revisions).toBe(1);
        expect(storeStatus(next).revisions).toBe(0);
    } finally { await updates.return(undefined); }
}, 8000);
