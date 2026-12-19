import { check, encode, hash, Identity, isDigest, nonce, verify } from '@keewebx/crypto';
import { Channel, ChannelEvents, DiscoveryMode, PairTransport, Route, maxBytes } from './transport';
import { openChannel } from './relay-fallback';

export interface DeviceNameEvents {
    deviceName?: string;
    named?(name: string): void | Promise<void>;
}

export function normalizeDeviceName(value: string): string {
    check(typeof value === 'string' && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value), 'invalid device name');
    const name = value.trim();
    check(name.length > 0 && name.length <= 50, 'invalid device name');
    return name;
}

export interface Session {
    readonly liveCatalog?: boolean;
    readonly deviceNames?: boolean;
    rename?(name: string): Promise<void>;
    /** Round-trip time in milliseconds, independent of application acknowledgements. */
    ping?(): Promise<number>;
    send(fields: string[], bytes?: ArrayBuffer, beforeDispatch?: () => Promise<void>): Promise<void>;
    close(): Promise<void>;
}

/** Only the handshake runs before both endpoints have proved possession of their keys.
 * Pairing sessions exchange confirmations only. Data sessions pin a previously approved key.
 */
export function connect(transport: PairTransport, route: Route, me: Identity, scope: string, peer: string | undefined,
    events: DeviceNameEvents & {
        check(): void;
        liveCatalog?: boolean;
        negotiating?: ChannelEvents['negotiating'];
        relaying?(): void;
        unreachable?: ChannelEvents['unreachable'];
        connected?(): void;
        beforeHandshake?(): Promise<void>;
        ready(key: string, code: string): Promise<void>;
        message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
        closed(error?: unknown): void;
    }, mode?: DiscoveryMode): Session {
    const challenge = nonce();
    let channel: Channel;
    let local = '', remote = '', other = '', transcript = '';
    let sent = 0, received = 0, established = false, closed = false;
    const guard = () => { check(!closed, 'closed'); events.check(); };
    // A tab can lose its membership while negotiating ICE or signing
    // the proof. Check again at the transport's actual dispatch boundary.
    const policy = events.beforeHandshake;
    const authorizeHandshake = policy && (async () => {
        guard();
        await policy();
        guard();
    });
    async function handshake(frame: string[]) {
        if (authorizeHandshake) await authorizeHandshake();
        guard();
        await channel.send(frame, undefined, authorizeHandshake);
    }
    const liveCatalog = events.liveCatalog === true;
    let deviceName = events.deviceName === undefined ? undefined : normalizeDeviceName(events.deviceName);
    const deviceNames = deviceName !== undefined || events.named !== undefined;
    let namesAgreed = false;
    channel = openChannel(transport, route, {
        liveCatalog,
        deviceNames,
        negotiating: events.negotiating && (() => {
            if (!closed && !local) events.negotiating?.();
        }),
        unreachable: events.unreachable && (reason => {
            if (!closed && !local) events.unreachable?.(reason);
        }),
        async connected(a, b) {
            guard();
            check(!local && isDigest(a) && isDigest(b) && a !== b, 'channel binding');
            local = a;
            remote = b;
            events.connected?.();
            await handshake(['hello', me.publicKey, challenge]);
        },
        async message(frame, payload) {
            guard();
            check(Array.isArray(frame) && frame.length <= 10 &&
                frame.every(x => typeof x === 'string' && x.length <= 160), 'frame');
            const [kind, value, tag, ...fields] = frame;
            if (!other) {
                check(!payload && local && kind === 'hello' && frame.length === 3 && isDigest(tag) &&
                    value.length === 130 && value !== me.publicKey && (!peer || value === peer), 'peer');
                other = value;
                const endpoints = [[me.publicKey, challenge, local], [other, tag, remote]]
                    .sort(([a], [b]) => a < b ? -1 : 1);
                transcript = await hash(encode('channel', peer ? 'sync' : 'pair', route.room, scope, endpoints).buffer);
                const proof = await me.sign(encode('proof', transcript, me.publicKey));
                guard();
                return handshake(['proof', proof]);
            }
            if (!established) {
                check(!payload && kind === 'proof' && frame.length === 2, 'proof');
                await verify(other, encode('proof', transcript, other), value);
                guard();
                established = true;
                // Freeze the negotiation at proof time. A pairing has no
                // pinned peer yet and must wait for both approvals instead.
                namesAgreed = deviceNames && channel.deviceNames === true;
                if (peer && namesAgreed && deviceName) {
                    await session.send(['device-name', deviceName]);
                    guard();
                }
                return events.ready(other, transcript.slice(0, 10).toUpperCase());
            }
            check(kind === 'data' && value === String(received + 1) && fields.length, 'sequence');
            check(!payload || (payload instanceof Uint8Array && payload.length && payload.length <= maxBytes), 'size');
            const bytes = payload?.slice().buffer;
            const digest = bytes ? await hash(bytes) : '';
            await verify(other, encode('message', transcript, other, value, fields, digest), tag);
            guard();
            received++;
            if (peer && fields[0] === 'device-name') {
                check(namesAgreed && !payload && fields.length === 2, 'unexpected device name');
                const proposal = normalizeDeviceName(fields[1]);
                await events.named?.(proposal);
                return;
            }
            await events.message(fields, bytes);
        },
        closed(error) {
            if (closed) return;
            closed = true;
            events.closed(error);
        }
    }, mode, {
        current: guard,
        relaying: events.relaying,
        select(next) { route = next; }
    });
    // Heartbeats must not stall signed messages or consume sequence numbers.
    async function ping() {
        guard();
        check(established && channel.ping, 'not ready');
        const elapsed = await channel.ping();
        guard();
        return elapsed;
    }
    let queue = Promise.resolve();
    const session: Session = {
        get liveCatalog() { return liveCatalog && established && !closed && channel.liveCatalog === true; },
        get deviceNames() { return namesAgreed && !closed; },
        async rename(name) {
            guard();
            if (!peer || !deviceNames) return;
            deviceName = normalizeDeviceName(name);
            if (namesAgreed) await session.send(['device-name', deviceName]);
        },
        get ping() { return channel.ping && ping; },
        send(fields, bytes, beforeDispatch) {
            queue = queue.then(async () => {
                guard();
                check(established && (!bytes || bytes.byteLength <= maxBytes), 'not ready');
                const seq = String(++sent);
                const digest = bytes ? await hash(bytes) : '';
                const tag = await me.sign(encode('message', transcript, me.publicKey, seq, fields, digest));
                guard();
                const authorize = beforeDispatch && (async () => {
                    await beforeDispatch();
                    guard();
                });
                if (authorize) {
                    await authorize();
                    guard();
                }
                await channel.send(['data', seq, tag, ...fields], bytes ? new Uint8Array(bytes) : undefined, authorize);
            });
            return queue;
        },
        close() { closed = true; return channel.close(); }
    };
    return session;
}
