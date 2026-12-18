// Bound the extra storage for line indexing. Larger notes still go through
// the regular whole-field review without dropping any text.
const maxLines = 4096;

/** Merge unambiguous line replacements only. Never infer which line moved. */
export function mergeNotes(base: unknown, local: unknown, remote: unknown): string | undefined {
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
    for (let i = 0; i < original.length; i++) {
        if (left[i] === original[i]) left[i] = right[i];
        else if (right[i] !== original[i] && right[i] !== left[i]) return;
    }
    return left.join(separator) + (terminated ? separator : '');
}
