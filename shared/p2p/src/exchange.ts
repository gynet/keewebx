import { check, isDigest, type Identity } from '@keewebx/crypto';
import { connect, type Session } from './session';
import { ChannelInterrupted, type DiscoveryMode, type PairTransport, type Route } from './transport';

export interface ExchangeOptions {
    readonly name: string;
    readonly transport: PairTransport;
    readonly room: Route;
    readonly identity: Identity;
    readonly scope: string;
    readonly peer: string;
    readonly signal: AbortSignal;
    /** A queue owns its retry loop. A one-shot catalog can ask for one fresh connection. */
    readonly peerFailure?: 'interrupt' | 'retry-once';
    check(): void;
    beforeDispatch?(): Promise<void>;
}

export interface ExchangeEndpoint {
    check(): void;
    send: Session['send'];
    finish(): void;
    end(): Promise<void>;
    fail(error: unknown): void;
}

export interface ExchangeHandler {
    check?(): void;
    ready?(): void | Promise<void>;
    message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
    closed?(error: unknown): void;
}

const idleLimit = 90_000;
class PeerUnavailable extends ChannelInterrupted {}

/** A finite exchange between two pinned identities. The caller derives a
 * distinct room and scope for each protocol, vault and direction. The sender
 * ends only after the last durable receipt, the recipient finishes on EOF.
 */
export async function runExchange(options: ExchangeOptions, create: (endpoint: ExchangeEndpoint) => ExchangeHandler) {
    try {
        await attempt(options, create);
    } catch (error) {
        if (options.peerFailure !== 'retry-once' || !(error instanceof PeerUnavailable)) throw error;
        // The transport reports this only before connection. The first room
        // is closed, and a fresh attempt rechecks the caller before opening.
        await attempt(options, create, 'bundled');
    }
}

async function attempt(options: ExchangeOptions, create: (endpoint: ExchangeEndpoint) => ExchangeHandler,
    mode?: DiscoveryMode) {
    const { name, transport, room, identity, scope, peer, signal, check: authorized, beforeDispatch: policy } = options;
    check(isDigest(scope) && /^04[0-9a-f]{128}$/.test(peer) && peer !== identity.publicKey, 'exchange target');
    authorized();
    check(!signal.aborted, 'access denied');
    if (policy) {
        await policy();
        authorized();
        check(!signal.aborted, 'access denied');
    }
    let abort: (() => void) | undefined;
    let session: Session | undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let handler: ExchangeHandler;
    const current = () => {
        check(!stopped, 'closed');
        check(!signal.aborted, 'access denied');
        authorized();
        // A protocol can check the host lease while creating its challenge,
        // before its own state and per-message checks have been installed.
        handler?.check?.();
    };
    try {
        await new Promise<void>((resolve, reject) => {
            function fail(error: unknown) {
                if (stopped) return;
                stopped = true;
                reject(error);
                handler?.closed?.(error);
            }
            abort = () => fail(Error(name + ' link aborted'));
            function refresh() {
                clearTimeout(timer);
                timer = setTimeout(() => fail(new ChannelInterrupted(name + ' link timeout')), idleLimit);
            }
            let awaitingClose = false;
            function send(fields: string[], bytes?: ArrayBuffer, beforeDispatch?: () => Promise<void>) {
                current();
                check(session && !awaitingClose, 'not connected');
                const checkDispatch = policy ? async () => {
                    await policy();
                    current();
                    if (beforeDispatch) await beforeDispatch();
                } : beforeDispatch;
                return session.send(fields, bytes, checkDispatch);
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
            if (signal.aborted) return abort();
            signal.addEventListener('abort', abort, { once: true });
            refresh();
            session = connect(transport, room, identity, scope, peer, {
                check: current,
                beforeHandshake: policy,
                unreachable(reason) {
                    if (options.peerFailure && reason === 'peer') {
                        fail(new PeerUnavailable(name + ' peer unreachable'));
                    }
                },
                async ready() {
                    current();
                    if (policy) await policy();
                    current();
                    refresh();
                    // Handlers must return control to the serialized receive
                    // loop before awaiting a response to their own message.
                    await handler.ready?.();
                },
                async message(fields, bytes) {
                    current();
                    refresh();
                    await handler.message(fields, bytes);
                },
                closed(error) {
                    if (stopped) return;
                    if (error !== undefined) return fail(error);
                    if (!awaitingClose) return fail(new ChannelInterrupted(name + ' link closed'));
                    try { finish(); } catch (cause) { fail(cause); }
                }
            }, mode);
        });
    } finally {
        stopped = true;
        clearTimeout(timer);
        if (abort) signal.removeEventListener('abort', abort);
        await session?.close();
    }
}
