import { expect, test } from 'bun:test';
import { check, nonce } from '@keewebx/crypto';
import { runExchange, type PairTransport } from '../src';
import { me, network } from './link';

for (const point of ['discovery', 'connection', 'hello', 'sign', 'proof']) {
    test('revocation before ' + point + ' prevents further handshake traffic', async () => {
        const [local, remote] = await Promise.all([me(), me()]);
        const frames: string[] = [];
        let opened = false;
        let revoked = point === 'discovery';
        const transport: PairTransport = {
            open(_route, events) {
                opened = true;
                queueMicrotask(async () => {
                    try {
                        revoked = point === 'connection';
                        await events.connected(nonce(), nonce());
                        await events.message(['hello', remote.publicKey, nonce()]);
                        events.closed(Error('handshake escaped'));
                    } catch (error) {
                        events.closed(error);
                    }
                });
                return {
                    async close() {},
                    async send([kind], _bytes, authorize) {
                        // The transport has finished its asynchronous route check.
                        if (point === kind) revoked = true;
                        await authorize?.();
                        frames.push(kind);
                    }
                };
            }
        };
        const operation = runExchange({
            name: 'presence', room: { ...network, room: nonce(), secret: nonce() },
            signal: new AbortController().signal, peer: remote.publicKey, scope: nonce(), transport,
            identity: {
                publicKey: local.publicKey,
                async sign(data) {
                    const result = await local.sign(data);
                    if (point === 'sign') revoked = true;
                    return result;
                }
            },
            check() {},
            async beforeDispatch() { check(!revoked, 'revoked'); }
        }, () => ({ async message() { throw Error('unexpected data'); } }));
        await expect(operation).rejects.toThrow('revoked');
        expect(opened).toBe(point !== 'discovery');
        expect(frames).toEqual(['sign', 'proof'].includes(point) ? ['hello'] : []);
    });
}

test('an opted-in catalog retries a failed connection once after releasing the first room', async () => {
    const [identity, remote] = await Promise.all([me(), me()]);
    const order: string[] = [];
    const transport: PairTransport = {
        open(_room, events, mode) {
            order.push(mode ?? 'initial');
            queueMicrotask(() => {
                events.unreachable?.('peer');
                events.closed(Error('unhandled failure'));
            });
            return {
                async send() { throw Error('unexpected data'); },
                async close() { await Promise.resolve(); order.push('closed'); }
            };
        }
    };
    const result = runExchange({
        name: 'catalog', identity, transport, room: { ...network, room: nonce(), secret: nonce() },
        signal: new AbortController().signal, peer: remote.publicKey, scope: nonce(), peerFailure: 'retry-once',
        check() {}
    }, () => ({ async message() { throw Error('unexpected data'); } }));
    await expect(result).rejects.toThrow('catalog peer unreachable');
    expect(order).toEqual(['initial', 'closed', 'bundled', 'closed']);
});
