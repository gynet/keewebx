import { Kdbx, KdbxBinaries, KdbxEntry, KdbxGroup, ProtectedValue } from 'kdbxweb';
function check(ok: unknown, message: string): asserts ok { if (!ok) throw Error(message); }

// Only compare in memory. Never persist or transmit a hash of a password or entry.
function same(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (left instanceof ProtectedValue && right instanceof ProtectedValue) {
        const a = left.getBinary(), b = right.getBinary();
        try { return sameBytes(a, b); } finally { a.fill(0); b.fill(0); }
    }
    if (left instanceof ArrayBuffer && right instanceof ArrayBuffer) return sameBytes(new Uint8Array(left), new Uint8Array(right));
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    if (left instanceof Map && right instanceof Map) {
        return left.size === right.size && [...left].every(([k, v]) => right.has(k) && same(v, right.get(k)));
    }
    if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((v, i) => same(v, right[i]));
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
        Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every(k => same(Reflect.get(left, k), Reflect.get(right, k)));
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return !diff;
}

// Moving a whole subtree to trash does not change its entries' immediate
// parents. Include every containing group when checking independent edits.
function ancestry(parent: KdbxGroup | undefined) {
    const ids = new Set<string>();
    while (parent) {
        check(!ids.has(parent.uuid.id), 'cyclic group');
        ids.add(parent.uuid.id);
        parent = parent.parentGroup;
    }
    return [...ids];
}

// A field change must not silently restore a deleted item, move credentials to a
// different group, modify attachments, or change auto-type or expiry settings.
function shape(entry: KdbxEntry) {
    const { parentGroup, times, fields, history, _editState, ...rest } = entry;
    const { lastModTime, lastAccessTime, usageCount, ...dates } = times;
    // Empty and absent DefaultSequence both inherit from the group. KdbxWeb
    // omits the empty element on save, including in historical entries.
    if (rest.autoType.defaultSequence === '') {
        rest.autoType = { ...rest.autoType, defaultSequence: undefined };
    }
    return { parents: ancestry(parentGroup), dates, rest };
}

function item(value: KdbxEntry | KdbxGroup): unknown {
    if (value instanceof KdbxEntry) {
        return { entry: shape(value), fields: value.fields, lastModTime: value.times.lastModTime,
            history: value.history.map(item) };
    }
    const { parentGroup, times, groups, entries, expanded, lastTopVisibleEntry, ...group } = value;
    const { lastAccessTime, usageCount, ...dates } = times;
    return { parents: ancestry(parentGroup), dates, group };
}

// A fresh KDBX save rotates the salt, IV and seeds. Compare the security
// settings separately so a different cipher or KDF cannot masquerade as a no-op.
function format(db: Kdbx) {
    const { versionMajor, versionMinor, dataCipherUuid, keyEncryptionRounds, kdfParameters,
        compression, publicCustomData, crsAlgorithm } = db.header;
    const params = kdfParameters?.keys().filter(key => key !== 'S').sort()
        .map(key => [key, kdfParameters.get(key)]);
    return { versionMajor, versionMinor, dataCipherUuid, keyEncryptionRounds, params,
        compression, publicCustomData, crsAlgorithm };
}

function snapshot(db: Kdbx) {
    const rows = new Map<string, unknown>();
    function add(value: KdbxEntry | KdbxGroup) {
        const id = value.uuid.id;
        check(!rows.has(id), 'duplicate UUID');
        rows.set(id, item(value));
        if (value instanceof KdbxGroup) {
            value.groups.forEach(add);
            value.entries.forEach(add);
        }
    }
    db.groups.forEach(add);
    // KdbxMeta.write always replaces the last writer's name with "KdbxWeb".
    const { generator, headerHash, _editState, _lastSelectedGroup, _lastTopVisibleGroup, ...meta } = db.meta;
    // merge() mutates these maps in place. Keep the expected result independent.
    meta.customData = new Map(meta.customData);
    meta.customIcons = new Map(meta.customIcons);
    rows.set('format', format(db));
    rows.set('metadata', meta);
    for (const deletion of db.deletedObjects) rows.set('deleted/' + deletion.uuid?.id, deletion.deletionTime);
    return rows;
}

export type FieldConflict = {
    title: string;
    field: string;
    original?: string | ProtectedValue;
    local?: string | ProtectedValue;
    remote?: string | ProtectedValue;
    localTime: number;
    remoteTime: number;
};
type Pick = 'local' | 'remote';
function entries(db: Kdbx) {
    const out = new Map<string, KdbxEntry>();
    function add(group: KdbxGroup) {
        for (const entry of group.entries) out.set(entry.uuid.id, entry);
        group.groups.forEach(add);
    }
    db.groups.forEach(add);
    return out;
}

function combineFields(base: KdbxEntry, left: KdbxEntry, right: KdbxEntry,
    conflicts: FieldConflict[], picks: Pick[]) {
    if (!same(shape(base), shape(left)) || !same(shape(base), shape(right))) return;
    // Never silently send a credential changed on one branch to a URL or
    // account changed independently on the other branch.
    const changed = (side: KdbxEntry, field: string) => !same(base.fields.get(field), side.fields.get(field));
    const destinationChanged = (side: KdbxEntry) => changed(side, 'URL') || changed(side, 'UserName');
    if ((changed(left, 'Password') && destinationChanged(right)) ||
        (changed(right, 'Password') && destinationChanged(left))) return;
    const combined = new KdbxEntry();
    combined.copyFrom(left);
    combined.parentGroup = left.parentGroup;
    combined.customData = left.customData;
    combined.previousParentGroup = left.previousParentGroup;
    combined.qualityCheck = left.qualityCheck;
    const title = base.fields.get('Title');
    const names = new Set([...base.fields.keys(), ...left.fields.keys(), ...right.fields.keys()]);
    for (const field of [...names].sort()) {
        const before = base.fields.get(field), local = left.fields.get(field), remote = right.fields.get(field);
        let selected = local;
        if (same(local, before)) selected = remote;
        else if (!same(remote, before) && !same(local, remote)) {
            const pick = picks[conflicts.length];
            conflicts.push({ title: typeof title === 'string' ? title : '', field, original: before, local, remote,
                localTime: left.lastModTime, remoteTime: right.lastModTime });
            if (pick === 'remote') selected = remote;
        }
        if (selected === undefined) combined.fields.delete(field);
        else combined.fields.set(field, selected);
    }
    // Retain both edits in history. Never infer an intentional history deletion.
    const history: KdbxEntry[] = [];
    for (const version of [...left.history, ...right.history]) {
        if (!history.some(h => same(item(h), item(version)))) history.push(version);
    }
    if (base.history.some(old => [left, right].some(
        branch => !branch.history.some(h => same(item(h), item(old)))))) return;
    for (const entry of [left, right]) {
        const version = new KdbxEntry();
        version.copyFrom(entry);
        history.push(version);
    }
    combined.history = history.sort((a, b) => a.lastModTime - b.lastModTime);
    combined.times.lastModTime = new Date(Math.max(left.lastModTime, right.lastModTime) + 1000);
    return combined;
}

/** Only disjoint edits with a verified base may be merged automatically. Validate the
 * re-opened result too. KDBX's time-based merge can miss edits within the same second. */
export function mergePlan(base: Kdbx | undefined, here: Kdbx, there: Kdbx, picks: Pick[] = []) {
    const root = here.getDefaultGroup().uuid.id;
    check(root === there.getDefaultGroup().uuid.id && (!base || root === base.getDefaultGroup().uuid.id), 'wrong vault');
    const a = snapshot(here), b = snapshot(there);
    if (!same(a.get('format'), b.get('format'))) return 'review';
    if (same(a, b)) return 'equal';
    if (!base) return 'review';
    const ancestor = snapshot(base);
    const conflicts: FieldConflict[] = [];
    const merged = new Map<string, KdbxEntry>();
    const lhs = entries(here), rhs = entries(there), originals = entries(base);
    const result = new Map<string, unknown>();
    for (const id of new Set([...ancestor.keys(), ...a.keys(), ...b.keys()])) {
        const before = ancestor.get(id), local = a.get(id), remote = b.get(id);
        const localEdit = !same(before, local);
        if (localEdit && !same(before, remote) && !same(local, remote)) {
            const l = lhs.get(id), r = rhs.get(id), initial = originals.get(id);
            if (!l || !r || !initial) return 'review';
            const entry = combineFields(initial, l, r, conflicts, picks);
            if (!entry) return 'review';
            result.set(id, item(entry));
            merged.set(id, entry);
            continue;
        }
        const expected = localEdit ? local : remote;
        if (expected !== undefined) result.set(id, expected);
    }
    // KDBX does not serialize history edit tombstones. After reopening a saved
    // fork the two-way merger can treat one-sided history additions as deletions.
    // Preserve the selected branch's history for each unambiguous UUID.
    const history = new Map<string, KdbxEntry[]>();
    function collect(group: KdbxGroup, source: Map<string, unknown>) {
        for (const entry of group.entries) {
            const id = entry.uuid.id;
            if (result.get(id) === source.get(id)) history.set(id, entry.history.slice());
        }
        group.groups.forEach(child => collect(child, source));
    }
    collect(here.getDefaultGroup(), a);
    collect(there.getDefaultGroup(), b);
    // Kdbx.merge() prunes binaries used only by versions it discarded.
    // Restore the references for the history we actually keep before saving.
    function restoreBinaries(entry: KdbxEntry) {
        for (const binary of entry.binaries.values()) {
            if (KdbxBinaries.isKdbxBinaryWithHash(binary) && !here.binaries.getValueByHash(binary.hash)) {
                here.binaries.addWithHash(binary);
            }
        }
    }
    function restore(group: KdbxGroup) {
        for (const [index, entry] of group.entries.entries()) {
            const replacement = merged.get(entry.uuid.id);
            if (replacement) {
                replacement.parentGroup = group;
                group.entries[index] = replacement;
                restoreBinaries(replacement);
            } else {
                const saved = history.get(entry.uuid.id);
                if (saved) entry.history = saved;
            }
            (replacement ?? entry).history.forEach(restoreBinaries);
        }
        group.groups.forEach(restore);
    }
    return {
        conflicts,
        apply() {
            check(picks.length === conflicts.length && picks.every(p => p === 'local' || p === 'remote'), 'unresolved fields');
            here.merge(there);
            restore(here.getDefaultGroup());
            here.cleanup({ binaries: true });
        },
        verify(merged: Kdbx) { return same(result, snapshot(merged)); }
    };
}
