import { expect, test } from 'bun:test';
import { catalogDigest, compareCatalogs, maxShares, type CatalogIndex } from '../src/network-catalog-index';

// Exercise only the local index calculation. No sessions or persistent writes.
const roster = 'a'.repeat(64);
const prefix = '04' + '0'.repeat(128) + '/';
function rows(start: number, length: number) {
    return Array.from({ length }, (_, offset): [string, string] => {
        const id = (start + offset).toString(16).padStart(64, '0');
        return [prefix + id, id];
    });
}

async function compare(left: CatalogIndex, right: CatalogIndex) {
    return compareCatalogs(roster, left, await catalogDigest(roster, right), right);
}

test('empty and repeated catalogs only request missing items', async () => {
    const saved = rows(0, 3);
    const keys = saved.map(([key]) => key);
    expect((await compare([], [])).receive).toEqual([]);
    const incoming = await compare([], saved);
    const outgoing = await compare(saved, []);
    expect(incoming.receive).toEqual(keys);
    expect(outgoing.send).toEqual(new Set(keys));
    expect(incoming.digest).toBe(outgoing.digest);
    const retry = await compare(saved, saved);
    expect(retry.receive).toEqual([]);
    expect(retry.send.size).toBe(0);
    expect(retry.digest).toBe(incoming.digest);
});

test('one overlap fits exactly at capacity and remains symmetric', async () => {
    const a = rows(0, 3), b = rows(2, maxShares - 2);
    const forward = await compare(a, b), reverse = await compare(b, a);
    expect(forward.digest).toBe(await catalogDigest(roster, rows(0, maxShares)));
    expect(reverse.digest).toBe(forward.digest);
    expect(forward.receive).toEqual(b.slice(1).map(([key]) => key));
    expect(reverse.receive).toEqual(a.slice(0, 2).map(([key]) => key));
    expect(forward.send).toEqual(new Set(reverse.receive));
    expect(reverse.send).toEqual(new Set(forward.receive));
});

test('3 and 1023 rows with one overlap reject the 1025-row union without truncation', async () => {
    const a = rows(0, 3), b = rows(2, 1023);
    for (const [left, right] of [[a, b], [b, a]]) {
        await expect(compare(left, right)).rejects.toThrow('catalog full');
        expect(a).toEqual(rows(0, 3));
        expect(b).toEqual(rows(2, 1023));
    }
});

test('a comparison takes both inputs at invocation, before asynchronous work', async () => {
    const local = rows(0, 2), other = rows(1, 2);
    const expected = await compare(local, other);
    const pending = compareCatalogs(roster, local, await catalogDigest(roster, other), other);
    local[0][1] = 'f'.repeat(64);
    other[0][1] = 'b'.repeat(64);
    local.push(...rows(4, 1));
    other.splice(0);
    expect(await pending).toEqual(expected);
});

test('duplicate or out-of-order rows on either side never produce a partial plan', async () => {
    const [a, b] = rows(0, 2);
    for (const input of [[a, a], [b, a]]) {
        await expect(compare(input, [])).rejects.toThrow('index');
        await expect(compare([], input)).rejects.toThrow('index');
    }
});

test('retained records use local capacity even when absent from the active index', async () => {
    const active = rows(0, maxShares - 1);
    const additional = rows(maxShares, 1);
    const digest = await catalogDigest(roster, additional);
    const expected = await compare(active, additional);
    await expect(compareCatalogs(roster, active, digest, additional, 1)).rejects.toThrow('catalog full');
    expect(await compareCatalogs(roster, active, digest, additional, 0)).toEqual(expected);
    expect(active).toEqual(rows(0, maxShares - 1));
});

test('a full catalog still accepts a replacement or a duplicate without allocating a slot', async () => {
    const active = rows(1, 1);
    const [key] = active[0];
    const stop: CatalogIndex = [[key, null]];
    const retained = maxShares - 1;
    const plan = await compareCatalogs(roster, active, await catalogDigest(roster, stop), stop, retained);
    expect(plan.receive).toEqual([key]);
    expect(plan.digest).toBe(await catalogDigest(roster, stop));
    const duplicate = await compareCatalogs(roster, stop, plan.digest, stop, retained);
    expect(duplicate.receive).toEqual([]);
    expect(duplicate.digest).toBe(plan.digest);
});
