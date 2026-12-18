import { catalogDigest, compareCatalogs, type CatalogIndex } from '../../shared/mesh/src/network-catalog-index';

// Synthetic index rows are stored separately in each profile. Only run the
// production comparison step, without publishing or installing any entries.
const roster = 'a'.repeat(64);

async function read(seed?: CatalogIndex) {
    const cache = await window.revisionTest.open('pair-catalog');
    try {
        if (seed) await cache.edit(store => {
            for (const row of seed) store.add(row, row[0]);
        });
        const rows = await cache.values(IDBKeyRange.lowerBound('')) as CatalogIndex;
        return { rows, digest: await catalogDigest(roster, rows) };
    } finally { cache.db.close(); }
}

async function compare(remote: Awaited<ReturnType<typeof read>>) {
    const local = await read();
    const { send, receive, digest } = await compareCatalogs(roster, local.rows, remote.digest, remote.rows);
    return { send: [...send], receive, digest };
}

export const catalogFixture = { read, compare };
Object.assign(window, { catalogFixture });
