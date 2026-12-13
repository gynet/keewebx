import { check, encode, hash, Identity, isDigest, nonce } from './identity';
import { connect, Session } from './session';
import type { Network, PairTransport } from './transport';

export interface Pair {
    key: string;
    secret: string;
}
// Bind a scan to the device that issued the invitation. Two holders of a
// copied QR code must never be able to pair with each other.
const issuerTag = (secret: string, expiry: number, key: string) =>
    hash(encode('kwx2', secret, expiry, key).buffer);

const invitationLifetimeMs = 10 * 60 * 1000;

function checkExpiry(expiry: number) {
    const remaining = expiry - Date.now();
    check(remaining > 0 && remaining <= invitationLifetimeMs, 'expired');
}

async function newInvitation(me: Identity) {
    const expiry = Date.now() + invitationLifetimeMs, secret = nonce();
    return JSON.stringify(['kwx2', expiry, secret, await issuerTag(secret, expiry, me.publicKey)]);
}

// Validate a scanned invitation locally before opening storage or discovery.
export function parseInvitation(text: string) {
    check(text.length < 256, 'invitation');
    const parsed = JSON.parse(text);
    check(Array.isArray(parsed) && parsed.length === 4, 'invitation');
    const [version, expiry, secret, issuer] = parsed;
    check(version === 'kwx2' && isDigest(secret) && isDigest(issuer), 'invitation');
    check(Number.isSafeInteger(expiry), 'invitation');
    checkExpiry(expiry);
    return { version, expiry, secret, issuer };
}

export async function route(secret: string, network: Network, purpose: 'pair' | 'sync' | 'catalog' | 'notice') {
    check(isDigest(secret), 'secret');
    const derive = (label: string) => hash(encode(purpose, label, secret).buffer);
    return { ...network, room: await derive('room'), secret: await derive('password') };
}

export async function pair(transport: PairTransport, me: Identity, scope: string, network: Network,
    invitation: string | undefined, events: {
        invite(text: string): void;
        current(): boolean;
        compare(code: string): void;
        paired(pair: Pair): Promise<void>;
        complete(): void;
        failed(): void;
    }) {
    const issuing = invitation === undefined;
    const text = invitation ?? await newInvitation(me);
    const { version, expiry, secret, issuer } = parseInvitation(text);
    function current() {
        check(events.current(), 'expired');
        checkExpiry(expiry);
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
        const context = JSON.stringify([scope, version, expiry, issuer]);
        session = connect(transport, address, me, context, undefined, {
            check: current,
            async ready(peer, code) {
                if (!issuing) check(await issuerTag(secret, expiry, peer) === issuer, 'issuer');
                current();
                check(!finished, 'closed');
                key = peer;
                events.compare(code);
            },
            async message(fields, bytes) {
                if (!bytes && remote && local && fields.length === 1 && fields[0] === 'saved') {
                    received = true;
                    complete();
                    return;
                }
                check(!bytes && key && !remote && fields.length === 2 && isDigest(fields[1]), 'pair');
                check(issuing ? local && fields[0] === 'join' : !local && fields[0] === 'approve', 'approval');
                remote = fields[1];
                if (!issuing) {
                    local = nonce();
                    await session.send(['join', local]);
                }
                await finish();
            },
            closed: fail
        });
        if (issuing) events.invite(text);
    } catch (e) { stop(); throw e; }
    async function accept() {
        try {
            current();
            check(issuing && !finished && !local && key, 'approval');
            local = nonce();
            await session.send(['approve', local]);
        } catch { fail(); }
    }
    return { stop, accept: issuing ? accept : undefined };
}
