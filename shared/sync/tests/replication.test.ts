import { expect, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import type { ChannelEvents, PairTransport } from '@keewebx/p2p/transport';
import { replicate, retryDelay, type SyncProgress } from '../src/replication';

test('retries back off, add jitter, then wait for a user or network event', () => {
    const delays = Array.from({ length: 7 }, (_, i) => retryDelay(i + 1, () => 0));
    expect(delays).toEqual([3000, 6000, 12000, 24000, 48000, 60000, undefined]);
    expect(retryDelay(1, () => 0.5)).toBe(4000);
    expect(retryDelay(0)).toBeUndefined();
});

async function peers(autoConnect = true) {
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
    const lost = [0, 0];
    const confirmations = [0, 0];
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const head = await hash(bytes);
    const links = keys.map((device, i) => replicate({
        identity: device, peer: keys[1 - i].publicKey, vault: 'vault', route, transport,
        guard() { if (!allowed[i]) throw Error('revoked'); },
        progress(state) { progress[i].push(state); },
        disconnected() { lost[i]++; },
        host: () => ({
            async read() { return { bytes, head, base: head }; },
            async confirm() { confirmations[i]++; },
            async install() { throw Error('unexpected install'); },
            async reconcile() { throw Error('unexpected merge'); },
            async stage() { throw Error('unexpected conflict'); },
            onVaultSaved(callback) {
                watches[i].add(callback);
                return () => { watches[i].delete(callback); };
            }
        })
    }));
    async function drain() {
        let count = 0;
        while (queue.length) {
            if (++count > 32) throw Error('message loop');
            await queue.shift()!();
        }
    }
    async function connect() {
        await Promise.all(wire.map((events, i) => events.connected(bindings[i], bindings[1 - i])));
        await drain();
    }
    if (autoConnect) await connect();
    return { links, wire, next, drain, queue, watches, allowed, progress, confirmations, lost, closes, connect };
}

test('only a failed peer attempt releases the waiting session for bounded retry', async () => {
    const { links, wire, lost, closes, confirmations } = await peers(false);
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
    const { links, wire, lost, closes, confirmations, connect } = await peers(false);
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
    const { links, wire, lost, closes } = await peers(false);
    wire[1].unreachable?.('peer');
    await Promise.all(links.map(link => link.close()));
    expect(lost).toEqual([0, 0]);
    expect(closes).toEqual([1, 1]);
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
