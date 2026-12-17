import { check, hash, isDigest, verify, type Identity } from '@keewebx/crypto';
import { fields, items, maxMembers, validEpoch, validKey, validSignature } from './validation';

// Includes all 64 member proofs and maximum-length epoch numbers.
export const maxRosterBytes = 24 * 1024;

export interface NetworkPin {
    readonly networkId: string;
    readonly adminKey: string;
}

export interface NetworkMember {
    readonly deviceId: string;
    readonly role: 'member' | 'storage-only';
    readonly joined: number;
    readonly proof: string;
}

export interface SignedRoster extends NetworkPin {
    readonly version: 1;
    readonly epoch: number;
    readonly previousDigest: string | null;
    readonly members: readonly NetworkMember[];
    readonly signature: string;
}

export interface NetworkRoster {
    readonly list: SignedRoster;
    readonly digest: string;
    member(deviceId: string): NetworkMember | undefined;
}

export function pinNetwork({ networkId, adminKey }: NetworkPin) {
    check(isDigest(networkId) && validKey(adminKey), 'network identity');
    return Object.freeze({ networkId, adminKey });
}

function validateMember({ deviceId, role, joined }: Omit<NetworkMember, 'proof'>) {
    check(validKey(deviceId) && (role === 'member' || role === 'storage-only') && validEpoch(joined),
        'network member');
}

function admission(pin: NetworkPin, { deviceId, role, joined }: Omit<NetworkMember, 'proof'>) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/network-device/1', pin.networkId, pin.adminKey, deviceId, role, joined
    ]));
}

/** Obtain during authenticated pairing. Possession of this proof alone grants nothing. */
export async function proveNetworkMember(pin: NetworkPin, device: Identity, joined: number,
    role: NetworkMember['role'] = 'member'): Promise<NetworkMember> {
    const member = { deviceId: device.publicKey, role, joined };
    validateMember(member);
    const proof = await device.sign(admission(pinNetwork(pin), member));
    return Object.freeze({ ...member, proof });
}

function rosterBody(pin: NetworkPin, epoch: number, previousDigest: string | null,
    input: readonly NetworkMember[], issuing: boolean) {
    check(validEpoch(epoch) && (epoch === 1 ? previousDigest === null : isDigest(previousDigest)), 'network epoch');
    const members = items(input, maxMembers).map(member => {
        fields(member, ['deviceId', 'role', 'joined', 'proof']);
        const { deviceId, role, joined, proof } = member;
        check(joined <= epoch && validSignature(proof), 'network proof');
        validateMember(member);
        return Object.freeze({ deviceId, role, joined, proof });
    });
    if (issuing) members.sort((a, b) => a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
    check(members.every((m, i) => i === 0 || members[i - 1].deviceId < m.deviceId), 'network member order');
    check(members.some(m => m.deviceId === pin.adminKey && m.role === 'member' && m.joined === 1),
        'network administrator');
    return { ...pin, version: 1 as const, epoch, previousDigest, members: Object.freeze(members) };
}

function rosterMessage(list: Omit<SignedRoster, 'signature'>) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/network-roster/1', list.networkId, list.adminKey, list.epoch, list.previousDigest,
        list.members.map(m => [m.deviceId, m.role, m.joined])
    ]));
}

function checkContinuity(list: Omit<SignedRoster, 'signature'>, previous: NetworkRoster) {
    check(list.networkId === previous.list.networkId && list.adminKey === previous.list.adminKey &&
        list.epoch === previous.list.epoch + 1 && list.previousDigest === previous.digest, 'network chain');
    for (const member of list.members) {
        const prior = previous.member(member.deviceId);
        // A re-admission or role change needs a new proof. Never inherit a prior tenure.
        check(member.joined === list.epoch || (prior?.joined === member.joined && prior.role === member.role),
            'stale network admission');
    }
}

export function verifyAdmissionProof(pin: NetworkPin, member: NetworkMember) {
    return verify(member.deviceId, admission(pin, member), member.proof);
}

function verifyAdmissions(list: Omit<SignedRoster, 'signature'>) {
    return Promise.all(list.members.map(member => verifyAdmissionProof(list, member)));
}

async function verified(list: SignedRoster, message: Uint8Array<ArrayBuffer>): Promise<NetworkRoster> {
    await verify(list.adminKey, message, list.signature);
    const digest = await hash(message.buffer);
    return Object.freeze({
        list: Object.freeze(list), digest,
        member: (key: string) => list.members.find(m => m.deviceId === key)
    });
}

export async function issueRoster(pin: NetworkPin, admin: Identity, previous: NetworkRoster | undefined,
    members: readonly NetworkMember[]) {
    const network = pinNetwork(pin);
    check(admin.publicKey === network.adminKey, 'network administrator');
    const body = rosterBody(network, (previous?.list.epoch ?? 0) + 1, previous?.digest ?? null, members, true);
    if (previous) checkContinuity(body, previous);
    await verifyAdmissions(body);
    const data = rosterMessage(body);
    const signature = await admin.sign(data.slice());
    check(validSignature(signature), 'network signature');
    return verified({ ...body, signature }, data);
}

/** Detach nested, untrusted fields before beginning asynchronous verification. */
export function copyRoster(pin: NetworkPin, input: SignedRoster): SignedRoster {
    const network = pinNetwork(pin);
    fields(input, ['networkId', 'adminKey', 'version', 'epoch', 'previousDigest', 'members', 'signature']);
    const { signature } = input;
    check(input.version === 1 && input.networkId === network.networkId && input.adminKey === network.adminKey &&
        validSignature(signature), 'network header');
    const body = rosterBody(network, input.epoch, input.previousDigest, input.members, false);
    return Object.freeze({ ...body, signature });
}

/** A fresh replica must pin the expected digest through authenticated enrollment.
 * A stored list is trusted only after checking its signature against the original pin. */
export async function verifyRoster(pin: NetworkPin, input: SignedRoster, previous?: NetworkRoster) {
    const body = copyRoster(pin, input);
    const roster = await verified(body, rosterMessage(body));
    await verifyAdmissions(body);
    if (previous) {
        if (body.epoch === previous.list.epoch) {
            check(roster.digest === previous.digest, 'network fork');
            return previous;
        }
        checkContinuity(body, previous);
    }
    return roster;
}
