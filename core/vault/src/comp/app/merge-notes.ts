// Bound the extra storage for line indexing. Larger notes still go through
// the regular whole-field review without dropping any text.
const maxLines = 4096;

interface LineConflict {
    line: number;
    original: string;
    local: string;
    remote: string;
}

/** When a retained edit might undo a later reversal, the unchanged lines
 * on the retaining side also need a choice. Keep its independent edits. */
export function mergeNotes(base: unknown, local: unknown, remote: unknown,
    choose?: (conflict: LineConflict) => 'local' | 'remote' | undefined,
    retainingSide?: 'local' | 'remote'): string | undefined {
    if (typeof base !== 'string' || typeof local !== 'string' || typeof remote !== 'string') return;
    const separator = base.includes('\r\n') ? '\r\n' : '\n';
    const terminated = base.endsWith(separator);
    const positions = new Map<string, number>();
    function lines(text: string) {
        if (text.endsWith(separator) !== terminated) return;
        const body = terminated ? text.slice(0, -separator.length) : text;
        const rows = body.split(separator, maxLines + 1);
        if (rows.length < 2 || rows.length > maxLines) return;
        for (const [index, line] of rows.entries()) {
            // Check across all three versions. Two distinct edits must not
            // move a line or introduce duplicate lines at different indices.
            if (line.includes('\r') || line.includes('\n')) return;
            const previous = positions.get(line);
            if (previous !== undefined && previous !== index) return;
            positions.set(line, index);
        }
        return rows;
    }
    const original = lines(base);
    if (!original) return;
    const left = lines(local), right = lines(remote);
    if (left?.length !== original.length || right?.length !== original.length) return;
    // All structural checks must finish before recording the first decision.
    // Falling back to a whole-field choice afterwards would shift its index.
    for (let i = 0; i < original.length; i++) {
        if (left[i] === right[i]) continue;
        if (left[i] === original[i] && retainingSide !== 'local') left[i] = right[i];
        else if (right[i] !== original[i] || retainingSide === 'remote') {
            if (!choose) return;
            const side = choose({ line: i + 1, original: original[i], local: left[i], remote: right[i] });
            if (side === 'remote') left[i] = right[i];
        }
    }
    return left.join(separator) + (terminated ? separator : '');
}
