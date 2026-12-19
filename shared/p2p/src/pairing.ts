import { check, encode, hash, Identity, isDigest, nonce } from '@keewebx/crypto';
import { connect, normalizeDeviceName, Session } from './session';
import { checkTurn, type DiscoveryMode, type Network, type PairTransport, type Route } from './transport';

export interface Pair {
    key: string;
    secret: string;
}
// Bind a scan to the device that issued the invitation. Two holders of a
// copied QR code must never be able to pair with each other.
const issuerTag = (secret: string, expiry: number, key: string) =>
    hash(encode('kwx2', secret, expiry, key).buffer);

const invitationLifetimeMs = 10 * 60 * 1000;
const discoveryMs = 12000;
const directMs = 25000;
// TURN includes candidates with the initial offer as well as the retry.
// Each endpoint may spend up to 15 seconds gathering before it can signal.
const bundledMs = 45000;
export type PairFailure = 'relay' | 'peer' | 'timeout' | 'expired' | 'handshake' | 'interrupted';

export function checkInvitationExpiry(expiry: number) {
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
    checkInvitationExpiry(expiry);
    return { version, expiry, secret, issuer };
}

type Purpose = 'pair' | 'pair-retry' | 'sync' | 'catalog' | 'notice' | 'revision' | 'enroll' | 'revoke' |
    'refresh' | 'introduce' | 'presence' | 'roster' | 'admit' | 'recovery';

export async function route(secret: string, network: Network, purpose: Purpose): Promise<Route> {
    check(isDigest(secret), 'secret');
    // The room is also authenticated in the session transcript. Both endpoints
    // must choose the same TURN operator category and endpoint. Neither the URL
    // nor temporary credentials belong in the invitation or on discovery relays.
    const { requestRelay, ...config } = network;
    const { turn } = config;
    if (turn !== undefined) checkTurn(turn);
    const derive = (label: string) => hash((turn
        ? encode('kwx/turn/1', purpose, label, secret, turn.kind, turn.url)
        : encode(purpose, label, secret)).buffer);
    const [room, password] = await Promise.all([derive('room'), derive('password')]);
    if (turn) checkTurn(turn);
    const address: Route = { ...config, room, secret: password };
    if (requestRelay && !turn) {
        address.relayRoute = async signal => {
            const grant = await requestRelay(signal);
            signal.throwIfAborted();
            check(grant.kind === 'keewebx', 'unexpected relay provider');
            return route(secret, { ...config, turn: grant }, purpose);
        };
    }
    return address;
}

export interface PairEvents {
    /** Negotiate the initial device label without changing saved invitations. */
    role?: 'headless' | 'browser';
    deviceName?: string;
    invite(text: string): void;
    current(): boolean;
    compare(code: string): void;
    /** Persist the local pairing. The peer may still fail to save or acknowledge it. */
    paired(pair: Pair, kind?: 'headless', name?: string): Promise<void>;
    /** Called only after local persistence and a verified receipt from the peer. */
    complete(): void;
    negotiating?(): void;
    retrying?(): void;
    failed(reason?: PairFailure): void;
}

export async function pair(transport: PairTransport, me: Identity, scope: string, network: Network,
    invitation: string | undefined, events: PairEvents) {
    const issuing = invitation === undefined;
    const offerHeadless = issuing && events.role === 'headless';
    const detectHeadless = !issuing && events.role === 'browser';
    const deviceName = events.deviceName === undefined ? undefined : normalizeDeviceName(events.deviceName);
    let proposedName: string | undefined;
    let kind: 'headless' | undefined;
    const text = invitation ?? await newInvitation(me);
    const { version, expiry, secret, issuer } = parseInvitation(text);
    function current() {
        check(events.current(), 'expired');
        checkInvitationExpiry(expiry);
    }
    current();
    // Use a separate room so an unanswered offer cannot swallow the new negotiation.
    const [address, fallback] = await Promise.all([
        route(secret, network, 'pair'), route(secret, network, 'pair-retry')
    ]);
    current();
    let session: Session, listener: Session | undefined;
    let retried = false, connected = false, listenerFailed = false;
    let renewed = false, found = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let key = '', remote = '', local = '', finished = false;
    let localSaved = false, peerSaved = false, committing = false, draining = false;
    const timeout = setTimeout(() => fail('expired'), expiry - Date.now());
    function stop() {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearTimeout(watchdog);
        void session?.close();
        void listener?.close();
    }
    function fail(reason?: PairFailure) {
        if (finished) return;
        if (reason === 'timeout' && found && !connected) reason = 'peer';
        stop();
        events.failed(Date.now() >= expiry ? 'expired' : reason);
    }
    function watch(ms: number, action: () => void) {
        clearTimeout(watchdog);
        const timer = watchdog = setTimeout(() => {
            if (!finished && watchdog === timer) action();
        }, ms);
    }
    async function retry(reason: 'relay' | 'peer' | 'timeout') {
        if (finished || connected) return;
        if (reason === 'peer') found = true;
        if (retried) return fail(reason);
        try {
            current();
            // A relay can drop before anyone scans. A new scanner always starts
            // in the original room, so restore both subscriptions under this QR.
            if (issuing && reason === 'relay') {
                if (renewed) return fail('relay');
                renewed = true;
                await Promise.all([session.close(), listener?.close()]);
                if (finished) return;
                current();
                listenerFailed = false;
                session = open();
                listener = open('passive');
                return;
            }
            retried = true;
            events.retrying?.();
            watch(bundledMs + (issuing ? directMs : 0), () => fail('timeout'));
            const leaving = session.close();
            if (listener && !listenerFailed && reason === 'peer') {
                // The scanner may already be negotiating with our passive listener.
                session = listener;
                listener = undefined;
                await leaving;
            } else {
                // Release both relay leases and the old room name before rejoining.
                const standby = listener;
                listener = undefined;
                await Promise.all([leaving, standby?.close()]);
                if (finished) return;
                current();
                session = open('bundled');
            }
        } catch { fail(reason); }
    }
    function complete() {
        if (finished || !localSaved || !peerSaved) return;
        stop();
        events.complete();
    }
    async function receipt() {
        if (!localSaved || !peerSaved || finished || draining) return;
        if (issuing) return complete();
        // The scanner replies last. A send only queues the frame, so let the
        // issuer verify it and leave first. Bound the wait for a lost leave
        // event. Both signed storage receipts are already accounted for here.
        await session.send(['saved']);
        if (finished) return;
        draining = true;
        watch(2000, complete);
    }
    async function finish() {
        if (!remote || !local || committing || finished) return;
        committing = true;
        // The long-lived rendezvous secret does not appear in the invitation.
        const value = await hash(encode('paired', ...[remote, local].sort()).buffer);
        current();
        check(!finished, 'closed');
        await events.paired({ key, secret: value }, kind, proposedName);
        current();
        check(!finished, 'closed');
        localSaved = true;
        if (issuing) await session.send(['saved']);
        await receipt();
    }
    const context = JSON.stringify([scope, version, expiry, issuer]);
    function open(mode?: DiscoveryMode) {
        let negotiating = false, relaying = false;
        const attempt = connect(transport, mode ? fallback : address, me, context, undefined, {
            check: current,
            liveCatalog: offerHeadless || detectHeadless,
            deviceName,
            negotiating() {
                if (finished || connected || negotiating) return;
                negotiating = found = true;
                events.negotiating?.();
                // Allow ICE a full attempt even when discovery was slow.
                if (!mode && !retried) watch(directMs, () => void retry('peer'));
                else if (issuing) watch(bundledMs, () => fail('peer'));
            },
            relaying() {
                // The relay attempt has its own bounded deadline. An earlier
                // discovery or direct timer must not tear down this invitation.
                clearTimeout(watchdog);
                relaying = true;
                events.retrying?.();
            },
            unreachable(reason) {
                if (attempt === listener) {
                    // A standby subscription failure says nothing about the primary room.
                    if (reason === 'relay') listenerFailed = true;
                    else fail(reason);
                    return;
                }
                void retry(reason);
            },
            connected() {
                // Commit to exactly one direct channel before sending the first hello.
                connected = true;
                if (attempt === listener) {
                    void session.close();
                    session = attempt;
                } else void listener?.close();
                listener = undefined;
                watch(15000, () => fail('handshake'));
            },
            async ready(peer, code) {
                if (!issuing) check(await issuerTag(secret, expiry, peer) === issuer, 'issuer');
                current();
                check(!finished, 'closed');
                clearTimeout(watchdog);
                watchdog = undefined;
                key = peer;
                events.compare(code);
            },
            async message(fields, bytes) {
                if (attempt.deviceNames && fields[0] === 'device-name') {
                    check(!bytes && fields.length === 2 && remote && local && !proposedName, 'unexpected device name');
                    proposedName = normalizeDeviceName(fields[1]);
                    clearTimeout(watchdog);
                    await finish();
                    return;
                }
                if (!bytes && remote && local && fields.length === 1 && fields[0] === 'saved') {
                    check(!peerSaved && (!attempt.deviceNames || proposedName), 'unexpected receipt');
                    peerSaved = true;
                    await receipt();
                    return;
                }
                const identified = detectHeadless && attempt.liveCatalog && fields.length === 3 && fields[2] === 'headless';
                check(!bytes && key && !remote && (fields.length === 2 || identified) && isDigest(fields[1]), 'pair');
                check(issuing ? local && fields[0] === 'join' : !local && fields[0] === 'approve', 'approval');
                if (identified) kind = 'headless';
                remote = fields[1];
                if (!issuing) {
                    local = nonce();
                    await session.send(['join', local]);
                }
                // Both approve and join are now on the signed channel. Names
                // are optional labels, separate from the pairing secret.
                if (deviceName && attempt.deviceNames) {
                    watch(15000, () => fail('interrupted'));
                    await session.send(['device-name', deviceName]);
                    return;
                }
                await finish();
            },
            closed: () => draining ? complete() :
                fail(!connected && relaying ? 'peer' : connected && !key ? 'handshake' : 'interrupted')
        }, mode);
        return attempt;
    }
    try {
        session = open();
        if (issuing) {
            // A silent first attempt gives the issuer no signal to switch rooms.
            // Listen without announcing until the scanner starts its one retry.
            listener = open('passive');
            events.invite(text);
        } else watch(network.turn ? bundledMs : discoveryMs, () => void retry('timeout'));
    } catch (e) { stop(); throw e; }
    async function accept() {
        try {
            current();
            check(issuing && !finished && !local && key, 'approval');
            local = nonce();
            // Only a browser that advertised support gets the additional
            // signed field. The device label never grants access to a vault.
            await session.send(offerHeadless && session.liveCatalog ? ['approve', local, 'headless'] : ['approve', local]);
        } catch { fail(); }
    }
    return { stop, accept: issuing ? accept : undefined };
}
