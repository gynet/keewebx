import { ValueType } from '../../db/lib/utils/var-dictionary';
import { argon2 } from '../../db/test/test-support/argon2';
import { test, expect } from 'bun:test';
import { CryptoEngine, Kdbx, Credentials, ProtectedValue } from 'kdbxweb';
import { mergePlan } from '../../vault/src/comp/app/vault-merge';
import { Permissions } from '../../vault/src/comp/device-sync/permissions';
import { generateIdentity, identity, hash, nonce } from '../../vault/src/comp/device-sync/identity';
import { connect, Session } from '../../vault/src/comp/device-sync/session';
import { exchange, Snapshot, VaultHost } from '../../vault/src/comp/device-sync/exchange';
import { ChannelEvents, PairTransport, validateNetwork } from '../../vault/src/comp/device-sync/transport';

async function fixture() {
    const credentials = new Credentials(ProtectedValue.fromString('test'));
    const db = Kdbx.create(credentials, 'test');
    CryptoEngine.setArgon2Impl(argon2);
    for (const name of ['one', 'two']) {
        const entry = db.createEntry(db.getDefaultGroup());
        entry.fields.set('Title', name);
        entry.times.lastModTime = new Date(100000);
    }
    const open = (bytes: ArrayBuffer) => Kdbx.load(bytes.slice(0), credentials);
    const bytes = await db.save();
    const [base, a, b] = await Promise.all([open(bytes), open(bytes), open(bytes)]);
    function edit(db: Kdbx, index: number, field: string, value: string, time = 200000) {
        const entry = db.getDefaultGroup().entries[index];
        entry.pushHistory();
        entry.fields.set(field, ProtectedValue.fromString(value));
        entry.times.lastModTime = new Date(time);
    }
    return { base, a, b, open, edit };
}

test('disjoint KDBX changes survive merge, serialization and reopening', async () => {
    const { base, a, b, open, edit } = await fixture();
    edit(a, 0, 'Password', 'a');
    edit(b, 1, 'Notes', 'b');
    const saved = await open(await a.save());
    const verify = mergePlan(base, saved, await open(await b.save()));
    if (typeof verify !== 'object') throw Error('expected a merge');
    verify.apply();
    const result = await open(await saved.save());
    expect(result.getDefaultGroup().entries[0].history).toHaveLength(1);
    expect(verify.verify(result)).toBe(true);
    expect((result.getDefaultGroup().entries[1].fields.get('Notes') as ProtectedValue).getText()).toBe('b');
});
test('same UUID with disjoint fields keeps both, even when timestamps tie', async () => {
    const { base, a, b, edit, open } = await fixture();
    edit(a, 0, 'Password', 'a');
    edit(b, 0, 'Notes', 'b');
    const left = await open(await a.save());
    const plan = mergePlan(base, left, await open(await b.save()));
    if (typeof plan !== 'object') throw Error('expected merge');
    expect(plan.conflicts).toEqual([]);
    plan.apply();
    const db = await open(await left.save());
    expect(plan.verify(db)).toBe(true);
    const fields = db.getDefaultGroup().entries[0].fields;
    expect((fields.get('Password') as ProtectedValue).getText()).toBe('a');
    expect((fields.get('Notes') as ProtectedValue).getText()).toBe('b');
});
test('only overlapping fields need a decision and delete vs edit never overwrites', async () => {
    const { base, a, b, edit, open } = await fixture();
    edit(a, 0, 'Password', 'a');
    edit(b, 0, 'Password', 'b');
    edit(b, 1, 'Notes', 'separate');
    const plan = mergePlan(base, a, b);
    if (typeof plan !== 'object') throw Error('expected a field conflict');
    expect(plan.conflicts.map(c => c.field)).toEqual(['Password']);
    expect(() => plan.apply()).toThrow();
    const left = await open(await a.save());
    const decision = mergePlan(base, left, await open(await b.save()), ['remote']);
    if (typeof decision !== 'object') throw Error('expected a field conflict');
    decision.apply();
    const result = await open(await left.save());
    expect(decision.verify(result)).toBe(true);
    expect((result.getDefaultGroup().entries[0].fields.get('Password') as ProtectedValue).getText()).toBe('b');
    expect((result.getDefaultGroup().entries[1].fields.get('Notes') as ProtectedValue).getText()).toBe('separate');
    b.move(b.getDefaultGroup().entries[0], null);
    expect(mergePlan(base, a, b)).toBe('review');
    expect(mergePlan(undefined, a, b)).toBe('review');
});
test('a clock tie against the base must not discard a disjoint new value', async () => {
    const { base, a, b, edit } = await fixture();
    edit(a, 0, 'Notes', 'new');
    edit(b, 1, 'Password', 'other', 100000);
    const verify = mergePlan(base, a, b);
    if (typeof verify !== 'object') throw Error('expected a merge');
    verify.apply();
    expect(verify.verify(a)).toBe(false);
});
test('revocation is scoped and old capabilities cannot revive', () => {
    const permissions = new Permissions();
    const a = permissions.grant('v', 'a', ['send']);
    const b = permissions.grant('v', 'b', ['receive']);
    expect(() => a('apply')).toThrow();
    permissions.revoke('v', 'a');
    permissions.grant('v', 'a', ['send']);
    expect(() => a('send')).toThrow();
    b('receive');
    permissions.suspend();
    expect(() => b('receive')).toThrow();
});
test('public signalling requires explicit secure relays, STUN can be disabled', () => {
    expect(validateNetwork({ relays: ['wss://example.org'], stun: [] }).stun).toEqual([]);
    for (const relay of ['', 'ws://example.org', 'wss://a@example.org', 'wss://example.org?token=foo'])
        expect(() => validateNetwork({ relays: [relay], stun: [] })).toThrow();
    expect(() => validateNetwork({ relays: [], stun: [] })).toThrow();
    expect(() => validateNetwork({ relays: ['wss://example.org'], stun: ['turn:example.org'] })).toThrow();
});

// A second adapter with an explicitly driven ordered delivery queue. No WebRTC or SDK.
async function channels(tamper = false) {
    const keys = await Promise.all([generateIdentity().then(identity), generateIdentity().then(identity)]);
    const route = { room: nonce(), secret: nonce(), relays: [], stun: [] };
    const ends: ChannelEvents[] = [];
    const pending: (() => Promise<void>)[] = [];
    const transport: PairTransport = {
        open(_, events) {
            const i = ends.push(events) - 1;
            return {
                async send(frame, bytes) { pending.push(() => ends[1 - i].message(frame, bytes)); },
                async close() { events.closed(); }
            };
        }
    };
    const delivered: string[][] = [];
    const sessions: Session[] = keys.map((me, i) => connect(transport, route, me, 'v', keys[1 - i].publicKey, {
        check() {}, async ready() {}, closed() {},
        async message(fields) { delivered.push(fields); }
    }));
    const a = nonce(), b = nonce();
    await ends[0].connected(a, b);
    await ends[1].connected(b, tamper ? nonce() : a);
    while (pending.length) await pending.shift()!();
    return { sessions, pending, delivered };
}
test('mutual proof binds the actual channel and signed messages cannot be replayed', async () => {
    await expect(channels(true)).rejects.toThrow();
    const { sessions, pending, delivered } = await channels();
    await sessions[0].send(['probe']);
    await pending[0]();
    await expect(pending[0]()).rejects.toThrow();
    expect(delivered).toEqual([['probe']]);
    await sessions[0].close();
    await expect(sessions[0].send(['probe'])).rejects.toThrow();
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

test('merging cannot redirect a changed password or undo a deliberate history deletion', async () => {
    const { base, a, b, edit } = await fixture();
    edit(a, 0, 'Password', 'changed');
    edit(b, 0, 'URL', 'https://changed.example');
    expect(mergePlan(base, a, b)).toBe('review');
    const next = await fixture();
    for (const db of [next.base, next.a, next.b]) next.edit(db, 0, 'Notes', 'original');
    next.edit(next.a, 0, 'Password', 'private');
    next.edit(next.b, 0, 'Notes', 'edit');
    next.a.getDefaultGroup().entries[0].history.shift();
    expect(mergePlan(next.base, next.a, next.b)).toBe('review');
});

test('rotating KDBX salts is harmless but a change in file protection cannot be silently merged', async () => {
    const { base, a, b, open } = await fixture();
    const saved = await open(await a.save());
    expect(mergePlan(base, saved, b)).toBe('equal');
    b.header.kdfParameters!.set('P', ValueType.UInt32, 2);
    expect(mergePlan(base, saved, b)).toBe('review');
});
test('a second vault with the same name cannot become the common base or the remote file', async () => {
    const { base, a, b } = await fixture();
    const other = await fixture();
    expect(() => mergePlan(other.base, a, b)).toThrow('wrong vault');
    expect(() => mergePlan(base, a, other.b)).toThrow('wrong vault');
    b.getDefaultGroup().entries.push(b.getDefaultGroup().entries[0]);
    expect(() => mergePlan(base, a, b)).toThrow('duplicate UUID');
});
test('a removed field stays removed after review and an unrelated protected field survives', async () => {
    const { base, a, b, open, edit } = await fixture();
    const field = 'Private note';
    for (const db of [base, a, b]) edit(db, 0, field, 'before');
    edit(a, 0, 'Notes', 'independent', 300000);
    a.getDefaultGroup().entries[0].fields.delete(field);
    edit(b, 0, field, 'changed', 300000);
    const left = await open(await a.save());
    const decision = mergePlan(await open(await base.save()), left, await open(await b.save()), ['local']);
    if (typeof decision !== 'object') throw Error('expected field review');
    expect(decision.conflicts.map(c => c.field)).toEqual([field]);
    expect(decision.conflicts[0].local).toBeUndefined();
    decision.apply();
    const db = await open(await left.save());
    expect(decision.verify(db)).toBe(true);
    const entry = db.getDefaultGroup().entries[0];
    expect(entry.fields.has(field)).toBe(false);
    expect((entry.fields.get('Notes') as ProtectedValue).getText()).toBe('independent');
});
test('every conflicting field requires an explicit choice, in deterministic order', async () => {
    const { base, a, b, edit } = await fixture();
    for (const field of ['Password', 'Notes']) {
        edit(a, 0, field, 'a');
        edit(b, 0, field, 'b');
    }
    const plan = mergePlan(base, a, b, ['local']);
    if (typeof plan !== 'object') throw Error('expected field review');
    expect(plan.conflicts.map(c => c.field)).toEqual(['Notes', 'Password']);
    expect(() => plan.apply()).toThrow('unresolved fields');
});
test('moving an entry during an edit cannot be mistaken for a simple field conflict', async () => {
    const { base, a, b, edit } = await fixture();
    const group = a.createGroup(a.getDefaultGroup(), 'Archive');
    a.move(a.getDefaultGroup().entries[0], group);
    edit(b, 0, 'Notes', 'note');
    expect(mergePlan(base, a, b)).toBe('review');
});
