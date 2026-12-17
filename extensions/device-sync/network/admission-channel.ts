import { check, checkDiscoveryKeys, encode, hash, isDigest } from '@keewebx/crypto';
import {
    admissionCommitment, checkAdmission, offerAdmission, openNetwork, receiveAdmission,
    type NetworkPin
} from '@keewebx/mesh';
import { checkInvitationExpiry, route, runExchange } from '@keewebx/p2p';
import { pin, type MemberLink } from '../membership/link';
import { browserAdmissions } from './pending';
import { networkStorage } from './storage';
import { bindProfile, readProfile } from './trust';

/** Retry the original approval, never a new admission based on a stored pair.
 * No local file, vault session or shared catalog is required on either side.
 */
export async function finishAdmission(db: IDBDatabase, options: Omit<MemberLink, 'peer'>, id: string) {
    const lease = await browserAdmissions(db, options.identity.publicKey, options.current).approved(id);
    const { pending, discovery } = lease;
    const link = pin({ ...options, peer: pending.peer }, 'admit');
    const { identity, peer, signal, transport, name } = link;
    const { commitment, role, expiry } = pending;
    const offer = pending.offer && Object.freeze({ ...pending.offer });
    check(pending.kind === 'network-admission/2' && pending.local === identity.publicKey &&
        (role === 'member' || role === 'storage-only') && isDigest(commitment) && Number.isSafeInteger(expiry),
        'invalid pending admission');
    const current = () => {
        link.check();
        checkInvitationExpiry(expiry);
    };
    current();
    if (offer) {
        check(!discovery && offer.role === role && offer.adminKey === identity.publicKey &&
            await admissionCommitment(offer) === commitment, 'admission issuer');
    } else {
        check(discovery, 'missing discovery key');
        await checkDiscoveryKeys(discovery);
    }
    const [owner, recipient] = offer ? [identity.publicKey, peer] : [peer, identity.publicKey];
    const scope = await hash(encode('kwx/network-join/2', commitment, role, expiry, owner, recipient).buffer);
    const secret = await hash(encode('admission-room', scope, link.secret).buffer);
    const room = await route(secret, link.network, 'admit');
    const contact = {
        adminKey: owner, recipient, discovery,
        secret: await hash(encode('kwx/admission-contact/1', scope, link.secret).buffer)
    };
    const existing = await readProfile(db, identity, current);
    check(!offer || existing, 'missing network profile');
    const storage = (pin: NetworkPin) => networkStorage(db, pin.networkId,
        { ...lease, contact }, bindProfile(identity, existing, pin));
    const admin = offer && await openNetwork(offer, identity, storage(offer), current);
    let joined: NetworkPin | undefined;
    const beforeDispatch = async () => {
        current();
        if (admin && offer) await checkAdmission(admin, offer, peer);
        else await lease.active();
        current();
    };
    try {
        await runExchange({ name, identity, peer, room, scope, signal, transport, check: current, beforeDispatch }, endpoint => {
            if (offer && admin) return offerAdmission(endpoint, admin, offer, peer);
            check(discovery, 'missing discovery key');
            return receiveAdmission(endpoint, identity, peer, role, commitment, pin => {
                joined = pin;
                return storage(pin);
            }, discovery.publicKey);
        });
        await beforeDispatch();
        if (offer) return { networkId: offer.networkId, adminKey: offer.adminKey };
        check(joined, 'missing admission');
        return joined;
    } finally { admin?.close(); }
}
