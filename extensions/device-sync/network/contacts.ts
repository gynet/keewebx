import { check, isDigest } from '@keewebx/crypto';
import type { PrivateNetwork, SignedRoster } from '@keewebx/mesh';
import { fileTransaction } from '../revisions/transaction';

export const networkKey = (networkId: string) => ['device-sync-network', networkId];

// A contact is a private discovery address, never a grant. The administrator
// and recipient keep one each under the recipient's admission. Other members
// cannot infer or acquire this address from the signed roster.
export interface AdmissionContact {
    readonly adminKey: string;
    readonly recipient: string;
    readonly secret: string;
}

interface SavedContact extends AdmissionContact {
    readonly networkId: string;
    readonly joined: number;
}

function contactKey(networkId: string, recipient: string) {
    return [...networkKey(networkId), 'admission-contact', recipient];
}

function verified(record: SavedContact | undefined, list: SignedRoster, recipient: string) {
    const member = list.members.find(entry => entry.deviceId === recipient);
    check(member && record && record.networkId === list.networkId && record.adminKey === list.adminKey &&
        record.recipient === recipient && record.joined === member.joined && isDigest(record.secret),
        'missing admission contact');
    return record;
}

/** Verify the saved contact before either endpoint acknowledges this roster.
 * There is no contact yet when the issuer loads the pre-admission list.
 */
export function verifyContact(store: IDBObjectStore, list: SignedRoster, expected: AdmissionContact,
    abort: (error: unknown) => void) {
    const { recipient, secret } = expected;
    if (!list.members.some(member => member.deviceId === recipient)) return;
    const read = store.get(contactKey(list.networkId, recipient));
    read.onsuccess = () => {
        try {
            check(verified(read.result, list, recipient).secret === secret, 'admission contact readback');
        } catch (error) { abort(error); }
    };
}

/** Apply in the same transaction as the verified roster. A role change or a
 * skipped interval containing a removal and re-admission ends the old tenure.
 */
export function updateContacts(store: IDBObjectStore, previous: SignedRoster | undefined, list: SignedRoster,
    contact?: AdmissionContact) {
    const { networkId, adminKey, members, epoch } = list;
    const current = new Map(members.map(member => [member.deviceId, member.joined]));
    for (const member of previous?.members ?? []) {
        if (current.get(member.deviceId) !== member.joined) {
            store.delete(contactKey(networkId, member.deviceId));
        }
    }
    if (contact) {
        const { recipient, secret } = contact;
        check(adminKey === contact.adminKey && recipient !== adminKey && current.get(recipient) === epoch &&
            isDigest(secret), 'invalid admission contact');
        const record: SavedContact = { networkId, adminKey, recipient, secret, joined: epoch };
        store.add(record, contactKey(networkId, recipient));
    }
}

/** Return only a currently authorized direct contact. The caller still needs
 * an authenticated session and a fresh admission check on each dispatch.
 */
export async function admissionContact(db: IDBDatabase, network: PrivateNetwork, peer: string) {
    const { list, digest } = network.roster;
    const { networkId, adminKey } = list;
    const local = network.deviceId;
    check(local === adminKey || peer === adminKey, 'admission endpoints');
    const recipient = local === adminKey ? peer : local;
    await network.checkPeer(peer, digest);
    const key = contactKey(networkId, recipient);
    const contact = await fileTransaction<SavedContact | undefined>(db, networkKey(networkId), 'readonly',
        () => check(network.roster.digest === digest, 'network changed'),
        ({ store, read, finish }) => read<SavedContact | undefined>(store.get(key), finish));
    await network.checkPeer(peer, digest);
    return { key: peer, secret: verified(contact, list, recipient).secret };
}
