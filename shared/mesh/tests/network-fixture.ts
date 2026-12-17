import { generateIdentity, identity } from '@keewebx/crypto';
import { nextNetworkRecord, type NetworkStore } from '../src';

export const signer = async () => identity(await generateIdentity());
export const allow = () => {};
export function memory() {
    let saved: Awaited<ReturnType<NetworkStore['read']>>;
    const store: NetworkStore = {
        async read() { return structuredClone(saved); },
        async save(generation, state, guard, change) {
            guard();
            if ((saved?.generation ?? 0) !== generation) return false;
            saved = structuredClone(nextNetworkRecord(saved, state, change));
            return true;
        }
    };
    return store;
}
