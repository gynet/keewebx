import { check, isDigest, type Identity } from '@keewebx/crypto';
import {
    admissionCommitment, prepareAdmission, type AdmissionOffer, type NetworkMember, type PrivateNetwork
} from '@keewebx/mesh';
import { pair, parseInvitation, type Network, type PairEvents, type PairTransport } from '@keewebx/p2p';
import { browserAdmissions } from './pending';

const prefix = 'kwxn2.';

export type NetworkPairIntent = { network: PrivateNetwork } | { invitation: string };
export type NetworkPairEvents = Omit<PairEvents, 'paired' | 'complete'> & { complete(id: string): void };

export function parseNetworkInvitation(text: string) {
    const end = prefix.length + 64;
    check(text.length <= 256 && text.startsWith(prefix) && text[end] === '.', 'network invitation');
    const commitment = text.slice(prefix.length, end);
    check(isDigest(commitment), 'network commitment');
    const invitation = text.slice(end + 1);
    return { commitment, invitation, expiry: parseInvitation(invitation).expiry };
}

/** Only call after explicit consent to network sharing. The fresh commitment
 * binds the code comparison to this purpose, role and exact admission.
 * A pending record lives outside the legacy pair list. Only after both
 * receipts have arrived can the host use its ID to finish admission.
 */
export async function pairForNetwork(db: IDBDatabase, transport: PairTransport, identity: Identity,
    settings: Network, intent: NetworkPairIntent, role: NetworkMember['role'], events: NetworkPairEvents) {
    check(role === 'member' || role === 'storage-only', 'admission role');
    const local = identity.publicKey;
    const admin = 'network' in intent ? intent.network : undefined;
    let offer: AdmissionOffer | undefined;
    let invitation: string | undefined, expiry: number | undefined, commitment: string;
    if ('invitation' in intent) {
        check(!admin, 'network pairing intent');
        ({ invitation, expiry, commitment } = parseNetworkInvitation(intent.invitation));
    } else {
        offer = prepareAdmission(intent.network, role);
        check(offer.adminKey === local, 'network pairing intent');
        commitment = await admissionCommitment(offer);
    }
    let staged: string | undefined;
    const records = browserAdmissions(db, local, () => {
        check(events.current() && local === identity.publicKey, 'network pairing canceled');
    });
    const scope = JSON.stringify(['kwx/network-pair/2', commitment, role]);
    return pair(transport, identity, scope, settings, invitation, {
        ...events,
        invite(text) {
            expiry = parseInvitation(text).expiry;
            events.invite(prefix + commitment + '.' + text);
        },
        async paired(peer) {
            check(expiry && events.current() && local === identity.publicKey, 'network pairing expired');
            if (admin && offer) {
                await admin.checkRoster(offer.previousDigest);
                check(!admin.roster.member(peer.key), 'already a network member');
            }
            check(events.current(), 'network pairing canceled');
            staged = await records.stage({ kind: 'network-admission/2', local, peer, role, expiry, commitment, offer });
        },
        complete() {
            const id = staged;
            check(id, 'missing pairing receipt');
            void records.confirm(id).then(() => {
                if (events.current()) events.complete(id);
            }, () => {
                if (events.current()) events.failed('interrupted');
            });
        }
    });
}
