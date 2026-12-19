import { expect, test } from 'bun:test';
import { retainedNoteDecision } from '../src/comp/app/note-replay';

function revision(lastModTime: number, notes: unknown) {
    return { lastModTime, fields: new Map([['Notes', notes]]) };
}

const base = 'A\nB\nC';
const incoming = revision(10, 'edited A\nB\nC');
const merged = 'edited A\nedited B\nC';
const reverted = 'A\nedited B\nC';

function decide(current: string, ...history: ReturnType<typeof revision>[]) {
    return retainedNoteDecision(base, incoming, { ...revision(50, current), history }, Object.is);
}

test('a saved decision takes priority over replaying an older line choice', () => {
    expect(decide(merged)).toBe('keep');
    expect(decide('reviewed A\nedited B\nC')).toBe('keep');
});

test('a later reversal is kept only after an unambiguous earlier incorporation', () => {
    expect(decide(reverted)).toBe('review');
    expect(decide(reverted, revision(20, 'competing A\nedited B\nC'))).toBe('review');
    expect(decide(reverted, revision(20, merged), revision(30, reverted))).toBe('keep');
    expect(decide(base, revision(20, merged), revision(30, reverted))).toBe('keep');
});

test('versions at or before the incoming edit cannot establish incorporation', () => {
    const earlier = [revision(5, merged), incoming];
    expect(decide(reverted, ...earlier)).toBe('review');
    expect(decide(reverted, ...earlier, revision(20, merged))).toBe('keep');
});

test.each([10, 19, 20, 50, 51])('an ambiguous history time of %i after a merge requires review', time => {
    expect(decide(reverted, revision(20, merged), revision(time, reverted))).toBe('review');
});

test('structural changes defer to whole-field handling unless they revert to the base', () => {
    const older = revision(10, 'external');
    const newer = (notes: string) => ({ ...revision(30, notes), history: [older] });
    expect(retainedNoteDecision('initial', older, newer('initial'), Object.is)).toBe('review');
    expect(retainedNoteDecision('initial', older, newer('different'), Object.is)).toBeUndefined();
    expect(decide('A\nB')).toBeUndefined();
});

test('non-text revisions defer to the caller for field equality', () => {
    const newer = { ...revision(30, new Date(1)), history: [incoming] };
    const same = (left: unknown, right: unknown) =>
        left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    expect(retainedNoteDecision(new Date(1), incoming, newer, same)).toBe('review');
    expect(retainedNoteDecision(new Date(2), incoming, newer, same)).toBeUndefined();
});
