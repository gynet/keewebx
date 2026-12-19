import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { route } from '../src/pairing';
import { connect, normalizeDeviceName } from '../src/session';
import type { PairTransport } from '../src/transport';
import { link, me, network } from './link';

test('device names trim spaces and reject controls, bidi overrides and malformed strings', () => {
    expect(normalizeDeviceName('  书房 Mini  ')).toBe('书房 Mini');
    expect(normalizeDeviceName('a'.repeat(50))).toHaveLength(50);
    for (const value of ['', '    ', 'a'.repeat(51), '\tNode', 'Node\n', 'x\0y', 'x\u0085y', 'x\u2028y',
        '\u202eNode', '\u2068Node\u2069', '\u200fNode', '\u061cNode', '\ud800']) {
        expect(() => normalizeDeviceName(value)).toThrow('invalid device name');
    }
});

async function peers(support = true) {
    const wire = link();
    const address = await route(nonce(), network, 'catalog');
    const transport: PairTransport = {
        open(address, events) {
            return { ...wire.transport.open(address, events), deviceNames: support && events.deviceNames };
        }
    };
    const keys = await Promise.all([me(), me()]);
    const names: string[][] = [[], []], messages: string[][] = [];
    const sessions = keys.map((key, i) => connect(transport, address, key, 'catalog', keys[1 - i].publicKey, {
        deviceName: i ? 'Node' : 'Browser', named(name) { names[i].push(name); },
        check() {}, async ready() {}, async message(fields) { messages.push(fields); }, closed() {}
    }));
    return {
        wire, names, messages, sessions,
        async [Symbol.asyncDispose]() { await Promise.all(sessions.map(session => session.close())); }
    };
}

test('only a proven peer receives the latest pending name and subsequent signed renames', async () => {
    await using pair = await peers();
    const { wire, names, messages, sessions: [browser] } = pair;
    await browser.rename!('  Laptop  ');
    expect(wire.queue).toHaveLength(0);
    expect(browser.deviceNames).toBe(false);
    await wire.handshake();
    expect(names).toEqual([['Node'], ['Laptop']]);
    expect(browser.deviceNames).toBe(true);
    await browser.send(['listed']);
    await browser.rename!('Studio');
    await browser.send(['list-end']);
    await wire.drain();
    expect(messages).toEqual([['listed'], ['list-end']]);
    expect(names[1]).toEqual(['Laptop', 'Studio']);
    await expect(browser.rename!('x\u202ey')).rejects.toThrow('invalid device name');
    expect(wire.queue).toHaveLength(0);
});

test('a legacy peer sees neither a name nor any extra sequence numbers', async () => {
    await using pair = await peers(false);
    await pair.wire.handshake();
    const [browser] = pair.sessions;
    await browser.rename!('Laptop');
    await browser.send(['listed']);
    expect(pair.wire.queue).toHaveLength(1);
    expect(pair.wire.queue[0].frame[1]).toBe('1');
    await pair.wire.drain();
    expect(pair.names).toEqual([[], []]);
    expect(pair.messages).toEqual([['listed']]);
});

test('neither a modified frame nor a signed invalid name can update the receiving end', async () => {
    for (const modified of [true, false]) {
        await using pair = await peers();
        await pair.wire.handshake();
        await pair.sessions[0].send(['device-name', modified ? 'Laptop' : 'x\ny']);
        if (modified) pair.wire.queue[0].frame[4] = 'Other';
        await expect(pair.wire.drain()).rejects.toThrow();
        expect(pair.names[1]).toEqual(['Browser']);
        expect(pair.messages).toHaveLength(0);
    }
});
