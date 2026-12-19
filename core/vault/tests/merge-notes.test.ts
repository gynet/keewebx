import { expect, test } from 'bun:test';
import { mergeNotes } from '../src/comp/app/merge-notes';

test('edits at distinct positions preserve whitespace and the original line endings', () => {
    for (const separator of ['\n', '\r\n']) {
        for (const end of ['', separator]) {
            const note = (...lines: string[]) => lines.join(separator) + end;
            const base = note('Alpha', 'Beta', 'Gamma');
            const left = note('  one', 'same', 'Gamma');
            const right = note('Alpha', 'same', 'three\t');
            const expected = note('  one', 'same', 'three\t');
            expect(mergeNotes(base, left, right)).toBe(expected);
            expect(mergeNotes(base, right, left)).toBe(expected);
        }
    }
});

test.each([
    ['overlap', 'A\nB', 'X\nB', 'Y\nB'],
    ['insertion', 'A\nB', 'A\nX\nB', 'A\nY'],
    ['deletion', 'A\nB\nC', 'A\nB', 'X\nB\nC'],
    ['reordered lines', 'A\nB\nC', 'B\nA\nC', 'A\nB\nY'],
    ['offset replacement', 'A\nB\nC\nD', 'B\nC\nX\nD', 'A\nB\nC\nY'],
    ['repeated positions', 'A\nA\nC', 'X\nA\nC', 'A\nA\nY'],
    ['same new text at distinct positions', 'A\nB\nC', 'X\nB\nC', 'A\nX\nC'],
    ['mixed newlines', 'A\nB\nC', 'X\r\nB\nC', 'A\nB\nY'],
    ['different terminator', 'A\nB', 'X\nB\n', 'A\nY'],
    ['one missing version', 'A\nB', undefined, 'A\nY']
])('%s requires field review in either direction', (_, base, left, right) => {
    expect(mergeNotes(base, left, right)).toBeUndefined();
    expect(mergeNotes(base, right, left)).toBeUndefined();
});

test('four independent editors converge in every delivery order including replay', () => {
    const lines = ['A', 'B', 'C', 'D'];
    const original = lines.join('\n');
    const edits = lines.map((_, i) => lines.map((text, j) => i === j ? text.toLowerCase() : text).join('\n'));
    function deliver(current: string, remaining: string[]) {
        if (!remaining.length) {
            expect(current).toBe('a\nb\nc\nd');
            for (const prior of edits) {
                expect(mergeNotes(original, current, prior)).toBe(current);
                expect(mergeNotes(original, prior, current)).toBe(current);
            }
            return;
        }
        for (const edit of remaining) {
            const next = mergeNotes(original, current, edit);
            if (next === undefined) throw Error('unexpected conflict');
            deliver(next, remaining.filter(item => item !== edit));
        }
    }
    deliver(original, edits);
});

test('review an uncertain undo and a competing line without discarding later independent edits', () => {
    const base = 'a\nb\nc\nd';
    const older = 'A\nB\nc\nD';
    const newer = 'a\nrevised\nC\nD';
    for (const current of ['local', 'remote'] as const) {
        const [left, right] = current === 'local' ? [newer, older] : [older, newer];
        const lines: number[] = [];
        const result = mergeNotes(base, left, right, ({ line }) => {
            lines.push(line);
            if (line === 1) return current;
            return current === 'local' ? 'remote' : 'local';
        }, current);
        expect(lines).toEqual([1, 2]);
        expect(result).toBe('a\nB\nC\nD');
        expect(mergeNotes(base, left, right, undefined, current)).toBeUndefined();
    }
});

test('notes beyond the line limit fall back to review without truncating the last edit', () => {
    const lines = Array.from({ length: 4096 }, (_, i) => String(i));
    const base = lines.join('\n');
    const left = ['first', ...lines.slice(1)].join('\n');
    const right = [...lines.slice(0, -1), 'last'].join('\n');
    expect(mergeNotes(base, left, right)).toBe(['first', ...lines.slice(1, -1), 'last'].join('\n'));
    expect(mergeNotes(base + '\nend', left + '\nend', base + '\nchanged')).toBeUndefined();
});

test('review sees only the conflicting rows and preserves line endings and independent replacements', () => {
    const decisions: number[] = [];
    const merged = mergeNotes('a\r\nb\r\nc\r\nd\r\n', 'a1\r\n\r\nc\r\nd1\r\n',
        'a\r\nb2\r\nc2\r\nd2\r\n', conflict => {
            decisions.push(conflict.line);
            return conflict.line === 2 ? 'local' : 'remote';
        });
    expect(decisions).toEqual([2, 4]);
    expect(merged).toBe('a1\r\n\r\nc2\r\nd2\r\n');
});

test('a later structural mismatch leaves no partial line choices behind', () => {
    const choose = (): never => { throw Error('must review the whole note'); };
    expect(mergeNotes('a\nb\nc', 'left\nb\nc', 'right\nc\nb', choose)).toBeUndefined();
    expect(mergeNotes('a\nb\nc', 'left\nb\nc', 'right\nb\nc\nd', choose)).toBeUndefined();
});
