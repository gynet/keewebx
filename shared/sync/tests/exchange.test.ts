import { test, expect } from 'bun:test';
import { hash, nonce } from '@keewebx/crypto';
import { exchange, type Snapshot, type VaultHost } from '../src/exchange';
import { Permissions } from '@keewebx/mesh';

async function snapshot(n: number, base = ''): Promise<Snapshot> {
    const bytes = Uint8Array.of(n).buffer;
    return { bytes, head: await hash(bytes), base };
}
async function harness(left = 0, right = 1) {
    const base = (await snapshot(0)).head;
    const data = await Promise.all([snapshot(left, base), snapshot(right, base)]);
    const confirmations: number[] = [], writes: number[] = [], sent: string[] = [], staged: boolean[] = [];
    const completed: string[] = [];
    const permissions = new Permissions();
    const queue: { side: number; fields: string[]; bytes?: ArrayBuffer }[] = [];
    const stores: VaultHost[] = [0, 1].map(i => ({
        async read() { return data[i]; },
        async reconcile(local, bytes, common) {
            await stores[i].stage(local, bytes, common);
            return undefined;
        },
        async stage(local, bytes, common) {
            staged.push(common);
            local.pending = await hash(bytes);
        },
        async install(local, bytes) {
            if (data[i].head !== local.head) throw Error('stale');
            writes.push(i);
            return data[i] = { head: await hash(bytes), base: local.base, bytes };
        },
        async confirm(local) {
            confirmations.push(i);
            data[i] = { ...local, base: local.head, pending: undefined, replaces: undefined };
        }
    }));
    function startRound() {
        queue.length = 0;
        return stores.map((host, i) => exchange(i === 0, host,
            permissions.grant('test', String(i), ['announce', 'send', 'receive', 'apply']),
            async (fields, bytes) => {
                sent.push(fields[0]);
                queue.push({ side: 1 - i, fields, bytes });
            }, status => completed.push(status)));
    }
    let peers = startRound();
    async function step() {
        const packet = queue.shift()!;
        await peers[packet.side].receive(packet.fields, packet.bytes);
    }
    async function drain() { while (queue.length) await step(); }
    async function restart() { peers = startRound(); await peers[0].start(); }
    return { data, base, stores, queue, permissions, sent, confirmations, completed, writes, staged,
        start: () => peers[0].start(), restart, drain, step };
}

test('missing final receipt leaves sender unconfirmed and reconnect transfers no duplicate vault', async () => {
    const h = await harness(1, 0);
    await h.start();
    await h.step(); await h.step(); await h.step();
    expect(h.queue[0].fields[0]).toBe('receipt');
    expect(h.confirmations).toEqual([1]);
    expect(h.writes).toEqual([1]);
    await h.restart();
    await h.drain();
    expect(h.confirmations).toEqual([1, 1, 0]);
    expect(h.writes).toEqual([1]);
    expect(h.data[0].base).toBe(h.data[1].head);
});

test('a timed-out round cannot complete a newer one with the same file', async () => {
    const h = await harness();
    await h.start(); await h.step();
    const reply = h.queue[0];
    await h.restart(); await h.step();
    h.queue[0] = reply;
    await expect(h.step()).rejects.toThrow('round');
    expect(h.writes).toEqual([]);
    expect(h.confirmations).toEqual([]);
});

for (const [label, corrupt] of [
    ['missing bytes', (p: { bytes?: ArrayBuffer }) => { delete p.bytes; }],
    ['empty payload', (p: { bytes?: ArrayBuffer }) => { p.bytes = new ArrayBuffer(0); }],
    ['mismatched hash', (p: { bytes?: ArrayBuffer }) => { p.bytes = Uint8Array.of(99).buffer; }]
] as const) test(label + ' aborts the round before any write', async () => {
    const h = await harness();
    await h.start(); await h.step();
    corrupt(h.queue[0]);
    await expect(h.step()).rejects.toThrow();
    expect(h.writes).toEqual([]);
    expect(h.sent).not.toContain('receipt');
});

test('wrong target head fails without touching the file', async () => {
    const h = await harness(1, 0);
    await h.start(); await h.step(); await h.step();
    h.queue[0].fields[4] = nonce();
    await expect(h.step()).rejects.toThrow();
    expect(h.writes).toEqual([]);
    expect(h.confirmations).toEqual([]);
});

test('a new edit while awaiting a snapshot cannot be replaced by the old round', async () => {
    const h = await harness(1, 0);
    await h.start(); await h.step(); await h.step();
    const edit = h.data[1] = await snapshot(2, h.base);
    await expect(h.step()).rejects.toThrow('stale');
    expect(h.data[1]).toBe(edit);
    expect(h.writes).toEqual([]);
    expect(h.confirmations).toEqual([]);
});

test('revoking during transfer blocks installation and receipts', async () => {
    const h = await harness();
    await h.start(); await h.step();
    h.permissions.revoke('test', '0');
    await expect(h.step()).rejects.toThrow('access denied');
    expect(h.writes).toEqual([]);
    expect(h.completed).toEqual([]);
});

for (const reason of ['quota', 'readback']) test(reason + ' failure cannot advance the baseline', async () => {
    const h = await harness();
    h.stores[0].install = async local => {
        if (reason === 'quota') throw Error('full');
        return { ...local, head: h.data[1].head };
    };
    await h.start();
    await expect(h.drain()).rejects.toThrow();
    expect(h.confirmations).toEqual([]);
    expect(h.completed).toEqual([]);
});

test('revoking while committing suppresses the receipt', async () => {
    const h = await harness(1, 0);
    h.stores[1].confirm = async () => { h.permissions.suspend(); };
    await h.start();
    await expect(h.drain()).rejects.toThrow('access denied');
    expect(h.sent).not.toContain('receipt');
    expect(h.completed).toEqual([]);
});

test('different or missing baselines do not authorize an automatic merge', async () => {
    for (const base of [nonce(), '']) {
        const h = await harness(1, 2);
        h.data[0].base = base;
        await h.start(); await h.drain();
        expect(h.staged).toEqual([false, false]);
        expect(h.writes).toEqual([]);
        expect(h.confirmations).toEqual([]);
    }
});

for (const i of [0, 1]) test('device ' + i + ' resolves once after interrupted review', async () => {
    const h = await harness(1, 2);
    await h.start(); await h.drain();
    expect(h.staged).toEqual([true, true]);
    await h.restart(); await h.drain();
    expect(h.sent.at(-1)).toBe('held');
    expect(h.staged).toHaveLength(2);
    expect(h.writes).toHaveLength(0);
    h.data[i] = { ...await snapshot(3, h.base), replaces: h.data[1 - i].head };
    await h.restart(); await h.drain();
    expect(h.writes).toEqual([1 - i]);
    expect(h.confirmations).toEqual([1, 0]);
    expect(h.data[0].head).toBe(h.data[1].head);
});

test('independent Keep Local choices return to review without overwriting either device', async () => {
    for (const values of [[1, 2], [2, 1]]) {
        const h = await harness(...values);
        h.data[0].base = h.data[1].base = '';
        h.data[0].replaces = h.data[1].head;
        h.data[1].replaces = h.data[0].head;
        await h.start(); await h.drain();
        expect(h.writes).toEqual([]);
        expect(h.confirmations).toEqual([]);
        expect(h.completed).toEqual(['review', 'review']);
        expect(h.staged).toEqual([false, false]);
    }
});

test('a legacy peer cannot claim a final result over competing decisions', async () => {
    const h = await harness(1, 2);
    h.data[0].replaces = h.data[1].head;
    h.data[1].replaces = h.data[0].head;
    await h.start();
    await h.step();
    await h.step();
    expect(h.queue[0].fields[0]).toBe('review');
    h.queue[0].fields[0] = 'result';
    await expect(h.step()).rejects.toThrow('competing resolutions');
    expect(h.writes).toEqual([]);
    expect(h.confirmations).toEqual([]);
});

test('a resolution never replaces a newer edit made by the other device', async () => {
    const h = await harness(1, 2);
    await h.start(); await h.drain();
    h.data[0] = { ...await snapshot(3, h.base), replaces: h.data[1].head };
    h.data[1] = await snapshot(4, h.base);
    await h.restart(); await h.drain();
    expect(h.writes).toHaveLength(0);
    expect(h.confirmations).toHaveLength(0);
    expect(h.completed).toEqual(['review', 'review', 'review', 'review']);
});

test('a held first sync retries only verified equality and still requires a receipt', async () => {
    const h = await harness(1, 2);
    h.data[0].base = h.data[1].base = '';
    await h.start(); await h.drain();
    h.stores[0].equivalent = async () => false;
    await h.restart(); await h.drain();
    expect(h.sent.at(-1)).toBe('held');
    expect(h.writes).toEqual([]);
    expect(h.confirmations).toEqual([]);
    h.stores[0].equivalent = async () => true;
    await h.restart(); await h.step(); await h.step(); await h.step();
    expect(h.confirmations).toEqual([1]);
    await h.drain();
    expect(h.writes).toEqual([1]);
    expect(h.confirmations).toEqual([1, 0]);
    expect(h.data[0].head).toBe(h.data[1].head);
    expect(h.data.some(s => s.pending)).toBe(false);
});

async function round(initial: number[], failCommit = false) {
    const make = async (bytes: ArrayBuffer, base: string): Promise<Snapshot> => ({ bytes, head: await hash(bytes), base });
    const base = await hash(new Uint8Array([0]).buffer);
    const data = await Promise.all(initial.map(n => make(new Uint8Array([n]).buffer, base)));
    const outcomes: string[] = [], confirmed: number[] = [], files: ArrayBuffer[] = [];
    const q: (() => Promise<void>)[] = [];
    const peers = data.map((_, i) => {
        const host: VaultHost = {
            async read() { return data[i]; },
            async reconcile() { return undefined; },
            async install(local, bytes) { return data[i] = await make(bytes, local.base); },
            async stage() {},
            async confirm() {
                if (failCommit) throw Error('commit failed');
                confirmed.push(i);
            }
        };
        return exchange(!i, host, () => {}, async (fields, bytes) => {
            if (bytes) files.push(bytes);
            q.push(() => peers[1 - i].receive(fields, bytes));
        }, result => outcomes.push(result));
    });
    await peers[0].start();
    while (q.length) await q.shift()!();
    return { outcomes, confirmed, files, data };
}
test('same version confirms without bytes, either side can advance, fork needs review, failed commits get no receipt', async () => {
    expect((await round([0, 0])).files).toHaveLength(0);
    for (const values of [[0, 1], [1, 0]]) {
        const { outcomes, confirmed, files, data } = await round(values);
        expect(files).toHaveLength(1);
        expect(data[0].head).toBe(data[1].head);
        expect(outcomes).toEqual(['confirmed', 'confirmed']);
        expect(confirmed).toEqual([1, 0]);
    }
    const conflict = await round([1, 2]);
    expect(conflict.outcomes).toEqual(['review', 'review']);
    expect(conflict.confirmed).toHaveLength(0);
    await expect(round([1, 0], true)).rejects.toThrow();
});
