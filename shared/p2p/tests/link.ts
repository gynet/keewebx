import { expect } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import type { PairTransport, ChannelEvents, DiscoveryMode, Route } from '../src/transport';

export const network = { relays: ['wss://example.org'], stun: [] };
export const me = () => generateIdentity().then(identity);

export function link() {
    const endpoints: { events: ChannelEvents; address: Route; mode?: DiscoveryMode; leaving?: Promise<void>; closed: boolean }[] = [];
    const queue: { receiver: ChannelEvents; frame: string[]; bytes?: Uint8Array }[] = [];
    const transport: PairTransport = {
        open(address, events, mode) {
            const entry: typeof endpoints[number] = { events, address, mode, closed: false };
            endpoints.push(entry);
            return {
                async send(frame, bytes) {
                    const other = endpoints.find(e => e !== entry && !e.closed && e.address.room === address.room);
                    if (entry.closed || !other) throw Error('disconnected');
                    queue.push({ receiver: other.events, frame: [...frame], bytes: bytes?.slice() });
                },
                async close() { entry.closed = true; events.closed(); return entry.leaving; }
            };
        }
    };
    async function step() {
        const { receiver, frame, bytes } = queue.shift()!;
        await receiver.message(frame, bytes);
    }
    async function drain() { while (queue.length) await step(); }
    async function handshake(scanner = endpoints.at(-1)!) {
        const a = nonce(), b = nonce();
        const issuer = endpoints.find(e => e !== scanner && !e.closed && e.address.room === scanner.address.room)!;
        expect(issuer.address).toEqual(scanner.address);
        await issuer.events.connected(a, b);
        await scanner.events.connected(b, a);
        await drain();
    }
    return { transport, endpoints, queue, step, drain, handshake };
}
