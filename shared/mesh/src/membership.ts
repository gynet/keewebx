import { check, hash, isDigest, verify, type Identity } from '@keewebx/crypto';

const capabilities = ['read', 'submit', 'forward', 'storage-only'] as const;
export type MemberCapability = typeof capabilities[number];
export type MembershipAction = MemberCapability | 'manage';

export interface VaultMember {
    readonly deviceId: string;
    readonly proof: string;
    readonly capabilities: readonly MemberCapability[];
}

export interface SignedMembership {
    readonly version: 1;
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly epoch: number;
    readonly previousDigest: string | null;
    readonly members: readonly VaultMember[];
    readonly signature: string;
}

export interface MembershipCheckpoint {
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly epoch: number;
    readonly digest: string;
}

export interface VerifiedMembership {
    readonly list: SignedMembership;
    readonly checkpoint: MembershipCheckpoint;
    /** Supply the authenticated peer key. Check each action again before committing work. */
    guard(peer: string): (action: MembershipAction) => void;
}

const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
const validSignature = (value: string) => typeof value === 'string' && /^[0-9a-f]{128}$/.test(value);
const validEpoch = (epoch: number) => Number.isSafeInteger(epoch) && epoch > 0;
export const maxMembers = 64;

function dataField(value: object, key: string | number) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && 'value' in field;
}

function fields(value: unknown, names: readonly string[]) {
    check(typeof value === 'object' && value !== null && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === names.length && names.every(name => dataField(value, name)),
        'membership fields');
}

function items<T>(input: readonly T[], limit: number): T[] {
    check(Array.isArray(input) && input.length <= limit, 'membership size');
    const count = input.length;
    check(Reflect.ownKeys(input).length === count + 1, 'membership array');
    const copy: T[] = [];
    for (let i = 0; i < count; i++) {
        check(dataField(input, i), 'membership item');
        copy.push(input[i]);
    }
    return copy;
}

// Copy only bounded, validated values before any async operation. Only the issuer
// sorts, so ambiguous or repeated entries on the wire are always rejected.
function copyMembers(input: readonly VaultMember[], ownerKey: string, issuing: boolean) {
    const members = items(input, maxMembers).map(member => {
        fields(member, ['deviceId', 'proof', 'capabilities']);
        const { deviceId, proof, capabilities: grants } = member;
        check(validKey(deviceId) && validSignature(proof), 'member identity');
        const allowed = items(grants, capabilities.length);
        check(allowed.length && allowed.every(grant => capabilities.includes(grant)), 'member grants');
        if (issuing) allowed.sort();
        check(allowed.every((grant, j) => !j || allowed[j - 1] < grant), 'member grant order');
        check(!allowed.includes('storage-only') || (allowed.length === 1 && deviceId !== ownerKey), 'storage only');
        return Object.freeze({ deviceId, proof, capabilities: Object.freeze(allowed) });
    });
    if (issuing) members.sort((a, b) => a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
    check(members.every(({ deviceId }, i) => !i || members[i - 1].deviceId < deviceId), 'member order');
    return Object.freeze(members);
}

function deviceMessage(vaultId: string, ownerKey: string, deviceId: string) {
    return new TextEncoder().encode(JSON.stringify(['kwx/membership-device/1', vaultId, ownerKey, deviceId]));
}

// Hash the same canonical UTF-8 tuple the owner signs. Randomized signatures
// (including device proofs) do not affect the identity of a membership epoch.
function message({ vaultId, ownerKey, epoch, previousDigest, members }: Omit<SignedMembership, 'signature'>) {
    return new TextEncoder().encode(JSON.stringify([
        'kwx/membership/1', vaultId, ownerKey, epoch, previousDigest,
        members.map(({ deviceId, capabilities }) => [deviceId, capabilities])
    ]));
}

export function verifyMemberProof(vaultId: string, ownerKey: string, deviceId: string, proof: string) {
    check(isDigest(vaultId) && validKey(ownerKey) && validKey(deviceId) && validSignature(proof), 'member identity');
    return verify(deviceId, deviceMessage(vaultId, ownerKey, deviceId), proof);
}

function verifyMembers({ vaultId, ownerKey, members }: Omit<SignedMembership, 'signature'>) {
    return Promise.all(members.map(({ deviceId, proof }) => verifyMemberProof(vaultId, ownerKey, deviceId, proof)));
}

/** Pin a random vault ID and the owner's public key independently of the list.
 * Use one instance per vault. Pass null only at bootstrap. On restart supply
 * the latest locally trusted, rollback-protected checkpoint. Persist advances
 * before using grants. Revocation cannot erase copies.
 */
export function vaultMembership(vaultId: string, ownerKey: string, trusted: MembershipCheckpoint | null) {
    check(isDigest(vaultId) && validKey(ownerKey), 'membership pins');
    let head: MembershipCheckpoint | undefined;
    let current: VerifiedMembership | undefined;
    if (trusted !== null) {
        fields(trusted, ['vaultId', 'ownerKey', 'epoch', 'digest']);
        const { epoch, digest } = trusted;
        check(trusted.vaultId === vaultId && trusted.ownerKey === ownerKey &&
            validEpoch(epoch) && isDigest(digest), 'membership checkpoint');
        head = Object.freeze({ vaultId, ownerKey, epoch, digest });
    }

    // Compare with the live head and publish without yielding. Competing
    // verifications cannot both install different lists for the same epoch.
    function install(list: SignedMembership, digest: string): VerifiedMembership {
        const { epoch, previousDigest, members } = list;
        if (head && epoch === head.epoch) {
            check(digest === head.digest, 'membership fork');
            if (current) return current;
        } else {
            check(epoch === (head?.epoch ?? 0) + 1 && previousDigest === (head?.digest ?? null), 'membership chain');
        }
        const checkpoint = Object.freeze({ vaultId, ownerKey, epoch, digest });
        const verified: VerifiedMembership = Object.freeze({
            list, checkpoint,
            guard(peer: string) {
                const grants = members.find(member => member.deviceId === peer)?.capabilities;
                check(current === verified && (peer === ownerKey || grants), 'access denied');
                return (action: MembershipAction) => {
                    const allowed = action === 'manage' ? peer === ownerKey : grants?.includes(action);
                    check(current === verified && allowed, 'access denied');
                };
            }
        });
        head = checkpoint;
        current = verified;
        return verified;
    }

    return Object.freeze({
        /** A reusable proof of key possession for this vault and owner. Grants no access. */
        async prove(device: Identity) {
            const deviceId = device.publicKey;
            check(validKey(deviceId), 'member identity');
            const proof = await device.sign(deviceMessage(vaultId, ownerKey, deviceId));
            return Object.freeze({ deviceId, proof });
        },

        /** Replace all grants (up to 64 devices). Only management is implicit for the owner. */
        async issue(owner: Identity, members: readonly VaultMember[]): Promise<VerifiedMembership> {
            const epoch = (head?.epoch ?? 0) + 1;
            check(owner.publicKey === ownerKey && validEpoch(epoch), 'membership issuer');
            const next = {
                version: 1 as const, vaultId, ownerKey, epoch, previousDigest: head?.digest ?? null,
                members: copyMembers(members, ownerKey, true)
            };
            await verifyMembers(next);
            const data = message(next);
            const signature = await owner.sign(data.slice());
            check(validSignature(signature), 'membership signature');
            await verify(ownerKey, data, signature);
            return install(Object.freeze({ ...next, signature }), await hash(data.buffer));
        },

        async accept(input: SignedMembership): Promise<VerifiedMembership> {
            fields(input, ['version', 'vaultId', 'ownerKey', 'epoch', 'previousDigest', 'members', 'signature']);
            const { version, epoch, previousDigest, signature } = input;
            check(version === 1 && input.vaultId === vaultId && input.ownerKey === ownerKey &&
                validEpoch(epoch) && (epoch === 1 ? previousDigest === null : isDigest(previousDigest)) &&
                validSignature(signature), 'membership header');
            const members = copyMembers(input.members, ownerKey, false);
            const list = Object.freeze({ version, vaultId, ownerKey, epoch, previousDigest, members, signature });
            const data = message(list);
            await verify(ownerKey, data, signature);
            await verifyMembers(list);
            return install(list, await hash(data.buffer));
        }
    });
}
