import { expect, jest, test } from 'bun:test';
import type { Snapshot } from '../src/exchange';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import type { ChannelEvents, PairTransport } from '@keewebx/p2p/transport';
import { replicate, retryDelay, type SyncProgress } from '../src/replication';

test('retries back off, add jitter, then wait for a user or network event', () => {
    const delays = Array.from({ length: 7 }, (_, i) => retryDelay(i + 1, () => 0));
    expect(delays).toEqual([3000, 6000, 12000, 24000, 48000, 60000, undefined]);
    expect(retryDelay(1, () => 0.5)).toBe(4000);
    expect(retryDelay(0)).toBeUndefined();
});

async function peers({ autoConnect = true, conflict = false, shareNames = false } = {}) {
    const keys = await Promise.all([generateIdentity().then(identity), generateIdentity().then(identity)]);
    keys.sort((a, b) => a.publicKey < b.publicKey ? -1 : 1);
    const wire: ChannelEvents[] = [];
    const closes = [0, 0];
    const queue: (() => Promise<void>)[] = [];
    let notify: (() => void) | undefined;
    const next = () => new Promise<void>(resolve => { notify = resolve; });
    const transport: PairTransport = {
        open(_route, events) {
            const i = wire.push(events) - 1;
            return {
                deviceNames: shareNames && events.deviceNames,
                async send(frame, bytes) {
                    queue.push(() => wire[1 - i].message(frame, bytes));
                    notify?.();
                    notify = undefined;
                },
                async close() { closes[i]++; events.closed(); }
            };
        }
    };
    const route = { secret: nonce(), room: nonce(), relays: [], stun: [] };
    const bindings = [nonce(), nonce()];
    const watches = [new Set<() => void>(), new Set<() => void>()];
    const allowed = [true, true];
    const progress: SyncProgress[][] = [[], []];
    const names: string[][] = [[], []];
    const lost = [0, 0];
    const confirmations = [0, 0];
    const base = nonce();
    async function snapshot(value: number): Promise<Snapshot> {
        const bytes = new Uint8Array([value]).buffer;
        return { bytes, head: await hash(bytes), base };
    }
    const copies = await Promise.all([snapshot(1), snapshot(conflict ? 2 : 1)]);
    async function resolve(side: number) {
        copies[side] = { ...await snapshot(3), replaces: copies[1 - side].head };
        links[side].resolved();
    }
    const links = keys.map((device, i) => replicate({
        identity: device, peer: keys[1 - i].publicKey, vault: 'vault', route, transport,
        deviceName: shareNames ? ['Desktop', 'Laptop'][i] : undefined,
        named: shareNames ? name => { names[i].push(name); } : undefined,
        guard() { if (!allowed[i]) throw Error('revoked'); },
        progress(state) { progress[i].push(state); },
        disconnected() { lost[i]++; },
        host: () => ({
            async read() { return { ...copies[i] }; },
            async confirm() { confirmations[i]++; },
            async install(local, bytes) {
                if (!conflict || !local.pending) throw Error('unexpected install');
                return copies[i] = { bytes, head: await hash(bytes), base };
            },
            async reconcile(_local, bytes) {
                if (!conflict) throw Error('unexpected merge');
                copies[i].pending = await hash(bytes);
                return undefined;
            },
            async stage(_local, bytes) {
                if (!conflict) throw Error('unexpected conflict');
                copies[i].pending = await hash(bytes);
            },
            onVaultSaved(callback) {
                watches[i].add(callback);
                return () => { watches[i].delete(callback); };
            }
        })
    }));
    async function drain(until?: () => boolean) {
        let count = 0;
        while (queue.length && !until?.()) {
            if (++count > 32) throw Error('message loop');
            await queue.shift()!();
        }
    }
    async function connect() {
        await Promise.all(wire.map((events, i) => events.connected(bindings[i], bindings[1 - i])));
        await drain();
    }
    if (autoConnect) await connect();
    return { links, wire, next, drain, queue, watches, allowed, progress, confirmations, lost, closes, connect, resolve,
        copies, names };
}

test.each(['review', 'confirmed'])('live renames preserve the %s replication state', async state => {
    const conflict = state === 'review';
    const h = await peers({ shareNames: true, conflict });
    try {
        expect(h.names).toEqual([['Laptop'], ['Desktop']]);
        await h.links[0].rename!('Office');
        await h.drain();
        expect(h.names).toEqual([['Laptop'], ['Desktop', 'Office']]);
        for (const states of h.progress) expect(states).toEqual(['syncing', state]);
        expect(h.confirmations).toEqual(conflict ? [0, 0] : [1, 1]);
        expect(h.lost).toEqual([0, 0]);
        h.allowed[1] = false;
        await expect(h.links[1].rename!('After removal')).rejects.toThrow('revoked');
        expect(h.queue).toEqual([]);
    } finally { await Promise.all(h.links.map(link => link.close())); }
});

test('only a failed peer attempt releases the waiting session for bounded retry', async () => {
    const { links, wire, lost, closes, confirmations } = await peers({ autoConnect: false });
    wire[0].unreachable?.('relay');
    await Promise.resolve();
    expect(lost).toEqual([0, 0]);
    wire[0].unreachable?.('peer');
    wire[0].unreachable?.('peer');
    await Promise.resolve();
    expect(lost).toEqual([1, 0]);
    expect(closes).toEqual([1, 0]);
    expect(confirmations).toEqual([0, 0]);
    await Promise.all(links.map(link => link.close()));
    expect(closes).toEqual([1, 1]);
});

test('a connection winning the same turn supersedes a failed candidate', async () => {
    const { links, wire, lost, closes, confirmations, connect } = await peers({ autoConnect: false });
    wire[0].unreachable?.('peer');
    await connect();
    wire[1].unreachable?.('peer');
    await Promise.resolve();
    expect(lost).toEqual([0, 0]);
    expect(closes).toEqual([0, 0]);
    expect(confirmations).toEqual([1, 1]);
    await Promise.all(links.map(link => link.close()));
});

test('closing a waiting session cancels a queued failure without waking the runtime', async () => {
    const { links, wire, lost, closes } = await peers({ autoConnect: false });
    wire[1].unreachable?.('peer');
    await Promise.all(links.map(link => link.close()));
    expect(lost).toEqual([0, 0]);
    expect(closes).toEqual([1, 1]);
});

for (const side of [0, 1]) {
    test(`editor ${side} resumes the reviewed channel once and waits for both receipts`, async () => {
        const h = await peers({ conflict: true });
        try {
            expect(h.progress).toEqual([['syncing', 'review'], ['syncing', 'review']]);
            h.links[side].changed();
            expect(h.watches.map(w => w.size)).toEqual([0, 0]);
            expect(h.queue).toHaveLength(0);
            const sent = h.next();
            await h.resolve(side);
            h.links[side].resolved();
            await sent;
            expect(h.confirmations).toEqual([0, 0]);
            expect(h.queue).toHaveLength(1);
            // The receiver has saved the result, but its receipt is in flight.
            await h.drain(() => h.confirmations[1] === 1);
            expect(h.confirmations).toEqual([0, 1]);
            expect(h.progress[0].at(-1)).toBe('syncing');
            expect(h.queue).toHaveLength(1);
            await h.drain();
            expect(h.copies[0].head).toBe(h.copies[1].head);
            expect(new Uint8Array(h.copies[0].bytes)).toEqual(new Uint8Array([3]));
            expect(h.confirmations).toEqual([1, 1]);
            expect(h.watches.map(w => w.size)).toEqual([1, 1]);
            expect(h.closes).toEqual([0, 0]);
            expect(h.lost).toEqual([0, 0]);
        } finally { await Promise.all(h.links.map(link => link.close())); }
    });
}

test('simultaneous opposing decisions retain both versions for review without confirming either', async () => {
    const h = await peers({ conflict: true });
    try {
        const heads = h.copies.map(copy => copy.head);
        const sent = h.next();
        for (const [i, copy] of h.copies.entries()) {
            delete copy.pending;
            copy.replaces = heads[1 - i];
            h.links[i].resolved();
        }
        await sent;
        if (h.queue.length < 2) await h.next();
        await h.drain();
        expect(h.copies.map(copy => copy.head)).toEqual(heads);
        expect(h.copies.map(copy => copy.pending)).toEqual([heads[1], heads[0]]);
        expect(h.progress.map(states => states.at(-1))).toEqual(['review', 'review']);
        expect(h.confirmations).toEqual([0, 0]);
        expect(h.lost).toEqual([0, 0]);
    } finally { await Promise.all(h.links.map(link => link.close())); }
});

test('a legacy peer ignoring the resolution wake-up falls back to a fresh channel without confirmation', async () => {
    const h = await peers({ conflict: true });
    jest.useFakeTimers();
    try {
        const sent = h.next();
        await h.resolve(1);
        await sent;
        jest.advanceTimersByTime(5000);
        expect(h.confirmations).toEqual([0, 0]);
        expect(h.lost).toEqual([0, 1]);
        expect(h.closes).toEqual([0, 1]);
    } finally {
        jest.useRealTimers();
        await Promise.all(h.links.map(link => link.close()));
    }
});

test('either end can wake the authenticated session and concurrent notifications do not start duplicate rounds', async () => {
    const { links, next, drain, queue, watches, progress, confirmations } = await peers();
    expect(confirmations).toEqual([1, 1]);
    for (const side of [0, 1]) {
        const [saved] = watches[side];
        const queued = next();
        saved();
        saved();
        await queued;
        expect(queue).toHaveLength(1);
        await drain();
        expect(watches.map(s => s.size)).toEqual([1, 1]);
    }
    expect(confirmations).toEqual([3, 3]);
    for (const states of progress) expect(states).toEqual(Array(3).fill(['syncing', 'confirmed']).flat());
    await Promise.all(links.map(link => link.close()));
    expect(watches.map(s => s.size)).toEqual([0, 0]);
});

test('revocation and repeated transport loss drop subscriptions and suppress late saves', async () => {
    const { links, wire, watches, allowed, queue, lost } = await peers();
    const [stale] = watches[0];
    wire[0].closed();
    wire[0].closed();
    stale();
    allowed[1] = false;
    links[1].changed();
    await Bun.sleep(0);
    expect(queue).toHaveLength(0);
    expect(watches.map(s => s.size)).toEqual([0, 0]);
    expect(lost).toEqual([1, 1]);
});
