import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import {
    exchangeCatalog, openNetwork, proveNetworkMember, type NetworkStore, type PrivateNetwork
} from '../src';
import { publishShare } from '../src/network-catalog';
import { catalogDigest, compareCatalogs, maxShares, type CatalogIndex } from '../src/network-catalog-index';
import { allow, memory, signer } from './network-fixture';

async function members(store = memory()) {
    const [a, b] = await Promise.all([signer(), signer()]);
    const pin = { networkId: nonce(), adminKey: a.publicKey };
    const source = await openNetwork(pin, a, memory(), allow, 'create');
    const roster = await source.changeMembers([...source.roster.list.members, await proveNetworkMember(pin, b, 2)]);
    const target = await openNetwork(pin, b, store, allow, { roster: roster.list, digest: roster.digest });
    const resume = () => openNetwork(pin, b, store, allow);
    return { source, target, store, resume, digest: roster.digest, owner: a };
}

type Frame = [fields: string[], bytes?: ArrayBuffer];
function channel(local: PrivateNetwork, remote: PrivateNetwork, followUp?: Parameters<typeof exchangeCatalog>[3]) {
    const queue: Frame[] = [];
    let done = false;
    const handler = exchangeCatalog({
        check: allow,
        async send(fields, bytes) { queue.push([fields, bytes]); },
        async end() { queue.push([['end']]); done = true; },
        finish() { done = true; }
    }, local, remote.deviceId, followUp);
    function take() {
        const frame = queue.shift();
        if (!frame) throw Error('missing frame');
        return frame;
    }
    return { handler, queue, take, get done() { return done; } };
}

async function connect(a: PrivateNetwork, b: PrivateNetwork) {
    const left = channel(a, b), right = channel(b, a);
    await Promise.all([left.handler.ready(), right.handler.ready()]);
    async function step() {
        const fromLeft = left.take(), fromRight = right.take();
        await Promise.all([left.handler.message(...fromRight), right.handler.message(...fromLeft)]);
    }
    return { left, right, step };
}

function pack(value: unknown) {
    return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

test('a signed stop takes precedence over a stale publication without disclosing local removals', async () => {
    const { source, target, digest, resume } = await members();
    const first = await source.publish(nonce(), nonce());
    const second = await source.publish(nonce(), nonce());
    await target.receive(source.deviceId, digest, first);
    await target.receive(source.deviceId, digest, second);
    const lease = target.transfer(first);
    await target.setRemoved(second, true);
    const stop = await source.stop(first);
    const local = await target.publish(nonce(), nonce());
    const { left, right, step } = await connect(source, target);
    await step(); // roster
    await step(); // head
    await step(); // index
    const delta = (frame: Frame) => JSON.parse(new TextDecoder().decode(frame[1]));
    expect(delta(left.queue[0])).toEqual([stop]);
    expect(delta(right.queue[0])).toEqual([local]);
    await step();
    expect(lease.signal.aborted).toBe(true);
    await step();
    const [closing, waiting] = left.done ? [left, right] : [right, left];
    await waiting.handler.message(...closing.take());
    expect(left.done && right.done).toBe(true);
    const reopened = await resume();
    expect(reopened.shares).toEqual([local]);
    expect(source.shares).toHaveLength(2);
    expect(await reopened.catalogFor(source.deviceId, digest)).toEqual(await source.catalogFor(target.deviceId, digest));
    await expect(waiting.handler.message(['end'])).rejects.toThrow('phase');
});

test('an invalid final signature, wrong order or incomplete response cannot install a valid prefix', async () => {
    const { source, target, resume } = await members();
    await source.publish(nonce(), nonce());
    await source.publish(nonce(), nonce());
    const [a, b] = source.shares;
    for (const values of [[a], [a, a], [b, a], [a, { ...b, signature: nonce() + nonce() }]]) {
        const { right, step } = await connect(source, target);
        await step();
        await step();
        await step();
        await expect(right.handler.message(['events'], pack(values))).rejects.toThrow();
        expect(right.queue.map(([fields]) => fields[0])).toEqual(['events']);
        expect(target.generation).toBe(1);
        expect((await resume()).shares).toEqual([]);
    }
});

test('a valid publication cannot substitute for a stop promised by the index', async () => {
    const { source, target } = await members();
    const share = await source.publish(nonce(), nonce());
    await source.stop(share);
    const { right, step } = await connect(source, target);
    await step();
    await step();
    await step();
    await expect(right.handler.message(['events'], pack([share]))).rejects.toThrow('catalog mismatch');
    expect(target.generation).toBe(1);
});

test('a new local version or lost membership interrupts the exchange before a stale delta can commit', async () => {
    const { source, target, digest } = await members();
    const share = await source.publish(nonce(), nonce());
    const { right, step } = await connect(source, target);
    await step();
    await step();
    await step();
    const local = await target.publish(nonce(), nonce());
    await expect(right.handler.message(['events'], pack([share]))).rejects.toThrow('network changed');
    expect(target.shares).toEqual([local]);
    await source.changeMembers(source.roster.list.members.filter(m => m.deviceId !== target.deviceId));
    await expect(channel(source, target).handler.ready()).rejects.toThrow('peer');
    await expect(source.receiveCatalog(target.deviceId, digest, [], nonce(), allow)).rejects.toThrow('peer');
});

test('a missing or forged roster agreement never gets a catalog head', async () => {
    const { source, target } = await members();
    const { right } = await connect(source, target);
    right.take();
    await expect(right.handler.message(['head', nonce()])).rejects.toThrow('phase');
    await expect(right.handler.message(['roster', nonce()])).rejects.toThrow('roster mismatch');
    await expect(right.handler.message(['roster', target.roster.digest], pack([]))).rejects.toThrow('frame');
    expect(right.queue).toHaveLength(0);
});

test('only an exact matching receipt can finish an unchanged exchange', async () => {
    const { source, target } = await members();
    const { right, step } = await connect(source, target);
    await step();
    await step();
    expect(right.take()[0][0]).toBe('confirmed');
    await expect(right.handler.message(['confirmed', nonce()])).rejects.toThrow('receipt');
    expect(right.done).toBe(false);
    expect(target.generation).toBe(1);
});

test('an optional next exchange requires both catalog receipts and stops on a local change', async () => {
    const { source, target } = await members();
    const calls: string[] = [];
    const left = channel(source, target);
    const right = channel(target, source, {
        async ready() { calls.push('ready'); },
        async message(fields) { calls.push(...fields); }
    });
    await Promise.all([left.handler.ready(), right.handler.ready()]);
    await right.handler.message(...left.take());
    await left.handler.message(...right.take());
    await right.handler.message(...left.take());
    await left.handler.message(...right.take());
    await expect(right.handler.message(['inventory'])).rejects.toThrow('phase');
    await expect(right.handler.message(['confirmed', nonce()])).rejects.toThrow('receipt');
    expect(calls).toEqual([]);
    await right.handler.message(...left.take());
    await right.handler.message(['inventory']);
    await target.publish(nonce(), nonce());
    await expect(right.handler.message(['late'])).rejects.toThrow('network changed');
    expect(calls).toEqual(['ready', 'inventory']);
});

test('corrupt readback closes the registry before any receipt or new access', async () => {
    let corrupt = false;
    const db = memory();
    const store: NetworkStore = {
        ...db,
        async read() {
            const saved = await db.read();
            if (!corrupt || !saved?.state.shares.length) return saved;
            return { ...saved, state: { ...saved.state, shares: [] } };
        }
    };
    const { source, target } = await members(store);
    const share = await source.publish(nonce(), nonce());
    const { right, step } = await connect(source, target);
    await step();
    await step();
    await step();
    corrupt = true;
    await expect(right.handler.message(['events'], pack([share]))).rejects.toThrow('catalog readback');
    expect(() => target.shares).toThrow('network closed');
    expect(right.queue.map(([fields]) => fields[0])).not.toContain('confirmed');
});

test('indexes reject forks, duplicates, disorder, excess entries and a dishonest digest', async () => {
    const { source, target, digest } = await members();
    await source.publish(nonce(), nonce());
    const { index } = await source.catalogFor(target.deviceId, digest);
    const [[id, version]] = index;
    const compare = async (rows: CatalogIndex) => compareCatalogs(digest, index, await catalogDigest(digest, rows), rows);
    await expect(compare([[id, nonce()]])).rejects.toThrow('fork');
    await expect(compare([[id, version], [id, null]])).rejects.toThrow('index');
    await expect(compare([[id, '']])).rejects.toThrow('index');
    await expect(compare([['bad key', version]])).rejects.toThrow('index');
    const keys = [id, target.deviceId + '/' + nonce()].sort().reverse();
    await expect(compare(keys.map(key => [key, null]))).rejects.toThrow('index');
    await expect(compare(Array(maxShares + 1).fill(index[0]))).rejects.toThrow('size');
    await expect(compareCatalogs(digest, index, nonce(), [])).rejects.toThrow('digest');
});

test('malformed, oversized and non-UTF8 frames are rejected before a local write', async () => {
    const { source, target } = await members();
    await source.publish(nonce(), nonce());
    const { right, step } = await connect(source, target);
    await step();
    await step();
    for (const data of [undefined, new ArrayBuffer(0), new ArrayBuffer(300_000), pack({}),
        Uint8Array.of(255).buffer, pack([])]) {
        await expect(right.handler.message(['index'], data)).rejects.toThrow();
    }
    expect(target.generation).toBe(1);
});

test('a full catalog fits one exchange, refuses overflow and still permits a signed stop', async () => {
    const { source, target, owner, digest, store, resume } = await members();
    const events = await Promise.all(Array.from({ length: maxShares }, () =>
        publishShare(source.roster, owner, nonce(), nonce())));
    const seed = (await store.read())!;
    await store.save(seed.generation, { ...seed.state, shares: events }, allow);
    target.close();
    const remote = await resume();
    const before = source.generation;
    const { step } = await connect(remote, source);
    for (let i = 0; i < 5; i++) await step();
    expect(source.shares).toHaveLength(maxShares);
    expect(source.generation).toBe(before + 1);
    const extra = await publishShare(source.roster, owner, nonce(), nonce());
    await expect(remote.receive(source.deviceId, digest, extra)).rejects.toThrow('full');
    const stop = await source.stop(events[0]);
    await remote.receive(source.deviceId, digest, stop);
    const restored = await resume();
    expect(restored.shares).toHaveLength(maxShares - 1);
    await expect(restored.receive(source.deviceId, digest, extra)).rejects.toThrow('full');
    await restored.receive(source.deviceId, digest, events[0]);
    expect(() => restored.transfer(events[0])).toThrow('inactive');
}, 20_000);
