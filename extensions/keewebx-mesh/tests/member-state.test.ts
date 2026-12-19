import { expect, test } from 'bun:test';
import { memberKind, presence } from '../member-state';

test('member labels are explicit and unknown types stay unclassified', () => {
    for (const kind of ['desktop', 'mobile', 'headless']) expect(memberKind(kind)).toBe(kind);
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
