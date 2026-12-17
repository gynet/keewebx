import { check, encode, hash, identity, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import type { NetworkPin, NetworkState } from '@keewebx/mesh';
import { deviceKey } from '../records';
import { fileTransaction, type Guard } from '../revisions/transaction';

// One enrollment per browser profile. Never look for a plausible network
// by scanning stored rosters, legacy peers or unconfirmed invitations.
export const profileKey = () => ['device-sync-profile', 1];

interface Profile extends NetworkPin {
    readonly local: string;
    readonly generation: number;
    readonly digest: string;
    readonly signature: string;
}

function message({ local, networkId, adminKey, generation, digest }: Omit<Profile, 'signature'>) {
    check(/^04[0-9a-f]{128}$/.test(adminKey) && isDigest(networkId) && isDigest(digest) &&
        Number.isSafeInteger(generation) && generation > 0, 'invalid network profile');
    return encode('network-profile/1', local, networkId, adminKey, generation, digest);
}

// Sign the exact local snapshot, including withdrawals and local removals.
// This encoding is local to IndexedDB and never used as a protocol digest.
function fingerprint({ roster, shares, removed }: NetworkState) {
    return hash(encode('network-state/1', roster, shares, removed).buffer);
}

async function verifyDevice(keys: CryptoKeyPair, expected: string) {
    const stored = await identity(keys);
    check(stored.publicKey === expected, 'device identity changed');
    // Two individually valid keys can come from different profiles.
    const challenge = encode('network-device/1', nonce());
    await verify(expected, challenge, await stored.sign(challenge));
}

export async function readProfile(db: IDBDatabase, local: Identity, current: Guard) {
    const key = deviceKey();
    const row = await fileTransaction<{ keys: CryptoKeyPair; profile?: Profile }>(db, key, 'readonly', current,
        ({ store, read, finish }) => read<CryptoKeyPair>(store.get(key), keys => {
            read(store.openCursor(profileKey()), cursor => {
                check(!cursor || cursor.value?.local === local.publicKey, 'wrong network identity');
                finish({ keys, profile: cursor?.value });
            });
        }));
    const { profile } = row;
    await verifyDevice(row.keys, local.publicKey);
    if (profile) await verify(local.publicKey, message(profile), profile.signature);
    current();
    return profile && Object.freeze(profile);
}

/** Pin the expected record for the lifetime of one open store. Compare
 * it inside every transaction, including the empty-slot case. Sign outside
 * the transaction and advance the local expectation only after commit.
 */
export function bindProfile(local: Identity, initial: Profile | undefined, pin: NetworkPin) {
    const { networkId, adminKey } = pin;
    check(!initial || (initial.networkId === networkId && initial.adminKey === adminKey &&
        initial.local === local.publicKey), 'different network profile');
    let expected = initial;
    return {
        checkStored(cursor: IDBCursorWithValue | null) {
            const value: Profile | undefined = cursor?.value;
            check(expected ? value && value.signature === expected.signature && value.local === expected.local &&
                value.generation === expected.generation && value.digest === expected.digest &&
                value.adminKey === adminKey && value.networkId === networkId : !cursor, 'network profile changed');
        },
        checkVersion(generation: number, seal?: string) {
            check((expected?.generation ?? 0) === generation && expected?.signature === seal, 'untrusted network record');
        },
        async verifyState(state: NetworkState, keys: CryptoKeyPair) {
            const saved = expected;
            await verifyDevice(keys, local.publicKey);
            check(saved && saved.digest === await fingerprint(state) && saved === expected, 'network state changed');
        },
        async prepare(state: NetworkState, generation: number) {
            check(state.roster.networkId === networkId && state.roster.adminKey === adminKey &&
                generation === (expected?.generation ?? 0) + 1, 'network profile changed');
            const data = { local: local.publicKey, networkId, adminKey, generation, digest: await fingerprint(state) };
            const body = message(data);
            const signature = await local.sign(body.slice());
            await verify(local.publicKey, body, signature);
            return Object.freeze({ ...data, signature });
        },
        committed(profile: Profile) { expected = profile; }
    };
}

export type ProfileBinding = ReturnType<typeof bindProfile>;
