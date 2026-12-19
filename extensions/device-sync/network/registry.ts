import { identity, nonce, type Identity } from '@keewebx/crypto';
import { openNetwork } from '@keewebx/mesh';
import { deviceKey } from '../records';
import { fileTransaction, type Guard } from '../revisions/transaction';
import { networkStorage } from './storage';
import { bindProfile, profileKey, readProfile } from './trust';

/** Only an explicit invitation may create a profile. Always reopen the
 * existing registry from disk, including after a page reload. */
export async function openRegistry(db: IDBDatabase, local: Identity, current: Guard, create = false) {
    const profile = await readProfile(db, local, current);
    if (!create && !profile) return;
    const pin = profile ?? { networkId: nonce(), adminKey: local.publicKey };
    const storage = networkStorage(db, pin.networkId, undefined, bindProfile(local, profile, pin));
    const result = await openNetwork(pin, local, storage, current, profile ? undefined : 'create');
    try {
        await result.checkRoster(result.roster.digest);
        current();
        return result;
    } catch (error) {
        result.close();
        throw error;
    }
}

// Reading local history on an unenrolled browser must be a no-op. Do not
// initialize a device, start discovery or look for legacy pairings.
export async function existingRegistry(db: IDBDatabase, current: Guard) {
    const key = deviceKey();
    const saved = await fileTransaction<CryptoKeyPair | undefined>(db, key, 'readonly', current,
        ({ store, read, finish }) => read(store.getKey(profileKey()), profile => {
            if (!profile) return finish(undefined);
            read(store.get(key), finish);
        }));
    if (saved) return openRegistry(db, await identity(saved), current);
}
