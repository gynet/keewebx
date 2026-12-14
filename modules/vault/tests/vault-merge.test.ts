import { expect, test } from 'bun:test';
import { Credentials, Kdbx, ProtectedValue } from 'kdbxweb';
import { mergePlan, sameBytes } from '../src/comp/app/vault-merge';

const fixture = Bun.file(new URL('../../db/resources/KDBX4.1.kdbx', import.meta.url));
async function open(bytes?: ArrayBuffer) {
    return Kdbx.load(bytes ?? await fixture.arrayBuffer(), new Credentials(ProtectedValue.fromString('test')));
}

function firstEntry(db: Kdbx) {
    return [...db.getDefaultGroup().allEntries()][0];
}

test('a clean KeePass 4.1 re-save is equal with or without a shared base', async () => {
    // save() changes the generator on the writer itself. Keep the original independent.
    const original = await open();
    const writer = await open();
    const bytes = await writer.save();
    const reopened = await open(bytes);
    expect(sameBytes(new Uint8Array(bytes), new Uint8Array(await fixture.arrayBuffer()))).toBe(false);
    expect(original.meta.generator).not.toBe(reopened.meta.generator);
    expect(mergePlan(undefined, original, reopened)).toBe('equal');
    expect(mergePlan(writer, reopened, original)).toBe('equal');
}, 30000);

test('empty inherited auto-type sequences round-trip in entries and history, including during a field merge', async () => {
    const base = await open(), local = await open();
    // KeePassXC can write an empty DefaultSequence. KdbxWeb omits the element.
    for (const db of [base, local]) {
        const entry = firstEntry(db);
        entry.autoType.defaultSequence = '';
        entry.history[0].autoType.defaultSequence = '';
    }
    const remote = await open(await base.save());
    expect(firstEntry(remote).autoType.defaultSequence).toBeUndefined();
    expect(firstEntry(remote).history[0].autoType.defaultSequence).toBeUndefined();
    expect(mergePlan(undefined, local, remote)).toBe('equal');
    expect(firstEntry(local).autoType.defaultSequence).toBe('');

    firstEntry(local).fields.set('Notes', 'local edit');
    firstEntry(remote).fields.set('Title', 'remote edit');
    const plan = mergePlan(base, local, remote);
    if (typeof plan !== 'object') throw Error('expected a field merge');
    expect(plan.conflicts).toEqual([]);
    plan.apply();
    const result = await open(await local.save());
    expect(plan.verify(result)).toBe(true);
    expect(firstEntry(result).fields.get('Notes')).toBe('local edit');
    expect(firstEntry(result).fields.get('Title')).toBe('remote edit');
}, 30000);

test('a changed generator cannot mask real settings, protection, history or auto-type edits', async () => {
    const base = await open(), local = await open(), remote = await open();
    remote.meta.generator = 'KdbxWeb';
    const entry = firstEntry(remote);
    remote.meta.memoryProtection.password = !base.meta.memoryProtection.password;
    expect(mergePlan(undefined, local, remote)).toBe('review');
    remote.meta.memoryProtection.password = base.meta.memoryProtection.password;
    entry.fields.set('Extra', '');
    expect(mergePlan(undefined, local, remote)).toBe('review');
    firstEntry(local).fields.set('Extra', ProtectedValue.fromString(''));
    expect(mergePlan(undefined, local, remote)).toBe('review');
    firstEntry(local).fields.delete('Extra');
    entry.fields.delete('Extra');
    entry.history[0].autoType.defaultSequence = '{ENTER}';
    expect(mergePlan(undefined, local, remote)).toBe('review');
    entry.history[0].autoType.defaultSequence = undefined;
    entry.autoType.defaultSequence = '{PASSWORD}{ENTER}';
    firstEntry(local).fields.set('Password', ProtectedValue.fromString('new'));
    expect(mergePlan(base, local, remote)).toBe('review');
}, 30000);

test('merge verification catches custom metadata restored by the two-way merger', async () => {
    const base = await open(), local = await open(), remote = await open();
    const [key] = base.meta.customData.keys();
    expect(local.meta.customData.delete(key)).toBe(true);
    const plan = mergePlan(base, local, remote);
    if (typeof plan !== 'object') throw Error('expected a merge');
    plan.apply();
    expect(local.meta.customData.has(key)).toBe(true);
    expect(plan.verify(local)).toBe(false);
}, 30000);
