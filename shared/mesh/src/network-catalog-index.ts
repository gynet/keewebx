import { check, encode, hash, isDigest } from '@keewebx/crypto';
import { items } from './validation';

// A stop has no revision. Its signed record is still required to install it.
type Entry = readonly [key: string, publication: string | null];
export type CatalogIndex = readonly Entry[];
export const maxShares = 1024;

export function catalogDigest(roster: string, index: CatalogIndex) {
    return hash(encode('network-catalog/2', roster, index).buffer);
}

function parse(input: CatalogIndex) {
    let previous = '';
    return items(input, maxShares).map(row => {
        const [key, value] = items<string | null>(row, 2);
        check(typeof key === 'string' && /^04[0-9a-f]{128}\/[0-9a-f]{64}$/.test(key) && previous < key &&
            (value === null || isDigest(value)), 'catalog index');
        previous = key;
        return [key, value] as const;
    });
}

/** Predict the same union on both devices before requesting any signatures.
 * An index never authorizes a change. Only a verified delta can install it.
 */
export async function compareCatalogs(roster: string, local: CatalogIndex, remoteDigest: string,
    input: CatalogIndex, retainedCount = 0) {
    // Snapshot both lists before yielding. A later local edit belongs to the
    // next comparison and must not change the size or contents of this union.
    const merged = new Map(parse(local));
    const remote = parse(input);
    check(await catalogDigest(roster, remote) === remoteDigest, 'catalog digest');
    const send = new Set(merged.keys());
    const receive: string[] = [];
    for (const [key, value] of remote) {
        const prior = merged.get(key);
        if (prior === null && value !== null) continue; // Send our stop, never request the old publication.
        send.delete(key);
        if (prior === value) continue;
        check(prior === undefined || value === null, 'share fork');
        receive.push(key);
        merged.set(key, value);
    }
    // Only new keys grow the index. Local records outside it still occupy
    // storage, but must not change the shared index or its digest.
    check(Number.isSafeInteger(retainedCount) && retainedCount >= 0 && merged.size + retainedCount <= maxShares,
        'network catalog full');
    const index = [...merged].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return { send, receive, digest: await catalogDigest(roster, index) };
}
