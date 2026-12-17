import { ValueType } from '../../db/lib/utils/var-dictionary';
import { argon2 } from '../../db/test/test-support/argon2';
import { test, expect } from 'bun:test';
import { CryptoEngine, Kdbx, KdbxBinaries, Credentials, ProtectedValue } from 'kdbxweb';
import { mergePlan } from '../src/comp/app/vault-merge';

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

for (const minor of [0, 1]) test('moving a parent to trash conflicts with nested edits in KDBX 4.' + minor, async () => {
    const { base, open } = await fixture();
    base.header.versionMinor = minor;
    const group = base.createGroup(base.getDefaultGroup(), 'Folder');
    const nested = base.createGroup(group, 'Nested');
    const account = base.createEntry(nested);
    account.fields.set('Password', ProtectedValue.fromString('old'));
    const bytes = await base.save();
    const [ancestor, moved, edited] = await Promise.all([open(bytes), open(bytes), open(bytes)]);
    moved.remove(moved.getGroup(group.uuid)!);
    edited.getGroup(nested.uuid)!.entries[0].fields.set('Password', ProtectedValue.fromString('changed'));
    const left = await open(await moved.save()), right = await open(await edited.save());
    expect(mergePlan(ancestor, left, right)).toBe('review');
    expect(mergePlan(ancestor, right, left)).toBe('review');
});

for (const minor of [0, 1]) {
    for (const protectedBytes of [false, true]) {
        const kind = protectedBytes ? 'protected' : 'plain';
        test(`a disjoint edit preserves ${kind} attachments in current and historical KDBX 4.${minor} entries`, async () => {
            const { base, open, edit } = await fixture();
            base.header.versionMinor = minor;
            const name = 'proof.bin';
            async function attach(db: Kdbx, version: number) {
                const bytes = Uint8Array.of(0, version, 255).buffer;
                const binary = await db.createBinary(protectedBytes ? ProtectedValue.fromBinary(bytes) : bytes);
                db.getDefaultGroup().entries[0].binaries.set(name, binary);
            }
            await attach(base, 1);
            const original = await base.save();
            const [notes, replaced] = await Promise.all([open(original), open(original)]);
            edit(notes, 1, 'Notes', 'updated');
            const entry = replaced.getDefaultGroup().entries[0];
            entry.pushHistory();
            await attach(replaced, 2);
            entry.times.lastModTime = new Date(300000);
            const left = await notes.save(), right = await replaced.save();
            for (const [a, b] of [[left, right], [right, left]]) {
                const here = await open(a);
                const plan = mergePlan(await open(original), here, await open(b));
                if (typeof plan === 'string') throw Error('expected a merge');
                expect(plan.conflicts).toEqual([]);
                plan.apply();
                const result = await open(await here.save());
                const [changed, other] = result.getDefaultGroup().entries;
                expect((other.fields.get('Notes') as ProtectedValue).getText()).toBe('updated');
                expect(changed.history).toHaveLength(1);
                for (const [record, version] of [[changed, 2], [changed.history[0], 1]] as const) {
                    const binary = record.binaries.get(name);
                    if (!KdbxBinaries.isKdbxBinaryWithHash(binary)) throw Error('missing attachment');
                    const value = binary.value;
                    expect(value instanceof ProtectedValue).toBe(protectedBytes);
                    const bytes = value instanceof ProtectedValue ? value.getBinary() : new Uint8Array(value);
                    expect([...bytes]).toEqual([0, version, 255]);
                }
                expect(plan.verify(result)).toBe(true);
                result.getDefaultGroup().entries[0].history[0].binaries.clear();
                expect(plan.verify(result)).toBe(false);
            }
        });
    }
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
