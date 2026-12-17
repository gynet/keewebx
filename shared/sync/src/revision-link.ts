import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import { route, type Pair } from '@keewebx/p2p/pairing';
import { connect, type Session } from '@keewebx/p2p/session';
import { ChannelInterrupted, validateNetwork, type Network, type PairTransport } from '@keewebx/p2p/transport';

/** A pairing is only an address. A caller must separately authorize this
 * direction of storage access and abort the link on revocation or lock.
 */
export interface RevisionLink {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly peer: Pair;
    readonly vaultId: string;
    readonly grant: (vaultId: string, peer: string) => string | undefined;
    readonly signal: AbortSignal;
}

/** Pin the recipient and the local grant before any asynchronous lookup. */
export function pinLink({ transport, identity, peer, vaultId, network, signal, grant }: RevisionLink) {
    const { key, secret } = peer;
    const { publicKey } = identity;
    const validKey = (value: string) => typeof value === 'string' && /^04[0-9a-f]{128}$/.test(value);
    check(isDigest(vaultId) && isDigest(secret) && validKey(key) && validKey(publicKey) && key !== publicKey,
        'revision target');
    const grantId = grant(vaultId, key);
    check(!signal.aborted && isDigest(grantId), 'access denied');
    const { relays, stun, turn } = validateNetwork(network);
    return {
        transport, vaultId, signal, grant, grantId,
        identity: { publicKey, sign: identity.sign.bind(identity) },
        peer: { key, secret },
        network: { relays: [...relays], stun: [...stun], turn }
    };
}

export interface RevisionEndpoint {
    check(): void;
    send: Session['send'];
    finish(): void;
    end(): Promise<void>;
    fail(error: unknown): void;
}

interface Handler {
    check?(): void;
    ready?(): void;
    message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
    closed?(error: unknown): void;
}

const idleLimit = 90_000;

/** One authenticated, directional batch. Ordinary two-way vault sessions
 * never negotiate this protocol or receive storage traffic. The room and the
 * signed handshake both bind the vault, the publisher and the storage node.
 */
export async function runRevisionLink(options: ReturnType<typeof pinLink>, role: 'publish' | 'store',
    create: (endpoint: RevisionEndpoint) => Handler) {
    const { transport, identity, vaultId, network, signal, grant, grantId } = options;
    const { key: peer, secret } = options.peer;
    const publisher = role === 'publish' ? identity.publicKey : peer;
    const node = role === 'publish' ? peer : identity.publicKey;
    function authorized() {
        check(!signal.aborted && grant(vaultId, peer) === grantId, 'access denied');
    }
    authorized();
    const scope = await hash(encode('kwx/revision-link/1', vaultId, publisher, node).buffer);
    const room = await route(await hash(encode('revision-room', scope, secret).buffer), network, 'revision');
    authorized();

    let abort: (() => void) | undefined;
    let session: Session | undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let handler: Handler;
    const current = () => {
        check(!stopped, 'closed');
        authorized();
        handler.check?.();
    };
    try {
        await new Promise<void>((resolve, reject) => {
            function fail(error: unknown) {
                if (stopped) return;
                stopped = true;
                reject(error);
                handler.closed?.(error);
            }
            abort = () => fail(Error('revision link aborted'));
            function refresh() {
                clearTimeout(timer);
                timer = setTimeout(() => fail(new ChannelInterrupted('revision link timeout')), idleLimit);
            }
            let awaitingClose = false;
            function send(fields: string[], bytes?: ArrayBuffer, beforeDispatch?: () => Promise<void>) {
                current();
                check(session && !awaitingClose, 'not connected');
                return session.send(fields, bytes, beforeDispatch);
            }
            function finish() {
                current();
                stopped = true;
                resolve();
            }
            handler = create({
                check: current, send, finish, fail,
                end() {
                    // The last receipt is already verified and committed. Let the
                    // receiver close after verifying EOF. A local close here can
                    // overtake the signed frame on a WebRTC data channel.
                    const draining = send(['end']);
                    awaitingClose = true;
                    return draining;
                }
            });
            signal.addEventListener('abort', abort, { once: true });
            refresh();
            session = connect(transport, room, identity, scope, peer, {
                check: current,
                async ready() {
                    current();
                    refresh();
                    // Handlers must return control to the serialized receive
                    // loop before awaiting a response to their own message.
                    handler.ready?.();
                },
                async message(fields, bytes) {
                    current();
                    refresh();
                    await handler.message(fields, bytes);
                },
                closed(error) {
                    if (stopped) return;
                    if (error !== undefined) return fail(error);
                    if (!awaitingClose) return fail(new ChannelInterrupted('revision link closed'));
                    try { finish(); } catch (cause) { fail(cause); }
                }
            });
        });
    } finally {
        stopped = true;
        clearTimeout(timer);
        if (abort) signal.removeEventListener('abort', abort);
        await session?.close();
    }
}
