import { Kdbx, KdbxBinaries, KdbxEntry, KdbxGroup, ProtectedValue } from 'kdbxweb';
import { mergeNotes } from './merge-notes';

function check(ok: unknown, message: string): asserts ok { if (!ok) throw Error(message); }

// Only compare in memory. Never persist or transmit a hash of a password or entry.
function same(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (left instanceof HistoryBatch && right instanceof HistoryBatch) return left.equals(right);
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
    const { parentGroup, times, fields, binaries, history, _editState, ...rest } = entry;
    const { lastModTime, lastAccessTime, usageCount, ...dates } = times;
    // Empty and absent DefaultSequence both inherit from the group. KdbxWeb
    // omits the empty element on save, including in historical entries.
    if (rest.autoType.defaultSequence === '') {
        rest.autoType = { ...rest.autoType, defaultSequence: undefined };
    }
    return { parents: ancestry(parentGroup), dates, rest };
}

// KDBX timestamps have second precision. Neither branch has priority within
// a tie, but every occurrence must match and distinct times stay ordered.
class HistoryBatch {
    readonly versions: unknown[] = [];

    constructor(readonly time: number) {}

    equals(other: HistoryBatch): boolean {
        if (this.time !== other.time || this.versions.length !== other.versions.length) return false;
        if (this.versions.length === 1) return same(this.versions[0], other.versions[0]);
        const remaining = other.versions.slice();
        for (const version of this.versions) {
            const index = remaining.findIndex(candidate => same(version, candidate));
            if (index < 0) return false;
            remaining.splice(index, 1);
        }
        return true;
    }
}

function historySnapshot(history: KdbxEntry[]) {
    const batches: HistoryBatch[] = [];
    for (const version of history) {
        let batch = batches[batches.length - 1];
        if (!batch || batch.time !== version.lastModTime) {
            batch = new HistoryBatch(version.lastModTime);
            batches.push(batch);
        }
        batch.versions.push(item(version));
    }
    return batches;
}

function item(value: KdbxEntry | KdbxGroup): unknown {
    if (value instanceof KdbxEntry) {
        return { entry: shape(value), fields: value.fields, binaries: value.binaries, lastModTime: value.times.lastModTime,
            history: historySnapshot(value.history) };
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
    entryId: string;
    title: string;
    field: string;
    /** One-based line in a positionally aligned note. Omitted for whole fields. */
    line?: number;
    original?: string | ProtectedValue;
    local?: string | ProtectedValue;
    remote?: string | ProtectedValue;
    localTime: number;
    remoteTime: number;
};
type FieldChoice = 'local' | 'remote';
function objects(db: Kdbx) {
    const out = new Map<string, KdbxEntry | KdbxGroup>();
    for (const root of db.groups) {
        for (const object of root.allGroupsAndEntries()) out.set(object.uuid.id, object);
    }
    return out;
}

type PlannedMove = { id: string; parentId: string; depth: number };

// A clock tie or regression can leave an object in its old container. Apply
// the selected parent after merge, without generating a fresh move timestamp.
function restoreMoves(db: Kdbx, moves: PlannedMove[]) {
    if (!moves.length) return;
    const current = objects(db);
    // Move ancestors first, including when a branch rearranged nested folders.
    for (const { id, parentId } of moves.sort((a, b) => a.depth - b.depth)) {
        const child = current.get(id), parent = current.get(parentId);
        check(child?.parentGroup && parent instanceof KdbxGroup, 'missing move target');
        const previous = child.parentGroup;
        if (previous === parent) continue;
        if (child instanceof KdbxGroup) {
            check(!ancestry(parent).includes(id), 'cyclic group');
            const index = previous.groups.indexOf(child);
            check(index >= 0, 'missing group');
            previous.groups.splice(index, 1);
            parent.groups.push(child);
        } else {
            const index = previous.entries.indexOf(child);
            check(index >= 0, 'missing entry');
            previous.entries.splice(index, 1);
            parent.entries.push(child);
        }
        child.parentGroup = parent;
    }
}

// KdbxGroup.copyFrom omits optional properties. Leave children and the
// parent pointer alone so the library can still assemble the group tree.
function copyGroup(target: KdbxGroup, source: KdbxGroup) {
    target.copyFrom(source);
    target.tags = source.tags.slice();
    target.customData = source.customData && new Map(source.customData);
    target.previousParentGroup = source.previousParentGroup;
    return target;
}

// Match occurrences once per branch. Index by timestamp so unrelated
// revisions never need a deep comparison.
function unmatchedHistory(source: KdbxEntry[], reference: KdbxEntry[]) {
    const available = new Map<number, unknown[]>();
    for (const version of reference) {
        const bucket = available.get(version.lastModTime) ?? [];
        bucket.push(item(version));
        available.set(version.lastModTime, bucket);
    }
    return source.filter(version => {
        const bucket = available.get(version.lastModTime);
        if (!bucket?.length) return true;
        const snapshot = item(version);
        const index = bucket.findIndex(candidate => same(candidate, snapshot));
        if (index < 0) return true;
        bucket.splice(index, 1);
        return false;
    });
}

function copyRevision(entry: KdbxEntry) {
    const copy = new KdbxEntry();
    copy.copyFrom(entry);
    // KdbxEntry.copyFrom omits these optional properties.
    if (entry.customData) copy.customData = new Map(entry.customData);
    copy.previousParentGroup = entry.previousParentGroup;
    copy.qualityCheck = entry.qualityCheck;
    return copy;
}

function retainsRevision(entry: KdbxEntry, previous: KdbxEntry, history = previous.history) {
    return entry.history.length > history.length &&
        !unmatchedHistory([...history, copyRevision(previous)], entry.history).length;
}

// Only merge by attachment name when both branches kept the entry fields.
// Competing replacements and delete-vs-replace need explicit review.
function mergeAttachments(base: KdbxEntry, left: KdbxEntry, right: KdbxEntry, combined: KdbxEntry) {
    if (same(base.binaries, left.binaries) && same(base.binaries, right.binaries)) return true;
    if (!same(base.fields, left.fields) || !same(base.fields, right.fields)) return false;
    for (const name of new Set([...base.binaries.keys(), ...right.binaries.keys()])) {
        const before = base.binaries.get(name), local = left.binaries.get(name), remote = right.binaries.get(name);
        if (same(remote, before) || same(remote, local)) continue;
        if (!same(local, before)) return false;
        if (remote === undefined) combined.binaries.delete(name);
        else combined.binaries.set(name, remote);
    }
    return true;
}

// A normal save at the item limit drops a prefix. Only accept the exact
// surviving suffix followed by the common entry, including same-second edits.
// A missing middle revision or a shortened history still needs review.
function alignHistory(base: KdbxEntry, left: KdbxEntry, right: KdbxEntry, limit?: number) {
    const missingLeft = unmatchedHistory(base.history, left.history).length;
    const missingRight = unmatchedHistory(base.history, right.history).length;
    const missing = Math.max(missingLeft, missingRight);
    const intact = missing ? undefined : { left: left.history, right: right.history, retention: undefined };
    if (!limit || !Number.isSafeInteger(limit) || limit < 1 || missing >= base.history.length) return intact;
    // Both inputs can fit while their union plus the two edits exceeds the cap.
    // Skip the suffix checks only when even that upper bound fits.
    if (intact && left.history.length + right.history.length - base.history.length + 2 <= limit) return intact;
    const original = [...base.history, copyRevision(base)];
    const names = new Set([...base.fields.keys(), ...left.fields.keys(), ...right.fields.keys()]);
    names.delete('Notes');
    if (typeof base.fields.get('Notes') !== 'string') return intact;
    function matches(side: KdbxEntry, lost: number) {
        if (lost && side.history.length !== limit) return false;
        if (typeof side.fields.get('Notes') !== 'string' || !same(base.binaries, side.binaries)) return false;
        for (const name of names) if (!same(base.fields.get(name), side.fields.get(name))) return false;
        return original.slice(lost).every((version, index) =>
            index < side.history.length && same(item(version), item(side.history[index])));
    }
    if (!matches(left, missingLeft) || !matches(right, missingRight)) return intact;
    // Neither branch may bring back discarded history from the other one.
    return {
        left: left.history.slice(missing - missingLeft),
        right: right.history.slice(missing - missingRight),
        retention: { shared: original.length - missing, limit }
    };
}

// The caller has already verified both links of the retained branch.
// Replaying a reviewed note should reproduce the saved text. When a user
// subsequently reverts a line, the common base alone cannot distinguish
// that edit from a line that never changed.
function retainedNoteDecision(before: unknown, older: KdbxEntry, newer: KdbxEntry): 'keep' | 'review' | undefined {
    const incoming = older.fields.get('Notes');
    const current = newer.fields.get('Notes');
    let competing = false;
    const replay = mergeNotes(before, current, incoming, () => {
        competing = true;
        return 'local';
    });
    if (replay === undefined) return;
    if (replay === current) return 'keep';

    // Preserve the existing line choices when there are overlapping edits.
    // Otherwise an uncertain replay could overwrite an undo with no review.
    const uncertain = competing ? undefined : 'review';

    // Further saves can move the merged text deeper into history. Look for
    // a saved version containing every incoming edit without a line choice.
    // Verify the entire suffix, including saves after that version, because
    // an out-of-order or tied timestamp makes the sequence ambiguous.
    let last = older.lastModTime;
    let incorporated = false;
    for (const row of newer.history) {
        if (last === older.lastModTime && row.lastModTime <= last) continue;
        if (row.lastModTime <= last || row.lastModTime >= newer.lastModTime) return uncertain;
        last = row.lastModTime;
        if (incorporated) continue;
        const saved = row.fields.get('Notes');
        incorporated = typeof saved === 'string' && mergeNotes(before, saved, incoming) === saved;
    }
    return incorporated ? 'keep' : uncertain;
}

function combineEntry(base: KdbxEntry, left: KdbxEntry, right: KdbxEntry,
    conflicts: FieldConflict[], picks: readonly FieldChoice[], limit?: number) {
    if (!same(shape(base), shape(left)) || !same(shape(base), shape(right))) return;
    // Never silently send a credential changed on one branch to a URL or
    // account changed independently on the other branch.
    const changed = (side: KdbxEntry, field: string) => !same(base.fields.get(field), side.fields.get(field));
    const destinationChanged = (side: KdbxEntry) => changed(side, 'URL') || changed(side, 'UserName');
    if ((changed(left, 'Password') && destinationChanged(right)) ||
        (changed(right, 'Password') && destinationChanged(left))) return;
    const history = alignHistory(base, left, right, limit);
    if (!history) return;
    const combined = copyRevision(left);
    if (!mergeAttachments(base, left, right, combined)) return;
    combined.parentGroup = left.parentGroup;
    const newer = left.lastModTime > right.lastModTime ? left : right;
    const older = newer === left ? right : left;
    const newerHistory = newer === left ? history.left : history.right;
    const olderHistory = older === left ? history.left : history.right;
    // Replaying a late edit must not restore an evicted prefix from either side.
    const retainedBranch = newer.lastModTime > older.lastModTime && newerHistory.length === newer.history.length &&
        retainsRevision(newer, older, olderHistory);
    const priorConflicts = conflicts.length;
    const title = base.fields.get('Title');
    function choose(field: string, values: Pick<FieldConflict, 'line' | 'original' | 'local' | 'remote'>) {
        const pick = picks[conflicts.length];
        conflicts.push({ entryId: base.uuid.id, title: typeof title === 'string' ? title : '',
            field, ...values, localTime: left.lastModTime, remoteTime: right.lastModTime });
        return pick;
    }
    const names = new Set([...base.fields.keys(), ...left.fields.keys(), ...right.fields.keys()]);
    for (const field of [...names].sort()) {
        const before = base.fields.get(field), local = left.fields.get(field), remote = right.fields.get(field);
        let selected = local;
        // Check before the one-sided shortcut. The entire note may have
        // been deliberately restored to its original text.
        const retained = field === 'Notes' && retainedBranch && !same(local, remote) && older.lastModTime >= base.lastModTime &&
            (history.retention || retainsRevision(older, base)) ? retainedNoteDecision(before, older, newer) : undefined;
        if (retained === 'keep') selected = newer.fields.get(field);
        else if (retained === 'review') {
            if (choose(field, { original: before, local, remote }) === 'remote') selected = remote;
        } else if (same(local, before)) selected = remote;
        else if (!same(remote, before) && !same(local, remote)) {
            const notes = field === 'Notes' ? mergeNotes(before, local, remote, line => choose(field, line)) : undefined;
            if (notes !== undefined) selected = notes;
            else if (choose(field, { original: before, local, remote }) === 'remote') selected = remote;
        }
        if (selected === undefined) combined.fields.delete(field);
        else combined.fields.set(field, selected);
    }
    // A retry can present one of the branches already retained by an earlier
    // merge. Reuse the newer entry only if it contains the full other branch
    // and applying the changes would leave both fields and attachments intact.
    if (conflicts.length === priorConflicts && retainedBranch &&
        same(combined.fields, newer.fields) && same(combined.binaries, newer.binaries)) {
        const retained = copyRevision(newer);
        retained.parentGroup = newer.parentGroup;
        retained.history = newer.history.slice();
        return retained;
    }
    // Keep the larger occurrence count for every shared revision, plus both edits.
    const versions = [
        ...history.left, ...unmatchedHistory(history.right, history.left),
        copyRevision(left), copyRevision(right)
    ];
    if (history.retention && versions.length > history.retention.limit) {
        // The cap may evict only the shared prefix, never a unique edit.
        const drop = versions.length - history.retention.limit;
        if (drop > history.retention.shared) return;
        versions.splice(0, drop);
    }
    combined.history = versions.sort((a, b) => a.lastModTime - b.lastModTime);
    combined.times.lastModTime = new Date(Math.max(left.lastModTime, right.lastModTime) + 1000);
    return combined;
}

/** Only disjoint edits with a verified base may be merged automatically. Validate the
 * re-opened result too. KDBX's time-based merge can miss edits within the same second. */
export function mergePlan(base: Kdbx | undefined, here: Kdbx, there: Kdbx, picks: readonly FieldChoice[] = []) {
    const root = here.getDefaultGroup().uuid.id;
    check(root === there.getDefaultGroup().uuid.id && (!base || root === base.getDefaultGroup().uuid.id), 'wrong vault');
    const a = snapshot(here), b = snapshot(there);
    if (!same(a.get('format'), b.get('format'))) return 'review';
    if (same(a, b)) return 'equal';
    if (!base) return 'review';
    const ancestor = snapshot(base);
    const limit = base.meta.historyMaxItems;
    const commonLimit = limit === here.meta.historyMaxItems && limit === there.meta.historyMaxItems ? limit : undefined;
    const conflicts: FieldConflict[] = [];
    const merged = new Map<string, KdbxEntry>();
    const lhs = objects(here), rhs = objects(there), originals = objects(base);
    const groups = new Map<string, KdbxGroup>();
    const groupEdits = new Map<string, KdbxGroup>();
    const parents = new Set<KdbxGroup>();
    const moves: PlannedMove[] = [];
    const history = new Map<string, KdbxEntry[]>();
    const result = new Map<string, unknown>();
    for (const id of new Set([...ancestor.keys(), ...a.keys(), ...b.keys()])) {
        const before = ancestor.get(id), local = a.get(id), remote = b.get(id);
        const localEdit = !same(before, local);
        const remoteEdit = !same(before, remote);
        if (localEdit && remoteEdit && !same(local, remote)) {
            const l = lhs.get(id), r = rhs.get(id), initial = originals.get(id);
            if (!(l instanceof KdbxEntry && r instanceof KdbxEntry && initial instanceof KdbxEntry)) return 'review';
            const entry = combineEntry(initial, l, r, conflicts, picks, commonLimit);
            if (!entry) return 'review';
            result.set(id, item(entry));
            merged.set(id, entry);
            continue;
        }
        const expected = localEdit ? local : remote;
        if (expected === undefined) continue;
        result.set(id, expected);
        const selected = (localEdit ? lhs : rhs).get(id);
        if (!selected) continue; // Vault metadata or a deletion record.
        if (selected.parentGroup) {
            parents.add(selected.parentGroup);
            const other = (localEdit ? rhs : lhs).get(id);
            const parentId = selected.parentGroup.uuid.id;
            if (other?.parentGroup && other.parentGroup.uuid.id !== parentId) {
                moves.push({ id, parentId, depth: ancestry(selected.parentGroup).length });
            }
        }
        // A single changed branch wins even if its clock is equal to or
        // behind the base. Save it before the time-based merge mutates it.
        if (selected instanceof KdbxGroup) {
            groups.set(id, selected);
            if (localEdit !== remoteEdit) groupEdits.set(id, copyGroup(new KdbxGroup(), selected));
        } else if (localEdit !== remoteEdit) {
            const replacement = copyRevision(selected);
            replacement.history = selected.history.slice();
            merged.set(id, replacement);
        } else {
            // The two-way merger can prune history after a saved fork reopens.
            history.set(id, selected.history.slice());
        }
    }
    // A new child can be absent from the base and from a branch that moved
    // or deleted its parent. Never relocate or drop it during automatic merge.
    for (const parent of parents) {
        const selected = groups.get(parent.uuid.id);
        if (!selected || (selected !== parent && !same(ancestry(parent), ancestry(selected)))) return 'review';
    }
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
        // Restore metadata only after evaluating moves in both containers.
        const selected = groupEdits.get(group.uuid.id);
        if (selected) copyGroup(group, selected);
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
    // combineEntry already used these choices. Validate against the dense conflict
    // list now, before callers can change the selection or reuse a preview.
    const decided = picks.length === conflicts.length &&
        conflicts.every((_, index) => picks[index] === 'local' || picks[index] === 'remote');
    let applied = false;
    return {
        conflicts,
        // An unchanged input is reusable only if the underlying merge agrees
        // with the plan. A missing entry need not be a recorded deletion.
        apply(): 'local' | 'remote' | undefined {
            check(decided, 'unresolved fields');
            check(!applied, 'merge already applied');
            applied = true;
            const existing = same(result, a) ? 'local' : same(result, b) ? 'remote' : undefined;
            here.merge(there);
            restoreMoves(here, moves);
            restore(here.getDefaultGroup());
            here.cleanup({ binaries: true });
            if (existing && same(result, snapshot(here))) return existing;
        },
        verify(merged: Kdbx) { return same(result, snapshot(merged)); }
    };
}
