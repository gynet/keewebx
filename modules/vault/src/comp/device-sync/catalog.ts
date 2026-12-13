import { check, hash, encode, isDigest, type Identity } from './identity';
import { type Pair, route } from './pairing';
import { connect } from './session';
import { maxBytes, type Network, type PairTransport } from './transport';

export interface Offer { id: string; name: string }
export interface CatalogState {
    available: Offer[];
    incoming?: Offer;
    requested?: Offer;
    declined?: boolean;
    ready: boolean;
}

// Never disclose a local storage ID or root UUID to a peer or a relay.
export const offerId = (peer: Pair, root: string) => hash(encode('offer', peer.secret, root).buffer);
export function validName(name: string) {
    return name.length > 0 && name.length <= 120 && !!name.trim() &&
        !/[\x00-\x1f\x7f/\\:\u202a-\u202e\u2066-\u2069]/.test(name);
}
function validate(bytes: ArrayBuffer) {
    check(bytes.byteLength >= 12 && bytes.byteLength <= maxBytes, 'size');
    const header = new DataView(bytes);
    check(header.getUint32(0, true) === 0x9aa2d903 && header.getUint32(4, true) === 0xb54bfb67, 'KDBX');
}

// An authenticated, temporary listing. A request never reads a vault. Only a
// second, local approval can read and send the exact item shown in the prompt.
export async function catalog(transport: PairTransport, me: Identity, network: Network, peer: Pair,
    events: {
        current(): boolean;
        list(): Promise<Offer[]>;
        read(offer: Offer): Promise<ArrayBuffer>;
        changed(value: CatalogState): void;
        received(offer: Offer, bytes: ArrayBuffer): void;
        closed(): void;
    }) {
    const address = await route(peer.secret, network, 'catalog');
    let active = true, sending = false;
    const guard = () => check(active && events.current(), 'inactive');
    guard();
    const local = new Map<string, Offer>(), remote = new Map<string, Offer>();
    let incoming: Offer | undefined, requested: Offer | undefined, ready = false;
    const notify = (declined = false) => events.changed({ available: [...remote.values()], incoming, requested, declined, ready });
    const session = connect(transport, address, me, 'catalog-v1', peer.key, {
        check: guard,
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
                check(!bytes && !incoming && local.has(id), 'not offered');
                incoming = local.get(id);
                notify();
                return;
            }
            check(requested && requested.id === id, 'unsolicited');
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
        async request(offer: Offer) {
            guard();
            check(ready && !requested && remote.get(offer.id) === offer, 'stale offer');
            requested = offer;
            notify();
            await session.send(['request', offer.id]);
        },
        async respond(offer: Offer, accept: boolean) {
            guard();
            check(!sending && offer === incoming && local.get(offer.id) === offer, 'stale approval');
            sending = true;
            try {
                if (accept) {
                    const bytes = await events.read(offer);
                    guard();
                    validate(bytes);
                    await session.send(['copy', offer.id], bytes);
                } else await session.send(['decline', offer.id]);
                guard();
                incoming = undefined;
                notify();
            } finally { sending = false; }
        },
        stop() { active = false; void session.close(); }
    };
}
