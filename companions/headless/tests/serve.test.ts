import { expect, jest, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { catalog, type Offer } from '@keewebx/sync/catalog';
import { link, me } from '../../../shared/p2p/tests/link';
import { initStore, openStore, StorageError, storeStatus } from '../src';
import { pairingNetwork } from '../src/pair-device';
import { servePeer } from '../src/serve';
import { kdbx } from './volume-kdbx.mjs';

const offer = () => ({ id: nonce(), name: 'Private fixture' });

async function fixture(options: Partial<Pick<Parameters<typeof servePeer>[0], 'store' | 'current'>> = {}) {
    const wire = link();
    const [local, browser] = await Promise.all([me(), me()]);
    const secret = nonce();
    const controller = new AbortController();
    const listening = Promise.withResolvers<void>();
    const retries: number[] = [];
    const logs: string[] = [];
    const running = servePeer({
        local, peer: { key: browser.publicKey, secret }, signal: controller.signal,
        transport: { open(...args) {
            const channel = wire.transport.open(...args);
            listening.resolve();
            return channel;
        } },
        current() {}, log(message) { logs.push(message); }, ...options
    }, async ms => {
        if (retries.length >= 3) throw Error('Unexpected retry loop');
        retries.push(ms);
    });
    // A storage failure can finish the server while the wire is still draining.
    const result = running.then(() => undefined, error => error);
    let sender: Awaited<ReturnType<typeof catalog>> | undefined;

    // A completed write may dispatch the next request after the last frame was delivered.
    async function pump(until: () => boolean) {
        const deadline = performance.now() + 2500;
        while (!until()) {
            if (performance.now() >= deadline) throw Error('Timed out waiting for a catalog event');
            if (wire.queue.length) await wire.drain();
            else await Bun.sleep(1);
        }
    }

    async function connect(offers: Offer[], read: (item: Offer) => Promise<ArrayBuffer>) {
        await pump(() => wire.endpoints.some(end => !end.closed));
        const endpoint = wire.endpoints.at(-1)!;
        const previous = logs.length;
        let listed: number | undefined;
        sender = await catalog(wire.transport, browser, pairingNetwork(), { key: local.publicKey, secret }, {
            current: () => true, async list() { return offers; }, read,
            changed(state) { if (state.ready) listed = state.available.length; },
            received() { throw Error('The node must never send a copy'); },
            closed() {}
        });
        await wire.handshake();
        await pump(() => logs.slice(previous).includes('Peer online.'));
        expect(listed).toBe(0);
        return () => {
            sender!.stop();
            endpoint.closed = true;
            endpoint.events.closed();
        };
    }

    return {
        pump, connect, retries, logs, result, endpoints: wire.endpoints, listening: listening.promise,
        async stop() {
            controller.abort();
            sender?.stop();
            await result;
            expect(wire.endpoints.every(end => end.closed)).toBe(true);
            expect(logs.some(line => [secret, local.publicKey, browser.publicKey, 'Private fixture']
                .some(value => line.includes(value)))).toBe(false);
        }
    };
}

test('idle discovery stays online, but a stalled negotiation and a discovery outage trigger retries', async () => {
    jest.useFakeTimers();
    const server = await fixture();
    try {
        await server.listening;
        jest.advanceTimersByTime(3_600_000);
        jest.useRealTimers();
        await Bun.sleep(1);
        const first = server.endpoints[0];
        expect(first.closed).toBe(false);
        jest.useFakeTimers();
        first.events.negotiating!();
        jest.advanceTimersByTime(45_000);
        jest.useRealTimers();
        await server.pump(() => server.endpoints.length === 2);
        expect(first.closed).toBe(true);
        server.endpoints[1].events.unreachable!('relay');
        await server.pump(() => server.endpoints.length === 3);
        expect(server.logs).toEqual(['Mesh discovery unavailable. Retrying.']);
        expect(server.retries).toHaveLength(2);
    } finally {
        jest.useRealTimers();
        await server.stop();
    }
});

test('presence alone can reconnect without requesting shared files', async () => {
    const server = await fixture();
    let reads = 0;
    const read = async () => { reads++; throw Error('unexpected read'); };
    try {
        const disconnect = await server.connect([offer()], read);
        disconnect();
        await server.connect([offer()], read);
        expect(server.retries).toHaveLength(1);
        expect(server.retries[0]).toBeGreaterThan(0);
        expect(reads).toBe(0);
    } finally { await server.stop(); }
    expect(await server.result).toBeUndefined();
});

test('a store receives each offer after the prior write, then deduplicates a fresh listing', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'serve-store-'));
    const directory = join(root, 'store');
    try {
        initStore(directory);
        const store = openStore(directory);
        const server = await fixture({ store });
        try {
            const items = [offer(), offer()];
            const bytes = await kdbx.save('Example');
            const reads: number[] = [];
            const read = async (item: Offer) => {
                reads.push(items.indexOf(item));
                if (reads.length === 2) expect(storeStatus(directory).revisions).toBe(1);
                return bytes.slice(0);
            };
            const disconnect = await server.connect(items, read);
            await server.pump(() => server.logs.filter(line => line === 'Snapshot saved.').length === 2);
            expect(reads).toEqual([0, 1]);
            disconnect();
            await server.connect([items[1]], read);
            await server.pump(() => server.logs.includes('Snapshot unchanged.'));
            expect(reads).toEqual([0, 1, 1]);
            expect(storeStatus(directory)).toMatchObject({ vaults: 2, revisions: 2 });
            expect(server.logs.some(line => items.some(item => line.includes(item.id)))).toBe(false);
        } finally {
            await server.stop();
            store.close();
        }
        expect(await server.result).toBeUndefined();
    } finally { rmSync(root, { recursive: true }); }
});

test('an invalidated pairing prevents another discovery attempt', async () => {
    let valid = true;
    const server = await fixture({ current() { if (!valid) throw Error('pairing removed'); } });
    try {
        const disconnect = await server.connect([], async () => { throw Error('unexpected read'); });
        valid = false;
        disconnect();
        expect(await server.result).toMatchObject({ message: 'pairing removed' });
        expect(server.retries).toHaveLength(0);
    } finally { await server.stop(); }
});

test('stopping during discovery backoff cancels the retry and releases the server', async () => {
    const controller = new AbortController();
    const [local, browser] = await Promise.all([me(), me()]);
    const waiting = Promise.withResolvers<void>();
    let attempts = 0;
    const result = servePeer({
        local, peer: { key: browser.publicKey, secret: nonce() }, signal: controller.signal,
        transport: { open() { attempts++; throw Error('offline'); } },
        current() {}, log() {}
    }, (ms, signal) => {
        expect(ms).toBeGreaterThan(0);
        waiting.resolve();
        return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Error('stopped')), { once: true });
        });
    });
    await Promise.race([waiting.promise, result]);
    controller.abort();
    await result;
    expect(attempts).toBe(1);
});

test('a failed local write stops delivery before requesting the next copy', async () => {
    const store = {
        async list() { return []; },
        async putIfAbsent() { throw new StorageError('storage-full'); },
        async read() { throw Error('unexpected read'); },
        close() {}
    };
    const server = await fixture({ store });
    let reads = 0;
    try {
        const bytes = await kdbx.save('Example');
        await server.connect([offer(), offer()], async () => { reads++; return bytes; });
        await server.pump(() => reads > 0);
        expect(await server.result).toMatchObject({ code: 'storage-full' });
        expect(server.retries).toHaveLength(0);
        expect(server.logs).not.toContain('Snapshot saved.');
        expect(reads).toBe(1);
    } finally { await server.stop(); }
});

test('disconnecting during a write invalidates the commit guard before a retry', async () => {
    const resume = Promise.withResolvers<void>();
    let writing = false;
    let committed = false;
    const server = await fixture({ store: {
        async list() { return []; },
        async putIfAbsent(_, guard) {
            writing = true;
            await resume.promise;
            guard();
            committed = true;
        },
        async read() { throw Error('unexpected read'); },
        close() {}
    } });
    try {
        const bytes = await kdbx.save('Example');
        const disconnect = await server.connect([offer()], async () => bytes);
        await server.pump(() => writing);
        disconnect();
        resume.resolve();
        await server.connect([], async () => { throw Error('stale offer'); });
        expect(committed).toBe(false);
        expect(server.logs).not.toContain('Snapshot saved.');
    } finally {
        resume.resolve();
        await server.stop();
    }
    expect(await server.result).toBeUndefined();
});
