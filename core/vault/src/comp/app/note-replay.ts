import { mergeNotes } from './merge-notes';

interface NoteRevision {
    readonly lastModTime: number;
    readonly fields: ReadonlyMap<string, unknown>;
}

// The caller has already verified both links of the retained branch.
// Replaying a reviewed note should reproduce the saved text. When a user
// subsequently reverts a line, the common base alone cannot distinguish
// that edit from a line that never changed.
export function retainedNoteDecision(before: unknown, older: NoteRevision,
    newer: NoteRevision & { readonly history: readonly NoteRevision[] },
    same: (left: unknown, right: unknown) => boolean): 'keep' | 'review' | undefined {
    const incoming = older.fields.get('Notes');
    const current = newer.fields.get('Notes');
    const replay = mergeNotes(before, current, incoming, () => 'local');
    // A one-line or structurally changed note cannot be aligned. Do not
    // let the one-sided shortcut silently restore a discarded edit.
    if (replay === undefined) return same(before, current) ? 'review' : undefined;
    if (replay === current) return 'keep';

    // Further saves can move the merged text deeper into history. Look for
    // a saved version containing every incoming edit without a line choice.
    // Verify the entire suffix, including saves after that version, because
    // an out-of-order or tied timestamp makes the sequence ambiguous.
    let last = older.lastModTime;
    let incorporated = false;
    for (const row of newer.history) {
        if (last === older.lastModTime && row.lastModTime <= last) continue;
        if (row.lastModTime <= last || row.lastModTime >= newer.lastModTime) return 'review';
        last = row.lastModTime;
        if (incorporated) continue;
        const saved = row.fields.get('Notes');
        incorporated = typeof saved === 'string' && mergeNotes(before, saved, incoming) === saved;
    }
    return incorporated ? 'keep' : 'review';
}
