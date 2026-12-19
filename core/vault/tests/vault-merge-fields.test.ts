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
    expect(verify.verify(a)).toBe(true);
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

test('field review distinguishes entries with the same title and keeps choices in plan order', async () => {
    const { base, a, b } = await fixture();
    for (const db of [base, a, b]) {
        for (const entry of db.getDefaultGroup().entries) entry.fields.set('Title', 'Same');
    }
    for (const [db, value] of [[a, 'local'], [b, 'remote']] as const) {
        for (const entry of db.getDefaultGroup().entries) {
            entry.pushHistory();
            entry.fields.set('Notes', value);
            entry.fields.set('Color', value);
            entry.times.lastModTime = new Date(200000);
        }
    }
    const plan = mergePlan(base, a, b, ['remote', 'local', 'local', 'remote']);
    if (typeof plan === 'string') throw Error('expected a merge');
    const entries = a.getDefaultGroup().entries;
    expect(plan.conflicts.map(({ entryId, field }) => [entryId, field])).toEqual(
        entries.flatMap(entry => ['Color', 'Notes'].map(field => [entry.uuid.id, field]))
    );
    plan.apply();
    expect(a.getDefaultGroup().entries.map(entry => [entry.fields.get('Color'), entry.fields.get('Notes')]))
        .toEqual([['remote', 'local'], ['local', 'remote']]);
});

test('sparse choices cannot silently select the local field', async () => {
    const { base, a, b, edit } = await fixture();
    edit(a, 0, 'Notes', 'left');
    edit(b, 0, 'Notes', 'right');
    const plan = mergePlan(base, a, b, new Array<'local' | 'remote'>(1));
    if (typeof plan !== 'object') throw Error('expected field review');
    expect(() => plan.apply()).toThrow('unresolved fields');
});

test('late choices cannot complete an earlier preview and a decision applies only once', async () => {
    const { base, a, b, edit } = await fixture();
    edit(a, 0, 'Notes', 'left');
    edit(b, 0, 'Notes', 'right');
    const choices: ('local' | 'remote')[] = [];
    const preview = mergePlan(base, a, b, choices);
    if (typeof preview !== 'object') throw Error('expected field review');
    choices.push('remote');
    expect(() => preview.apply()).toThrow('unresolved fields');
    const decision = mergePlan(base, a, b, choices);
    if (typeof decision !== 'object') throw Error('expected field review');
    decision.apply();
    const notes = a.getDefaultGroup().entries[0].fields.get('Notes') as ProtectedValue;
    expect(notes.getText()).toBe('right');
    expect(() => decision.apply()).toThrow('merge already applied');
});

for (const minor of [0, 1]) {
    for (const overlap of [false, true]) {
        const kind = overlap ? 'reviewed' : 'independent';
        test(`same-second ${kind} edits converge in both directions in KDBX 4.${minor}`, async () => {
            const { base, open } = await fixture();
            base.header.versionMinor = minor;
            const file = await base.createBinary(Uint8Array.of(1, 2, 3).buffer);
            base.getDefaultGroup().entries[0].binaries.set('proof.bin', file);
            const original = await base.save();
            async function branch(field: string, value: string) {
                const db = await open(original);
                const entry = db.getDefaultGroup().entries[0];
                entry.pushHistory();
                entry.fields.set(field, value);
                entry.times.lastModTime = new Date(200000);
                return db.save();
            }
            const left = await branch('Notes', 'first');
            const right = await branch(overlap ? 'Notes' : 'Title', 'second');
            async function merge(a: ArrayBuffer, b: ArrayBuffer, pick: 'local' | 'remote') {
                const here = await open(a);
                const plan = mergePlan(await open(original), here, await open(b), overlap ? [pick] : []);
                if (typeof plan === 'string') throw Error('expected a merge');
                expect(plan.conflicts.map(c => c.field)).toEqual(overlap ? ['Notes'] : []);
                plan.apply();
                const result = await open(await here.save());
                expect(plan.verify(result)).toBe(true);
                const entry = result.getDefaultGroup().entries[0];
                expect(entry.fields.get('Notes')).toBe('first');
                expect(entry.fields.get('Title')).toBe(overlap ? 'one' : 'second');
                expect(entry.history).toHaveLength(3);
                for (const record of [entry, ...entry.history]) {
                    expect(record.binaries.get('proof.bin')).toEqual(file);
                }
                return { result, plan };
            }
            const ab = await merge(left, right, 'local');
            const ba = await merge(right, left, 'remote');
            expect(mergePlan(undefined, ab.result, ba.result)).toBe('equal');
            expect(ab.plan.verify(ba.result)).toBe(true);
            const history = ba.result.getDefaultGroup().entries[0].history;
            history[2] = history[1];
            expect(ab.plan.verify(ba.result)).toBe(false);
        });
    }
}

for (const minor of [0, 1]) {
    test(`merging preserves repeated history and branch metadata in KDBX 4.${minor}`, async () => {
        const { base, open } = await fixture();
        base.header.versionMinor = minor;
        const entry = base.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.pushHistory();
        entry.customData = new Map([['source', { value: 'example' }]]);
        if (minor === 1) entry.previousParentGroup = base.getDefaultGroup().uuid;
        entry.times.lastModTime = new Date(150000);
        const original = await base.save();
        const [ancestor, left, right] = await Promise.all([open(original), open(original), open(original)]);
        const a = left.getDefaultGroup().entries[0];
        const b = right.getDefaultGroup().entries[0];
        a.fields.set('Notes', 'updated');
        b.fields.set('Title', 'renamed');
        a.times.lastModTime = new Date(200000);
        b.times.lastModTime = new Date(300000);
        const removed = b.history.pop()!;
        expect(mergePlan(ancestor, left, right)).toBe('review');
        expect(mergePlan(ancestor, right, left)).toBe('review');
        b.history.push(removed);
        const plan = mergePlan(ancestor, left, right);
        if (typeof plan === 'string') throw Error('expected a merge');
        plan.apply();
        const result = await open(await left.save());
        expect(plan.verify(result)).toBe(true);
        const merged = result.getDefaultGroup().entries[0];
        expect(merged.history.map(h => h.lastModTime)).toEqual([100000, 100000, 200000, 300000]);
        for (const record of [merged, ...merged.history.slice(2)]) {
            expect(record.customData?.get('source')?.value).toBe('example');
            expect(record.previousParentGroup).toEqual(entry.previousParentGroup);
        }
    });
}

for (const minor of [0, 1]) {
    test(`one-sided edits tied with the base survive either merge direction in KDBX 4.${minor}`, async () => {
        const { base, open } = await fixture();
        base.header.versionMinor = minor;
        const original = await base.save();
        const [left, right] = await Promise.all([open(original), open(original)]);
        const first = left.getDefaultGroup().entries[0];
        const second = right.getDefaultGroup().entries[1];
        first.pushHistory();
        first.fields.set('Title', 'renamed');
        second.pushHistory();
        second.fields.delete('Title');
        const a = await left.save(), b = await right.save();
        for (const [local, remote] of [[a, b], [b, a]]) {
            const here = await open(local);
            const plan = mergePlan(await open(original), here, await open(remote));
            if (typeof plan === 'string') throw Error('expected a merge');
            expect(plan.conflicts).toEqual([]);
            plan.apply();
            const result = await open(await here.save());
            const [renamed, removed] = result.getDefaultGroup().entries;
            expect(renamed.fields.get('Title')).toBe('renamed');
            expect(removed.fields.has('Title')).toBe(false);
            expect(renamed.history.map(h => h.fields.get('Title'))).toEqual(['one']);
            expect(removed.history.map(h => h.fields.get('Title'))).toEqual(['two']);
            expect(plan.verify(result)).toBe(true);
            expect(mergePlan(await open(original), result, await open(await result.save()))).toBe('equal');
        }
    });
}

for (const minor of [0, 1]) {
    for (const operation of ['move', 'delete', 'rename group', 'same value'] as const) {
        test(`${operation} converges with independent edits after reopening KDBX 4.${minor}`, async () => {
            const { base, open } = await fixture();
            base.header.versionMinor = minor;
            const root = base.getDefaultGroup();
            const folder = base.createGroup(root, 'Folder');
            folder.times.lastModTime = new Date(100000);
            root.entries[0].times.locationChanged = new Date(100000);
            const original = await base.save();
            const [left, right] = await Promise.all([open(original), open(original)]);
            const first = left.getDefaultGroup().entries[0];
            const group = left.getGroup(folder.uuid)!;
            if (operation === 'move') {
                left.move(first, group);
                first.times.locationChanged = new Date(200000);
            } else if (operation === 'delete') {
                left.move(first, null);
            } else if (operation === 'rename group') {
                group.name = 'Renamed';
                group.times.lastModTime = new Date(200000);
            } else {
                for (const [db, time] of [[left, 200000], [right, 300000]] as const) {
                    const entry = db.getDefaultGroup().entries[0];
                    entry.pushHistory();
                    entry.fields.set('Notes', 'same');
                    entry.times.lastModTime = new Date(time);
                }
            }
            const second = right.getDefaultGroup().entries[1];
            second.fields.set('Notes', 'independent');
            second.times.lastModTime = new Date(400000);
            const a = await left.save(), b = await right.save();
            async function merge(local: ArrayBuffer, remote: ArrayBuffer) {
                const here = await open(local);
                const plan = mergePlan(await open(original), here, await open(remote));
                if (typeof plan === 'string') throw Error('expected a merge');
                expect(plan.conflicts).toEqual([]);
                plan.apply();
                const result = await open(await here.save());
                const destination = result.getGroup(folder.uuid)!;
                expect(destination.name).toBe(operation === 'rename group' ? 'Renamed' : 'Folder');
                const entries = result.getDefaultGroup().entries;
                expect(entries.find(e => e.uuid.equals(second.uuid))?.fields.get('Notes')).toBe('independent');
                const current = entries.find(e => e.uuid.equals(first.uuid));
                if (operation === 'move' || operation === 'delete') expect(current).toBeUndefined();
                if (operation === 'move') {
                    expect(destination.entries.map(e => e.uuid.id)).toEqual([first.uuid.id]);
                    expect(destination.entries[0].locationChanged).toBe(200000);
                    expect(destination.entries[0].previousParentGroup?.id).toBe(minor ? root.uuid.id : undefined);
                }
                if (operation === 'delete') expect(result.deletedObjects.some(d => d.uuid?.equals(first.uuid))).toBe(true);
                if (operation === 'same value') expect(current?.fields.get('Notes')).toBe('same');
                expect(plan.verify(result)).toBe(true);
                return result;
            }
            expect(mergePlan(undefined, await merge(a, b), await merge(b, a))).toBe('equal');
        });
    }
}

for (const minor of [0, 1]) {
    test(`moving a group preserves its subtree and move metadata in KDBX 4.${minor}`, async () => {
        const { base, open } = await fixture();
        base.header.versionMinor = minor;
        const root = base.getDefaultGroup();
        const folder = base.createGroup(root, 'Folder');
        const destination = base.createGroup(root, 'Destination');
        folder.times.locationChanged = new Date(100000);
        const nested = base.createEntry(folder);
        nested.fields.set('Notes', 'unchanged');
        const original = await base.save();
        const [left, right] = await Promise.all([open(original), open(original)]);
        const moved = left.getGroup(folder.uuid)!;
        left.move(moved, left.getGroup(destination.uuid)!);
        moved.times.locationChanged = new Date(200000);
        const entry = right.getDefaultGroup().entries[0];
        entry.fields.set('Notes', 'independent');
        entry.times.lastModTime = new Date(300000);
        const a = await left.save(), b = await right.save();
        for (const [local, remote] of [[a, b], [b, a]]) {
            const here = await open(local);
            const plan = mergePlan(await open(original), here, await open(remote));
            if (typeof plan === 'string') throw Error('expected a merge');
            plan.apply();
            const result = await open(await here.save());
            const group = result.getGroup(folder.uuid)!;
            expect(group.parentGroup?.uuid.id).toBe(destination.uuid.id);
            expect(group.locationChanged).toBe(200000);
            expect(group.previousParentGroup?.id).toBe(minor ? root.uuid.id : undefined);
            expect(group.entries.map(e => e.uuid.id)).toEqual([nested.uuid.id]);
            expect(group.entries[0].fields.get('Notes')).toBe('unchanged');
            expect(result.getDefaultGroup().entries[0].fields.get('Notes')).toBe('independent');
            expect(plan.verify(result)).toBe(true);
        }
    });
}

for (const minor of [0, 1]) {
    for (const time of [90000, 100000, 200000]) {
        test(`one-sided attachment and metadata changes at ${time} survive either direction in KDBX 4.${minor}`, async () => {
            const { base, open } = await fixture();
            base.header.versionMinor = minor;
            const folder = base.createGroup(base.getDefaultGroup(), 'Folder');
            folder.times.lastModTime = new Date(100000);
            const original = await base.save();
            const [left, right] = await Promise.all([open(original), open(original)]);
            const group = left.getGroup(folder.uuid)!;
            group.customData = new Map([['label', { value: 'folder' }]]);
            if (minor) group.tags = ['renamed'];
            group.times.lastModTime = new Date(time);
            const entry = left.getDefaultGroup().entries[0];
            entry.pushHistory();
            entry.customData = new Map([['label', { value: 'entry' }]]);
            const file = await left.createBinary(Uint8Array.of(4, 5, 6).buffer);
            entry.binaries.set('proof.bin', file);
            entry.times.lastModTime = new Date(time);
            const added = left.createEntry(group);
            added.customData = new Map([['label', { value: 'new' }]]);
            const other = right.getDefaultGroup().entries[1];
            other.fields.set('Notes', 'independent');
            other.times.lastModTime = new Date(300000);
            const a = await left.save(), b = await right.save();
            for (const [local, remote] of [[a, b], [b, a]]) {
                const here = await open(local);
                const plan = mergePlan(await open(original), here, await open(remote));
                if (typeof plan === 'string') throw Error('expected a merge');
                plan.apply();
                const result = await open(await here.save());
                const [changed, independent] = result.getDefaultGroup().entries;
                expect(independent.fields.get('Notes')).toBe('independent');
                expect(changed.binaries.get('proof.bin')).toEqual(file);
                expect(changed.customData?.get('label')?.value).toBe('entry');
                expect(changed.history).toHaveLength(1);
                expect(changed.history[0].binaries.size).toBe(0);
                const restored = result.getGroup(folder.uuid)!;
                expect(restored.customData?.get('label')?.value).toBe('folder');
                expect(restored.tags).toEqual(group.tags);
                expect(restored.entries[0].customData?.get('label')?.value).toBe('new');
                expect(plan.verify(result)).toBe(true);
            }
        });
    }
}

for (const operation of ['trash', 'delete'] as const) {
    test(`a new child of a group concurrently sent to ${operation} needs review in either direction`, async () => {
        const { base, open } = await fixture();
        const parent = base.createGroup(base.getDefaultGroup(), 'Parent');
        const folder = base.createGroup(parent, 'Nested');
        const original = await base.save();
        const [left, right] = await Promise.all([open(original), open(original)]);
        const removed = left.getGroup(parent.uuid)!;
        if (operation === 'trash') left.remove(removed);
        else left.move(removed, null);
        right.createEntry(right.getGroup(folder.uuid)!).fields.set('Notes', 'new item');
        const a = await left.save(), b = await right.save();
        for (const [local, remote] of [[a, b], [b, a]]) {
            expect(mergePlan(await open(original), await open(local), await open(remote))).toBe('review');
        }
    });
}

for (const minor of [0, 1]) {
    test(`deleting and replacing the same attachment requires review in KDBX 4.${minor}`, async () => {
        const { base, open } = await fixture();
        base.header.versionMinor = minor;
        const name = 'proof.bin';
        const original = await base.createBinary(Uint8Array.of(1).buffer);
        base.getDefaultGroup().entries[0].binaries.set(name, original);
        const bytes = await base.save();
        const [left, right] = await Promise.all([open(bytes), open(bytes)]);
        left.getDefaultGroup().entries[0].binaries.delete(name);
        const next = await right.createBinary(Uint8Array.of(2).buffer);
        right.getDefaultGroup().entries[0].binaries.set(name, next);
        const a = await left.save(), b = await right.save();
        for (const [local, remote] of [[a, b], [b, a]]) {
            expect(mergePlan(await open(bytes), await open(local), await open(remote))).toBe('review');
        }
    });
}

for (const minor of [0, 1]) {
    test(`independent attachment edits retain both histories and converge in KDBX 4.${minor}`, async () => {
        const { base, open } = await fixture();
        base.header.versionMinor = minor;
        const files = base.getDefaultGroup().entries[0].binaries;
        const old = await base.createBinary(Uint8Array.of(1).buffer);
        files.set('remove.bin', old);
        files.set('replace.bin', old);
        const original = await base.save();
        const [left, right] = await Promise.all([open(original), open(original)]);
        const a = left.getDefaultGroup().entries[0], b = right.getDefaultGroup().entries[0];
        for (const entry of [a, b]) {
            entry.pushHistory();
            entry.times.lastModTime = new Date(200000);
        }
        const next = await right.createBinary(Uint8Array.of(2).buffer);
        a.binaries.delete('remove.bin');
        b.binaries.set('replace.bin', next);
        a.binaries.set('both.bin', await left.createBinary(Uint8Array.of(3).buffer));
        const shared = await right.createBinary(Uint8Array.of(3).buffer);
        b.binaries.set('both.bin', shared);
        const x = await left.save(), y = await right.save();
        async function merge(local: ArrayBuffer, remote: ArrayBuffer) {
            const here = await open(local);
            const plan = mergePlan(await open(original), here, await open(remote));
            if (typeof plan === 'string') throw Error('expected a merge');
            expect(plan.conflicts).toEqual([]);
            plan.apply();
            const result = await open(await here.save());
            const item = result.getDefaultGroup().entries[0];
            expect(item.binaries.size).toBe(2);
            expect(item.binaries.get('replace.bin')).toEqual(next);
            expect(item.binaries.get('both.bin')).toEqual(shared);
            expect(item.history).toHaveLength(3);
            expect(item.history[0].binaries.get('remove.bin')).toEqual(old);
            expect(item.history[0].binaries.get('replace.bin')).toEqual(old);
            expect(plan.verify(result)).toBe(true);
            return result;
        }
        expect(mergePlan(undefined, await merge(x, y), await merge(y, x))).toBe('equal');
        b.binaries.set('both.bin', next);
        expect(mergePlan(await open(original), await open(x), await open(await right.save()))).toBe('review');
    });
}

for (const minor of [0, 1]) {
    for (const time of [90000, 100000]) {
        test(`one-sided group and entry moves at ${time} survive both directions in KDBX 4.${minor}`, async () => {
            const { base, open } = await fixture();
            base.header.versionMinor = minor;
            const root = base.getDefaultGroup();
            const folder = base.createGroup(root, 'Folder');
            const destination = base.createGroup(root, 'Destination');
            const nested = base.createEntry(folder);
            const first = root.entries[0];
            first.times.locationChanged = new Date(100000);
            folder.times.locationChanged = new Date(100000);
            const bytes = await base.save();
            const [left, right] = await Promise.all([open(bytes), open(bytes)]);
            const moved = left.getGroup(folder.uuid)!;
            const movedEntry = left.getDefaultGroup().entries[0];
            const target = left.getGroup(destination.uuid)!;
            left.move(moved, target);
            left.move(movedEntry, target);
            moved.times.locationChanged = new Date(time);
            movedEntry.times.locationChanged = new Date(time);
            right.getDefaultGroup().entries[1].fields.set('Notes', 'independent');
            const a = await left.save(), b = await right.save();
            for (const [local, remote] of [[a, b], [b, a]]) {
                const here = await open(local);
                const plan = mergePlan(await open(bytes), here, await open(remote));
                if (typeof plan === 'string') throw Error('expected a merge');
                plan.apply();
                const result = await open(await here.save());
                const group = result.getGroup(destination.uuid)!;
                expect(group.groups.map(child => child.uuid.id)).toEqual([folder.uuid.id]);
                expect(group.entries.map(entry => entry.uuid.id)).toEqual([first.uuid.id]);
                expect(group.groups[0].entries.map(entry => entry.uuid.id)).toEqual([nested.uuid.id]);
                for (const child of [group.groups[0], group.entries[0]]) {
                    expect(child.locationChanged).toBe(time);
                    expect(child.previousParentGroup?.id).toBe(minor ? root.uuid.id : undefined);
                }
                expect(result.getDefaultGroup().entries.map(e => e.fields.get('Notes'))).toEqual(['independent']);
                expect(plan.verify(result)).toBe(true);
            }
        });
    }
}

test('opposing moves that would place each group inside the other require review', async () => {
    const { base, open } = await fixture();
    const root = base.getDefaultGroup();
    const first = base.createGroup(root, 'First');
    const second = base.createGroup(root, 'Second');
    const bytes = await base.save();
    const [left, right] = await Promise.all([open(bytes), open(bytes)]);
    left.move(left.getGroup(first.uuid)!, left.getGroup(second.uuid)!);
    right.move(right.getGroup(second.uuid)!, right.getGroup(first.uuid)!);
    expect(mergePlan(await open(bytes), left, right)).toBe('review');
    expect(mergePlan(await open(bytes), right, left)).toBe('review');
});

test('a one-sided reversal of nested folders on tied clocks restores the outer folder first', async () => {
    const { base, open } = await fixture();
    const outer = base.createGroup(base.getDefaultGroup(), 'Outer');
    const inner = base.createGroup(outer, 'Inner');
    outer.times.locationChanged = new Date(100000);
    inner.times.locationChanged = new Date(100000);
    const bytes = await base.save();
    const [left, right] = await Promise.all([open(bytes), open(bytes)]);
    const parent = right.getGroup(inner.uuid)!;
    const child = right.getGroup(outer.uuid)!;
    right.move(parent, right.getDefaultGroup());
    right.move(child, parent);
    parent.times.locationChanged = new Date(100000);
    child.times.locationChanged = new Date(100000);
    left.getDefaultGroup().entries[0].fields.set('Notes', 'independent');
    const plan = mergePlan(await open(bytes), left, await open(await right.save()));
    if (typeof plan === 'string') throw Error('expected a merge');
    plan.apply();
    const result = await open(await left.save());
    expect(result.getGroup(outer.uuid)?.parentGroup?.uuid.id).toBe(inner.uuid.id);
    expect(result.getGroup(inner.uuid)?.parentGroup?.uuid.id).toBe(result.getDefaultGroup().uuid.id);
    expect(plan.verify(result)).toBe(true);
});

async function multilineNotes(minor: number, notes = 'alpha\nbeta\ngamma') {
    const { base, open } = await fixture();
    base.header.versionMinor = minor;
    base.getDefaultGroup().entries[0].fields.set('Notes', notes);
    const original = await base.save();
    async function branch(notes: string, title?: string) {
        const db = await open(original);
        const entry = db.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.fields.set('Notes', notes);
        if (title !== undefined) entry.fields.set('Title', title);
        entry.times.lastModTime = new Date(200000);
        return db.save();
    }
    return { original, open, branch };
}

const historyCases = ['late edit', 'exact limit', 'line review'] as const;

async function cappedNotes(minor: number, scenario: typeof historyCases[number] = 'late edit') {
    const { base, open } = await fixture();
    base.header.versionMinor = minor;
    base.meta.historyMaxItems = 6;
    const entry = (db: Kdbx) => db.getDefaultGroup().entries[0];
    function edit(db: Kdbx, notes: string, time: number) {
        entry(db).pushHistory();
        entry(db).fields.set('Notes', notes);
        entry(db).times.lastModTime = new Date(time);
    }
    entry(base).fields.set('Notes', 'oldest');
    for (const [i, text] of ['old A', 'old B', 'draft A', 'draft B', 'a\nb'].entries()) {
        edit(base, text, 101000 + i * 1000);
    }
    const original = await base.save();
    const left = await open(original), right = await open(original);
    if (scenario !== 'exact limit') edit(left, 'first\nb', 106000);
    edit(left, 'A\nb', 107000);
    edit(right, scenario === 'line review' ? 'other\nB' : 'a\nB', 107000);
    return { original, left, right, entry, edit, open };
}

for (const minor of [0, 1]) {
    test.each([...historyCases])(`a full Notes history retains both edits after %s in KDBX 4.${minor}`, async scenario => {
        const { original, left, right, entry, open } = await cappedNotes(minor, scenario);
        const review = scenario === 'line review';
        left.cleanup({ historyRules: true });
        const base = await open(original), a = await left.save(), b = await right.save();
        async function merge(local: ArrayBuffer, remote: ArrayBuffer, keep: 'local' | 'remote') {
            const here = await open(local);
            const plan = mergePlan(base, here, await open(remote), review ? [keep] : []);
            if (typeof plan === 'string') throw Error('expected a late Notes merge');
            expect(plan.conflicts.map(c => [c.field, c.line])).toEqual(review ? [['Notes', 1]] : []);
            plan.apply();
            expect(entry(here).history).toHaveLength(6);
            here.cleanup({ historyRules: true });
            const result = await open(await here.save());
            expect(plan.verify(result)).toBe(true);
            expect(entry(result).fields.get('Notes')).toBe('A\nB');
            const history = entry(result).history.map(v => v.fields.get('Notes'));
            expect(history).toHaveLength(6);
            expect(history.slice(0, 4)).toEqual(scenario === 'exact limit'
                ? ['old B', 'draft A', 'draft B', 'a\nb']
                : ['draft A', 'draft B', 'a\nb', 'first\nb']);
            expect(history.slice(4).sort()).toEqual(['A\nb', review ? 'other\nB' : 'a\nB']);
            return result;
        }
        const merged = await merge(a, b, 'local');
        expect(mergePlan(undefined, merged, await merge(b, a, 'remote'))).toBe('equal');
        const saved = await merged.save();
        for (const old of [a, b]) {
            for (const side of ['local', 'remote'] as const) {
                const here = await open(side === 'local' ? saved : old);
                const replay = mergePlan(base, here, await open(side === 'local' ? old : saved));
                if (typeof replay === 'string') throw Error('expected a retained branch');
                expect(replay.conflicts).toEqual([]);
                expect(replay.apply()).toBe(side);
                expect(replay.verify(await open(await here.save()))).toBe(true);
            }
        }
    });

    test(`a history limit cannot excuse missing Notes revisions in KDBX 4.${minor}`, async () => {
        const { original, left, right, entry, edit, open } = await cappedNotes(minor);
        const base = await open(original);
        async function review(branch: Kdbx) {
            const a = await open(await branch.save()), b = await open(await right.save());
            expect(mergePlan(base, a, b)).toBe('review');
            expect(mergePlan(base, b, a)).toBe('review');
        }
        const gap = await open(await left.save());
        entry(gap).removeHistory(2);
        await review(gap); // Full, but a middle revision was removed.
        left.cleanup({ historyRules: true });
        const short = await open(await left.save());
        entry(short).removeHistory(0);
        await review(short); // A valid suffix, but below the limit.
        const missingBase = await open(await left.save());
        entry(missingBase).removeHistory(4);
        edit(missingBase, 'later\nb', 108000);
        await review(missingBase);
        right.meta.historyMaxItems = 7;
        await review(left);
    });

    test(`same-second changes to different Notes lines converge without duplicate history in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor);
        const left = await branch('ALPHA\nbeta\ngamma');
        const right = await branch('alpha\nbeta\nGAMMA');
        async function merge(local: ArrayBuffer, remote: ArrayBuffer, reused?: 'local' | 'remote') {
            const here = await open(local);
            const plan = mergePlan(await open(original), here, await open(remote));
            if (typeof plan === 'string') throw Error('expected a Notes merge');
            expect(plan.conflicts).toEqual([]);
            expect(plan.apply()).toBe(reused);
            const result = await open(await here.save());
            expect(plan.verify(result)).toBe(true);
            const entry = result.getDefaultGroup().entries[0];
            expect(entry.fields.get('Notes')).toBe('ALPHA\nbeta\nGAMMA');
            expect(entry.history).toHaveLength(3);
            return result;
        }
        const forward = await merge(left, right);
        const reverse = await merge(right, left);
        expect(mergePlan(undefined, forward, reverse)).toBe('equal');
        const merged = await forward.save();
        for (const old of [left, right]) {
            expect(mergePlan(undefined, reverse, await merge(merged, old, 'local'))).toBe('equal');
            expect(mergePlan(undefined, reverse, await merge(old, merged, 'remote'))).toBe('equal');
        }
    });

    test(`divergent edits to the same Notes line require a choice in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor);
        const left = await open(await branch('alpha\nleft\ngamma'));
        const right = await open(await branch('alpha\nright\ngamma'));
        const plan = mergePlan(await open(original), left, right);
        if (typeof plan === 'string') throw Error('expected a Notes conflict');
        expect(plan.conflicts.map(c => c.field)).toEqual(['Notes']);
        expect(() => plan.apply()).toThrow('unresolved fields');
    });

    test(`mixed Notes lines and Title resolve independently in both directions in KDBX 4.${minor}`, async () => {
        const initial = 'a\nb\nc\nd\ne';
        const first = 'A\nB1\nc\nD1\ne', second = 'a\nB2\nC\nD2\ne';
        const { original, open, branch } = await multilineNotes(minor, initial);
        const left = await branch(first, 'Left'), right = await branch(second, 'Right');
        const ancestor = await open(original);
        async function resolve(reverse: boolean) {
            const local = await open(reverse ? right : left), remote = await open(reverse ? left : right);
            const plan = mergePlan(ancestor, local, remote, reverse
                ? ['remote', 'local', 'remote'] : ['local', 'remote', 'local']);
            if (typeof plan === 'string') throw Error('expected line review');
            expect(plan.conflicts.map(({ field, line, original, local, remote }) =>
                [field, line, original, ...(reverse ? [remote, local] : [local, remote])])).toEqual([
                ['Notes', 2, 'b', 'B1', 'B2'],
                ['Notes', 4, 'd', 'D1', 'D2'],
                ['Title', undefined, 'one', 'Left', 'Right']
            ]);
            plan.apply();
            const result = await open(await local.save());
            expect(plan.verify(result)).toBe(true);
            const entry = result.getDefaultGroup().entries[0];
            expect(entry.fields.get('Title')).toBe('Left');
            expect(entry.fields.get('Notes')).toBe('A\nB1\nC\nD2\ne');
            expect(entry.history.map(v => v.fields.get('Notes')).sort()).toEqual([initial, first, second].sort());
            return result;
        }
        const merged = await resolve(false);
        expect(mergePlan(undefined, merged, await resolve(true))).toBe('equal');

        // A third editor still has the common ancestor and changed only the last line.
        const late = await open(await branch('a\nb\nc\nd\nE'));
        const plan = mergePlan(ancestor, merged, late);
        if (typeof plan === 'string') throw Error('expected independent late edit');
        expect(plan.conflicts).toEqual([]);
        plan.apply();
        const result = await open(await merged.save());
        expect(plan.verify(result)).toBe(true);
        expect(result.getDefaultGroup().entries[0].fields.get('Notes')).toBe('A\nB1\nC\nD2\nE');

        // Retaining a reviewed note does not decide a separate Title conflict.
        const replay = mergePlan(ancestor, result, await open(right), ['remote']);
        if (typeof replay === 'string') throw Error('expected title review');
        expect(replay.conflicts.map(c => c.field)).toEqual(['Title']);
        replay.apply();
        const entry = result.getDefaultGroup().entries[0];
        expect(entry.fields.get('Title')).toBe('Right');
        expect(entry.fields.get('Notes')).toBe('A\nB1\nC\nD2\nE');
    });

    test(`a reviewed Notes branch replays in either direction only with complete history in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor, 'a\nb\nc\nd');
        const base = await open(original);
        const left = await branch('A\nB1\nc\nD1'), right = await branch('a\nB2\nC\nD2');
        const here = await open(left);
        const review = mergePlan(base, here, await open(right), ['local', 'remote']);
        if (typeof review === 'string') throw Error('expected a Notes conflict');
        review.apply();
        const saved = await here.save();
        for (const old of [left, right]) {
            for (const side of ['local', 'remote'] as const) {
                const local = await open(side === 'local' ? saved : old);
                const remote = await open(side === 'local' ? old : saved);
                const plan = mergePlan(base, local, remote);
                if (typeof plan === 'string') throw Error('expected a replay');
                expect(plan.conflicts).toEqual([]);
                expect(plan.apply()).toBe(side);
                expect(plan.verify(await open(await local.save()))).toBe(true);
            }
        }
        const expectReview = (newer: Kdbx, older: Kdbx, lines = [2]) => {
            const plan = mergePlan(base, newer, older);
            if (typeof plan === 'string') throw Error('expected an explicit choice');
            expect(plan.conflicts.map(c => c.line)).toEqual(lines);
            expect(() => plan.apply()).toThrow('unresolved fields');
        };
        const fresh = await open(saved);
        const older = await open(right);
        const entry = older.getDefaultGroup().entries[0];
        const latest = fresh.getDefaultGroup().entries[0];
        // A missing duplicate, missing base, or tied clock is not a proven replay.
        entry.history.push(entry.history[0]);
        expectReview(fresh, older);
        entry.history.length = 0;
        expectReview(fresh, older);
        entry.history.push(latest.history[0]);
        entry.times.lastModTime = latest.times.lastModTime;
        expectReview(fresh, older);
        // The old branch also contains an independent line missing from this result.
        latest.fields.set('Notes', 'A\nB1\nc\nD2');
        expectReview(fresh, await open(right), [2, 3]);
    });

    test.each([
        ['first line', ['open\ngreen\nupdated']],
        ['whole note', ['open\nblue\nnone']],
        ['first line followed by two saves', ['open\ngreen\nupdated', 'open\ngreen\nlater', 'open\nyellow\nlater']],
        ['whole note followed by another save', ['open\nblue\nnone', 'open\nblue\nlater']]
    ] as const)(`replaying a merged branch preserves an explicit Notes revert of the %s in KDBX 4.${minor}`, async (_, edits) => {
        const { original, open, branch } = await multilineNotes(minor, 'open\nblue\nnone');
        const base = await open(original);
        const old = await branch('closed\nblue\nnone');
        const here = await open(old);
        const merge = mergePlan(base, here, await open(await branch('open\ngreen\nnone')));
        if (typeof merge === 'string') throw Error('expected a disjoint Notes merge');
        merge.apply();

        const merged = await open(await here.save());
        const entry = merged.getDefaultGroup().entries[0];
        expect(entry.fields.get('Notes')).toBe('closed\ngreen\nnone');
        let saved = await merged.save();
        for (const [index, text] of edits.entries()) {
            const next = await open(saved);
            const target = next.getDefaultGroup().entries[0];
            target.pushHistory();
            target.fields.set('Notes', text);
            target.times.lastModTime = new Date(300000 + index * 10000);
            saved = await next.save();
        }

        async function replay(local: ArrayBuffer, remote: ArrayBuffer, side: 'local' | 'remote') {
            const target = await open(local);
            const plan = mergePlan(base, target, await open(remote));
            if (typeof plan === 'string') throw Error('expected a replay');
            expect(plan.conflicts).toEqual([]);
            expect(plan.apply()).toBe(side);
            const result = await open(await target.save());
            expect(plan.verify(result)).toBe(true);
            const retained = result.getDefaultGroup().entries[0];
            expect(retained.fields.get('Notes')).toBe(edits.at(-1));
            expect(retained.history).toHaveLength(entry.history.length + edits.length);
        }
        await replay(saved, old, 'local');
        await replay(old, saved, 'remote');
    });

    test(`an ambiguous previous save cannot suppress Notes review in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor, 'a\nb\nc');
        const base = await open(original);
        const old = await branch('A\nB\nc');
        const latest = await open(old);
        const plan = mergePlan(base, latest, await open(await branch('a\nb\nC')));
        if (typeof plan === 'string') throw Error('expected independent lines');
        plan.apply();
        const entry = latest.getDefaultGroup().entries[0];
        entry.pushHistory();
        const previous = entry.history.at(-1)!;
        entry.fields.set('Notes', 'a\nrevised\nC');
        entry.times.lastModTime = new Date(300000);
        async function checkReview() {
            const next = mergePlan(base, await open(await latest.save()), await open(old));
            if (typeof next === 'string') throw Error('expected line review');
            expect(next.conflicts.map(conflict => conflict.line)).toEqual([1, 2]);
            expect(() => next.apply()).toThrow('unresolved fields');
        }
        previous.fields.set('Notes', 'a\nB\nC'); // No evidence that A was ever incorporated.
        await checkReview();
        previous.fields.set('Notes', 'A\nB\nC');
        previous.times.lastModTime = new Date(200000); // Tied with the incoming edit.
        await checkReview();
        previous.times.lastModTime = new Date(300000); // Tied with the current edit.
        await checkReview();
        previous.times.lastModTime = new Date(201000);
        entry.pushHistory();
        entry.history.at(-1)!.times.lastModTime = new Date(201000); // A second edit in the same second.
        await checkReview();
        entry.history.at(-1)!.times.lastModTime = new Date(200000); // Out-of-order after an apparent match.
        await checkReview();
    });

    test(`a retained single-line note cannot overwrite a complete undo in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor, 'original');
        const base = await open(original);
        const old = await branch('obsolete');
        const latest = await open(old);
        const entry = latest.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.fields.set('Notes', 'original');
        entry.times.lastModTime = new Date(300000);
        const saved = await latest.save();
        for (const side of ['local', 'remote'] as const) {
            const local = await open(side === 'local' ? saved : old);
            const remote = await open(side === 'local' ? old : saved);
            const preview = mergePlan(base, local, remote);
            if (typeof preview === 'string') throw Error('expected review');
            expect(preview.conflicts.map(c => [c.field, c.line])).toEqual([['Notes', undefined]]);
            expect(() => preview.apply()).toThrow('unresolved fields');
        }
    });

    test(`same-second undo and save require a choice before a retained line can return in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor, 'open\nblue\nnone');
        const base = await open(original), old = await branch('closed\nblue\nnone');
        const latest = await open(old);
        const merge = mergePlan(base, latest, await open(await branch('open\ngreen\nnone')));
        if (typeof merge === 'string') throw Error('expected independent lines');
        merge.apply();
        const entry = latest.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.fields.set('Notes', 'open\ngreen\nupdated');
        const saved = await latest.save();
        for (const side of ['local', 'remote'] as const) {
            const local = await open(side === 'local' ? saved : old);
            const remote = await open(side === 'local' ? old : saved);
            const preview = mergePlan(base, local, remote);
            if (typeof preview === 'string') throw Error('expected an undo review');
            expect(preview.conflicts.map(conflict => [conflict.field, conflict.line])).toEqual([['Notes', 1]]);
            expect(() => preview.apply()).toThrow('unresolved fields');
            const resolved = mergePlan(base, local, remote, [side]);
            if (typeof resolved === 'string') throw Error('expected a resolved note');
            resolved.apply();
            const result = await open(await local.save());
            expect(resolved.verify(result)).toBe(true);
            expect(result.getDefaultGroup().entries[0].fields.get('Notes')).toBe('open\ngreen\nupdated');
        }
    });

    test(`mixed Notes lines reject incomplete or outdated choices in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor, 'a\nb\nc\nd');
        const ancestor = await open(original);
        const left = await open(await branch('A\nB1\nc\nD1'));
        const right = await open(await branch('a\nB2\nC\nD2'));
        const choices: ('local' | 'remote')[] = ['local'];
        const partial = mergePlan(ancestor, left, right, choices);
        if (typeof partial === 'string') throw Error('expected line review');
        choices.push('remote');
        expect(() => partial.apply()).toThrow('unresolved fields');
        const changed = await open(await branch('a\nB2\nC\nd'));
        const stale = mergePlan(ancestor, left, changed, choices);
        if (typeof stale === 'string') throw Error('expected one remaining conflict');
        expect(stale.conflicts).toHaveLength(1);
        expect(() => stale.apply()).toThrow('unresolved fields');
        expect(left.getDefaultGroup().entries[0].fields.get('Notes')).toBe('A\nB1\nc\nD1');
    });

    test(`choosing a conflicting Title retains both independent Notes edits in KDBX 4.${minor}`, async () => {
        const { original, open, branch } = await multilineNotes(minor);
        const left = await open(await branch('ALPHA\nbeta\ngamma', 'Left'));
        const right = await open(await branch('alpha\nbeta\nGAMMA', 'Right'));
        const plan = mergePlan(await open(original), left, right, ['remote']);
        if (typeof plan === 'string') throw Error('expected a Title conflict');
        expect(plan.conflicts.map(c => c.field)).toEqual(['Title']);
        plan.apply();
        const result = await open(await left.save());
        expect(plan.verify(result)).toBe(true);
        const entry = result.getDefaultGroup().entries[0];
        expect(entry.fields.get('Title')).toBe('Right');
        expect(entry.fields.get('Notes')).toBe('ALPHA\nbeta\nGAMMA');
    });
}
