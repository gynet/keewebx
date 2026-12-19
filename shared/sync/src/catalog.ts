import { check, hash, encode, isDigest, type Identity } from '@keewebx/crypto';
import { type Pair, route } from '@keewebx/p2p/pairing';
import { connect } from '@keewebx/p2p/session';
import { maxBytes, type Network, type PairTransport } from '@keewebx/p2p/transport';

export interface Offer { id: string; name: string }
export interface CatalogState {
    available: Offer[];
    requested?: Offer;
    declined?: boolean;
    ready: boolean;
}

// Never disclose a local storage ID or root UUID to a peer or a relay.
export const offerId = (peer: Pair, root: string) => hash(encode('offer', peer.secret, root).buffer);
// Local-only provenance. The original offer salts the device fingerprint.
// Re-pairing rotates the transport secret and all grants, not the owner's identity.
export interface ShareSource { id: string; owner: string }
export const ownerTag = (peer: Pair, id: string) => hash(encode('copy-owner', id, peer.key).buffer);

export function validName(name: string) {
    return name.length > 0 && name.length <= 120 && !!name.trim() &&
        !/[\x00-\x1f\x7f/\\:\u202a-\u202e\u2066-\u2069]/.test(name);
}
function validate(bytes: ArrayBuffer) {
    check(bytes.byteLength >= 12 && bytes.byteLength <= maxBytes, 'size');
    const header = new DataView(bytes);
    check(header.getUint32(0, true) === 0x9aa2d903 && header.getUint32(4, true) === 0xb54bfb67, 'KDBX');
}

// Only list vaults the owner has explicitly authorized this peer to copy.
// The host rechecks the grant and the vault before releasing encrypted bytes.
export async function catalog(transport: PairTransport, me: Identity, network: Network, peer: Pair,
    events: {
        current(): boolean;
        /** A passive node can wait indefinitely until a peer actually arrives. */
        negotiating?(): void;
        unreachable?(reason: 'relay' | 'peer'): void;
        list(): Promise<Offer[]>;
        read(offer: Offer): Promise<ArrayBuffer>;
        changed(value: CatalogState): void;
        received(offer: Offer, bytes: ArrayBuffer): void;
        closed(): void;
    }) {
    const address = await route(peer.secret, network, 'catalog');
    let active = true;
    const guard = () => check(active && events.current(), 'inactive');
    guard();
    const local = new Map<string, Offer>(), remote = new Map<string, Offer>();
    let requested: Offer | undefined, ready = false, matched = false;
    const notify = (declined = false) => events.changed({ available: [...remote.values()], requested, declined, ready });
    const session = connect(transport, address, me, 'catalog-v1', peer.key, {
        check: guard,
        negotiating() {
            matched = true;
            events.negotiating?.();
        },
        unreachable: events.unreachable,
        connected() {
            if (!matched) events.negotiating?.();
            matched = true;
        },
        async ready() {
            const offers = await events.list();
            guard();
            check(offers.length <= 128, 'catalog size');
            for (const offer of offers) {
                check(isDigest(offer.id) && validName(offer.name) && !local.has(offer.id), 'offer');
                local.set(offer.id, offer);
                await session.send(['offer', offer.id, offer.name]);
            }
            await session.send(['listed']);
        },
        async message(fields, bytes) {
            const [kind, id, name] = fields;
            if (!ready) {
                check(!bytes, 'unsolicited copy');
                if (kind === 'listed' && fields.length === 1) {
                    ready = true;
                    notify();
                    return;
                }
                check(kind === 'offer' && fields.length === 3 && remote.size < 128 &&
                    isDigest(id) && validName(name) && !remote.has(id), 'offer');
                remote.set(id, { id, name });
                return;
            }
            check(fields.length === 2 && isDigest(id), 'invalid action');
            if (kind === 'request') {
                const offer = local.get(id);
                check(!bytes && offer, 'not offered');
                // Consume this offer before the asynchronous read. Retrying
                // requires a fresh authenticated listing and grant check.
                local.delete(id);
                const snapshot = await events.read(offer);
                guard();
                validate(snapshot);
                await session.send(['copy', id], snapshot);
                return;
            }
            check(requested && requested.id === id, 'unsolicited');
            // Older senders can still decline an individual transfer.
            if (kind === 'decline' && !bytes) {
                requested = undefined;
                notify(true);
                return;
            }
            check(kind === 'copy' && bytes, 'copy');
            validate(bytes);
            const offer = requested;
            requested = undefined;
            notify();
            events.received(offer, bytes);
        },
        closed() { if (active) { active = false; events.closed(); } }
    });
    return {
        get waitingForPeer() { return active && !ready && !matched; },
        async request(offer: Offer) {
            guard();
            check(ready && !requested && remote.get(offer.id) === offer, 'stale offer');
            requested = offer;
            notify();
            await session.send(['request', offer.id]);
        },
        stop() { active = false; void session.close(); }
    };
}
