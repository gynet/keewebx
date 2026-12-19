import { expect, test } from 'bun:test';
import { deviceNames, memberAlias, memberKind, memberName, normalizeMemberName, presence } from '../member-state';

test('local device labels are trimmed, bounded and may be cleared', () => {
    expect(normalizeMemberName('  Office phone  ')).toBe('Office phone');
    expect(normalizeMemberName('   ')).toBe('');
    expect(normalizeMemberName('A'.repeat(80))).toBe('A'.repeat(50));
});

test('the initial name keeps the local alias and proposal distinct, including legacy pairings', () => {
    expect(deviceNames('')).toEqual({ name: '' });
    expect(deviceNames('  ', '  Study  ')).toEqual({ name: 'Study', proposedName: 'Study' });
    expect(deviceNames(' Phone ', 'Study')).toEqual({ name: 'Phone', alias: 'Phone', proposedName: 'Study' });
    expect(memberAlias({ name: 'Phone' })).toBe('Phone');
    expect(memberAlias(deviceNames('', 'Phone'))).toBe('');
    expect(memberAlias(deviceNames('Phone', 'Phone'))).toBe('Phone');
    expect(() => deviceNames('Local', 'Bad\u202ename')).toThrow();
    expect(() => deviceNames('Bad\u0000name')).toThrow();
});

test('current aliases override historical names even when cleared, without changing a receipt', () => {
    const receipt = Object.freeze({ key: 'first', name: 'Phone' });
    const other = { key: 'second', name: 'Tablet' };
    expect(memberName(receipt, [other, { key: 'first', name: 'Pocket' }])).toBe('Pocket');
    expect(memberName(receipt, [{ key: 'first', name: '' }])).toBe('');
    expect(memberName(receipt, [other])).toBe('Phone');
});

test('member labels are explicit and unknown types stay unclassified', () => {
    for (const kind of ['desktop', 'mobile', 'headless'] as const) expect(memberKind(kind)).toBe(kind);
    for (const value of [true, undefined, 'phone', {}, '']) expect(memberKind(value)).toBeUndefined();
});

test('one member can have several vault sessions or just a live catalog', () => {
    expect(presence(true, false, false, ['failed', 'waiting', 'confirmed', 'syncing'])).toBe('online');
    expect(presence(true, false, false, ['review'])).toBe('online');
    expect(presence(true, false, true, [])).toBe('online');
    expect(presence(true, false, false, [undefined, 'waiting'])).toBe('connecting');
    expect(presence(true, false, false, ['failed', undefined])).toBe('disconnected');
    expect(presence(true, false, false, [])).toBe('disconnected');
});

test('offline and paused sessions do not count stale views', () => {
    expect(presence(true, true, true, ['confirmed'])).toBe('offline');
    expect(presence(false, false, true, ['syncing'])).toBe('paused');
    expect(presence(false, true, false, ['review'])).toBe('paused');
});
