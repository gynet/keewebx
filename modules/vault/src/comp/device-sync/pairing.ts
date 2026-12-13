import { check, encode, hash, Identity, isDigest, nonce } from './identity';
import { connect, Session } from './session';
import type { Network, PairTransport } from './transport';

export interface Pair {
    key: string;
    secret: string;
}
export const newInvitation = () => JSON.stringify(['kwx1', Date.now() + 120000, nonce()]);
export async function route(secret: string, network: Network, purpose: 'pair' | 'sync' | 'catalog') {
    check(isDigest(secret), 'secret');
    const derive = (label: string) => hash(encode(purpose, label, secret).buffer);
    return { ...network, room: await derive('room'), secret: await derive('password') };
}

export async function pair(transport: PairTransport, me: Identity, scope: string, network: Network,
    invitation: string, events: {
        current(): boolean;
        compare(code: string): void;
        paired(pair: Pair): Promise<void>;
        complete(): void;
        failed(): void;
    }) {
    check(invitation.length < 256, 'invitation');
    const parsed = JSON.parse(invitation);
    check(Array.isArray(parsed) && parsed.length === 3, 'invitation');
    const [version, expiry, secret] = parsed;
    function current() {
        check(events.current() && version === 'kwx1' && Number.isSafeInteger(expiry) &&
            Date.now() < expiry && expiry - Date.now() <= 120000, 'expired');
    }
    current();
    const address = await route(secret, network, 'pair');
    current();
    let session: Session;
    let key = '', remote = '', local = '', finished = false;
    let saved = false, received = false, committing = false;
    const timeout = setTimeout(fail, expiry - Date.now());
    function stop() {
        clearTimeout(timeout);
        finished = true;
        void session?.close();
    }
    function fail() {
        if (finished) return;
        stop();
        if (saved) events.complete();
        else events.failed();
    }
    function complete() {
        if (!finished && saved && received) {
            stop();
            events.complete();
        }
    }
    async function finish() {
        if (!remote || !local || committing || finished) return;
        committing = true;
        // The long-lived rendezvous secret does not appear in the invitation.
        const value = await hash(encode('paired', ...[remote, local].sort()).buffer);
        current();
        check(!finished, 'closed');
        await events.paired({ key, secret: value });
        saved = true;
        // A send may resolve before the other browser dispatches the message.
        // Wait until it has persisted the grant before tearing down this channel.
        await session.send(['saved']);
        complete();
    }
    try {
        session = connect(transport, address, me, scope, undefined, {
            check: current,
            async ready(peer, code) { key = peer; events.compare(code); },
            async message(fields, bytes) {
                if (!bytes && remote && local && fields.length === 1 && fields[0] === 'saved') {
                    received = true;
                    complete();
                    return;
                }
                check(!bytes && !remote && fields.length === 2 && fields[0] === 'accept' && isDigest(fields[1]), 'pair');
                remote = fields[1];
                await finish();
            },
            closed: fail
        });
    } catch (e) { clearTimeout(timeout); throw e; }
    return {
        stop,
        async accept() {
            try {
                current();
                check(!finished && !local && key, 'approval');
                local = nonce();
                await session.send(['accept', local]);
                await finish();
            } catch { fail(); }
        }
    };
}
