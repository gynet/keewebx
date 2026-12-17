import { generateIdentity, identity } from '@keewebx/crypto';
import { maxRosterChanges, type NetworkStore } from '../src';

export const signer = async () => identity(await generateIdentity());
export const allow = () => {};
export function memory() {
    let saved: Awaited<ReturnType<NetworkStore['read']>>;
    const store: NetworkStore = {
        async read() { return structuredClone(saved); },
        async save(generation, state, guard, superseded = []) {
            guard();
            if ((saved?.generation ?? 0) !== generation) return false;
            const previous = [...(saved?.previous ?? []), ...superseded].slice(-maxRosterChanges);
            saved = structuredClone({ generation: generation + 1, state, previous });
            return true;
        }
    };
    return store;
}
