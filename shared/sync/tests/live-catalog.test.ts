import { afterEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { hash, nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { connect } from '@keewebx/p2p/session';
import type { PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../p2p/tests/link';
import { catalog, type CatalogState, type Offer } from '../src/catalog';
import { heartbeat, type HeartbeatEvent } from '../src/heartbeat';

afterEach(() => { jest.useRealTimers(); setSystemTime(); });

function snapshot(version: number) {
    return new Uint8Array([3, 0xd9, 0xa2, 0x9a, 0x67, 0xfb, 0x4b, 0xb5, 0, 0, 4, 0, version]).buffer;
}

// Exercise the real catalog and session on both ends. Only the channel's
// capability advertisement and optional transport ping are synthetic.
async function owner(live = true, ping?: () => Promise<number>) {
    const wire = link(), secret = nonce();
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return live ? { ...channel, liveCatalog: true, ping } : channel;
        }
    };
    const [browser, node] = await Promise.all([me(), me()]);
    const offer = { id: nonce(), name: 'Work' };
    let bytes = snapshot(1);
    const read = mock(async () => bytes);
    const stored = mock((_offer: Offer, _head: string) => {});
    const closed = mock(() => {});
    const sender = await catalog(transport, browser, network, { key: node.publicKey, secret }, {
        current: () => true, async list() { return [offer]; }, read,
        stored, closed, changed() {}, received() { throw Error('unexpected copy'); }
    });
    function save(version: number) {
        bytes = snapshot(version);
        return sender.refresh(offer.id);
    }
    return { transport, browser, node, secret, wire, sender, offer, stored, read, save, closed };
}

async function pair(live = true, ping?: () => Promise<number>) {
    const source = await owner(live, ping);
    const { browser, node, secret, transport, wire, sender } = source;
    const updates: Offer[] = [], copies: ArrayBuffer[] = [];
    let state: CatalogState = { ready: false, available: [] };
    const receiver = await catalog(transport, node, network, { key: browser.publicKey, secret }, {
        current: () => true, async list() { return []; }, async read() { throw Error('unexpected read'); },
        changed(value) { state = value; }, closed() {},
        offered(offer) { updates.push(offer); },
        received(_offer, bytes) { copies.push(bytes); }
    });
    await wire.handshake();
    expect(state.ready).toBe(true);
    return {
        ...source, receiver, updates, copies, initial: state.available[0],
        [Symbol.dispose]() { sender.stop(); receiver.stop(); }
    };
}

test('one connection serves repeated saves and waits for an exact storage receipt each time', async () => {
    jest.useFakeTimers();
    using peers = await pair();
    const { wire, sender, receiver, save, initial, stored, offer, updates, copies } = peers;
    expect(sender.streaming && receiver.streaming).toBe(true);
    for (const version of [1, 2, 3]) {
        if (version > 1) { await save(version); await wire.drain(); }
        const item = version === 1 ? initial : updates[version - 2];
        await receiver.request(item);
        await wire.drain();
        expect(stored).toHaveBeenCalledTimes(version - 1);
        const bytes = copies[version - 1];
        expect(bytes).toEqual(snapshot(version));
        await expect(receiver.confirm({ ...item }, bytes)).rejects.toThrow('unexpected copy');
        await receiver.confirm(item, bytes);
        expect(stored).toHaveBeenCalledTimes(version - 1);
        await wire.drain();
        expect(stored.mock.calls[version - 1]).toEqual([offer, await hash(bytes)]);
        expect(jest.getTimerCount()).toBe(0);
        await expect(receiver.confirm(item, bytes)).rejects.toThrow('unexpected copy');
    }
    expect(wire.endpoints).toHaveLength(2);
    expect(wire.endpoints.every(endpoint => !endpoint.closed)).toBe(true);
});

test('saves during transfer coalesce after the pending receipt and the new offer reads the latest save', async () => {
    using peers = await pair();
    const { wire, receiver, initial, save, updates, copies } = peers;
    await receiver.request(initial);
    await wire.step(); // First copy in flight.
    await Promise.all([save(2), save(3)]);
    await wire.drain();
    await save(4);
    expect(updates).toEqual([]);
    expect(copies).toEqual([snapshot(1)]);
    await receiver.confirm(initial, copies[0]);
    await wire.drain();
    expect(updates).toEqual([initial]);
    await expect(receiver.request(initial)).rejects.toThrow('stale offer');
    await save(5);
    await receiver.request(updates[0]);
    await wire.drain();
    expect(updates).toHaveLength(1);
    expect(copies).toEqual([snapshot(1), snapshot(5)]);
});

test('a receipt must correspond to outstanding bytes and can only be consumed once', async () => {
    const { wire, transport, sender, browser, node, secret, offer, stored } = await owner();
    const peer = connect(transport, await route(secret, network, 'catalog'), node, 'catalog-v1', browser.publicKey, {
        liveCatalog: true, check() {}, async ready() {}, async message() {}, closed() {}
    });
    async function send(...fields: string[]) {
        await peer.send(fields);
        await wire.drain();
    }
    try {
        await wire.handshake();
        await send('listed');
        const head = await hash(snapshot(1));
        await expect(send('stored', offer.id, head)).rejects.toThrow('unexpected receipt');
        await send('request', offer.id);
        await expect(send('stored', nonce(), head)).rejects.toThrow('unexpected receipt');
        await expect(send('stored', offer.id, await hash(snapshot(2)))).rejects.toThrow('unexpected receipt');
        expect(stored).not.toHaveBeenCalled();
        await send('stored', offer.id, head);
        await expect(send('stored', offer.id, head)).rejects.toThrow('unexpected receipt');
        expect(stored).toHaveBeenCalledTimes(1);
    } finally { sender.stop(); await peer.close(); }
});

test('closing a catalog discards an in-flight receipt and prevents further refreshes', async () => {
    jest.useFakeTimers();
    using peers = await pair();
    const { wire, sender, receiver, initial, copies, stored, save } = peers;
    await receiver.request(initial);
    await wire.drain();
    await receiver.confirm(initial, copies[0]);
    sender.stop();
    expect(jest.getTimerCount()).toBe(0);
    await expect(wire.drain()).rejects.toThrow('closed');
    await expect(save(2)).rejects.toThrow('inactive');
    expect(stored).not.toHaveBeenCalled();
    expect(sender.streaming).toBe(false);
});

test('legacy transport retains single-use copies without sending new frame types', async () => {
    jest.useFakeTimers();
    using peers = await pair(false);
    const { wire, sender, receiver, initial, copies, stored, save } = peers;
    expect(sender.streaming || receiver.streaming).toBe(false);
    await receiver.request(initial);
    await wire.drain();
    expect(copies).toEqual([snapshot(1)]);
    await expect(receiver.confirm(initial, copies[0])).rejects.toThrow('unexpected copy');
    await expect(save(2)).rejects.toThrow('live catalog unavailable');
    expect(stored).not.toHaveBeenCalled();
    expect(wire.queue).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
});

test('successful pings and more saves cannot extend the 90-second storage receipt deadline', async () => {
    jest.useFakeTimers();
    const ping = mock(async () => 1);
    using peers = await pair(true, ping);
    const { wire, sender, receiver, initial, copies, save, closed, stored, updates } = peers;
    await receiver.request(initial);
    await wire.drain();
    for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(15_000);
        await new Promise<void>(resolve => setImmediate(resolve));
        await save(i + 2);
    }
    expect(ping).toHaveBeenCalledTimes(10);
    jest.advanceTimersByTime(14_999);
    expect(closed).not.toHaveBeenCalled();
    // Queue a valid receipt but delay its delivery until after the deadline.
    await receiver.confirm(initial, copies[0]);
    jest.advanceTimersByTime(1);
    expect(sender.streaming).toBe(false);
    await expect(wire.drain()).rejects.toThrow('closed');
    expect(stored).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    sender.stop();
    receiver.stop();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('a delayed read cannot publish bytes after the storage deadline', async () => {
    jest.useFakeTimers();
    using peers = await pair();
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<ArrayBuffer>();
    peers.read.mockImplementationOnce(() => { started.resolve(); return resume.promise; });
    await peers.receiver.request(peers.initial);
    const transfer = peers.wire.step();
    await started.promise;
    jest.advanceTimersByTime(90_000);
    expect(peers.closed).toHaveBeenCalledTimes(1);
    resume.resolve(snapshot(1));
    await expect(transfer).rejects.toThrow('inactive');
    expect(peers.wire.queue).toEqual([]);
    expect(peers.stored).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test('resuming before the timer callback cannot accept a late storage receipt', async () => {
    jest.useFakeTimers();
    using peers = await pair();
    await peers.receiver.request(peers.initial);
    await peers.wire.drain();
    await peers.receiver.confirm(peers.initial, peers.copies[0]);
    setSystemTime(Date.now() + 90_000);
    await peers.wire.drain();
    expect(peers.closed).toHaveBeenCalledTimes(1);
    expect(peers.stored).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test('a stalled ping closes its catalog once without confirming a copy', async () => {
    jest.useFakeTimers();
    const ping = mock(() => new Promise<number>(() => {}));
    using peers = await pair(true, ping);
    await peers.receiver.request(peers.initial);
    await peers.wire.drain();
    expect(peers.copies).toHaveLength(1);
    peers.sender.probe();
    peers.sender.probe();
    await Promise.resolve();
    expect(ping).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(11_999);
    expect(peers.closed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(peers.closed).toHaveBeenCalledTimes(1);
    expect(peers.sender.streaming).toBe(false);
    expect(peers.stored).not.toHaveBeenCalled();
    peers.receiver.stop();
    expect(jest.getTimerCount()).toBe(0);
});

test('a rejected ping immediately ends monitoring and reports one failure', async () => {
    jest.useFakeTimers();
    const lost = Promise.withResolvers<void>();
    const events: HeartbeatEvent[] = [];
    const monitor = heartbeat(async () => { throw Error('offline'); }, lost.resolve, event => events.push(event));
    monitor.probe();
    await lost.promise;
    monitor.probe();
    expect(events).toEqual(['sent', 'failed']);
    expect(jest.getTimerCount()).toBe(0);
});

test('heartbeat reports round-trip time and stops all future probes on cleanup', async () => {
    jest.useFakeTimers();
    const ack = Promise.withResolvers<number | undefined>();
    const ping = mock(async () => 37);
    const monitor = heartbeat(ping, () => { throw Error('unexpected timeout'); }, (event, latency) => {
        if (event === 'ack') ack.resolve(latency);
    });
    jest.advanceTimersByTime(14_999);
    expect(ping).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(await ack.promise).toBe(37);
    monitor.stop();
    monitor.probe();
    jest.advanceTimersByTime(60_000);
    expect(ping).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

test('waking after sleep replaces the stale probe and ignores its late failure', async () => {
    jest.useFakeTimers();
    const stale = Promise.withResolvers<number>(), ack = Promise.withResolvers<void>();
    const events: HeartbeatEvent[] = [];
    const lost = mock(() => {});
    const ping = mock(async () => 5).mockImplementationOnce(() => stale.promise);
    const monitor = heartbeat(ping, lost, event => {
        events.push(event);
        if (event === 'ack') ack.resolve();
    });
    monitor.probe();
    await Promise.resolve();
    setSystemTime(Date.now() + 60_000);
    monitor.probe();
    stale.reject(Error('stale'));
    await ack.promise;
    expect(events).toEqual(['sent', 'sleep_gap', 'sent', 'ack']);
    expect(lost).not.toHaveBeenCalled();
    monitor.stop();
    expect(jest.getTimerCount()).toBe(0);
});
