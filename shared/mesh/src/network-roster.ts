import { check, checkDiscoveryPoint, hash, isDigest, verify, type Identity } from '@keewebx/crypto';
import { fields, items, maxMembers, validEpoch, validKey, validSignature } from './validation';

// Includes 64 proofs, discovery points and maximum-length epoch numbers.
export const maxRosterBytes = 32 * 1024;

export interface NetworkPin {
    readonly networkId: string;
    readonly adminKey: string;
}

export interface NetworkMember {
    readonly deviceId: string;
    readonly role: 'member' | 'storage-only';
    readonly joined: number;
    /** Absent on the administrator and on pre-discovery admissions. */
    readonly discoveryKey?: string;
    readonly proof: string;
}

export interface SignedRoster extends NetworkPin {
    readonly version: 1 | 2;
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

function validateMember({ deviceId, role, joined, discoveryKey }: Omit<NetworkMember, 'proof'>) {
    check(validKey(deviceId) && (role === 'member' || role === 'storage-only') && validEpoch(joined),
        'network member');
    if (discoveryKey !== undefined) check(validKey(discoveryKey), 'discovery key');
}

function admission(pin: NetworkPin, { deviceId, role, joined, discoveryKey }: Omit<NetworkMember, 'proof'>) {
    const fields = [pin.networkId, pin.adminKey, deviceId, role, joined];
    return new TextEncoder().encode(JSON.stringify(discoveryKey === undefined ?
        ['kwx/network-device/1', ...fields] : ['kwx/network-device/2', ...fields, discoveryKey]));
}

/** Obtain during authenticated pairing. Possession of this proof alone grants nothing. */
export async function proveNetworkMember(pin: NetworkPin, device: Identity, joined: number,
    role: NetworkMember['role'] = 'member', discoveryKey?: string): Promise<NetworkMember> {
    const member = { deviceId: device.publicKey, role, joined,
        ...(discoveryKey === undefined ? {} : { discoveryKey }) };
    validateMember(member);
    const proof = await device.sign(admission(pinNetwork(pin), member));
    return Object.freeze({ ...member, proof });
}

function copyMember(member: NetworkMember, pin: NetworkPin, epoch: number): NetworkMember {
    const names = ['deviceId', 'role', 'joined', 'proof'];
    const hasKey = member != null && Object.prototype.hasOwnProperty.call(member, 'discoveryKey');
    if (hasKey) names.push('discoveryKey');
    fields(member, names);
    const { deviceId, role, joined, proof } = member;
    const item = { deviceId, role, joined, proof };
    validateMember(item);
    check(joined <= epoch && validSignature(proof), 'network proof');
    if (!hasKey) return Object.freeze(item);
    check(deviceId !== pin.adminKey && member.discoveryKey !== undefined &&
        validKey(member.discoveryKey), 'discovery key');
    return Object.freeze({ ...item, discoveryKey: member.discoveryKey });
}

// Opposite P-256 points have the same x-coordinate and the same ECDH output.
const pointX = (key: string) => key.slice(2, 66);

function rosterBody(pin: NetworkPin, epoch: number, previousDigest: string | null,
    input: readonly NetworkMember[], issuing: boolean, minimumVersion: 1 | 2) {
    check(validEpoch(epoch) && (epoch === 1 ? previousDigest === null : isDigest(previousDigest)), 'network epoch');
    const members = items(input, maxMembers).map(member => copyMember(member, pin, epoch));
    if (issuing) members.sort((a, b) => a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
    check(members.every((m, i) => i === 0 || members[i - 1].deviceId < m.deviceId), 'network member order');
    check(members.some(m => m.deviceId === pin.adminKey && m.role === 'member' && m.joined === 1),
        'network administrator');
    const used = new Set(members.map(m => pointX(m.deviceId)));
    let version = minimumVersion;
    for (const member of members) {
        if (!member.discoveryKey) continue;
        const x = pointX(member.discoveryKey);
        check(!used.has(x), 'reused discovery key');
        used.add(x);
        version = 2;
    }
    return { ...pin, version, epoch, previousDigest, members: Object.freeze(members) };
}

function rosterMessage(list: Omit<SignedRoster, 'signature'>) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/network-roster/' + list.version, list.networkId, list.adminKey, list.epoch, list.previousDigest,
        list.members.map(m => list.version === 1 ? [m.deviceId, m.role, m.joined] :
            [m.deviceId, m.role, m.joined, m.discoveryKey ?? null])
    ]));
}

function checkContinuity(list: Omit<SignedRoster, 'signature'>, previous: NetworkRoster) {
    check(list.networkId === previous.list.networkId && list.adminKey === previous.list.adminKey &&
        list.version >= previous.list.version && list.epoch === previous.list.epoch + 1 &&
        list.previousDigest === previous.digest, 'network chain');
    for (const member of list.members) {
        const prior = previous.member(member.deviceId);
        // A re-admission or role change needs a new proof. Never inherit a prior tenure.
        if (member.joined === list.epoch) {
            if (prior?.discoveryKey) check(member.discoveryKey && pointX(member.discoveryKey) !== pointX(prior.discoveryKey),
                'stale discovery key');
        } else {
            check(prior?.joined === member.joined && prior.role === member.role &&
                prior.discoveryKey === member.discoveryKey, 'stale network admission');
        }
    }
}

export async function verifyAdmissionProof(pin: NetworkPin, member: NetworkMember) {
    await verify(member.deviceId, admission(pin, member), member.proof);
    if (member.discoveryKey) await checkDiscoveryPoint(member.discoveryKey);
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
    const body = rosterBody(network, (previous?.list.epoch ?? 0) + 1, previous?.digest ?? null,
        members, true, previous?.list.version ?? 1);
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
    check((input.version === 1 || input.version === 2) && input.networkId === network.networkId &&
        input.adminKey === network.adminKey && validSignature(signature), 'network header');
    const body = rosterBody(network, input.epoch, input.previousDigest, input.members, false, input.version);
    check(body.version === input.version, 'network version');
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
