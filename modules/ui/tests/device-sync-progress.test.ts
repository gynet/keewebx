import { test, expect } from 'bun:test';
import { type Receipt, progressFor } from '../src/extensions/device-sync/progress';

function receipt(key: string, fields: Partial<Receipt> = {}): Receipt {
    return { name: 'Phone', key, confirmed: 123, head: 'v1', pending: false, ...fields };
}

test('a saved receipt counts for the exact revision, independently of a live connection', () => {
    const devices = [receipt('a'), receipt('b', { head: 'v2' })];
    const report = progressFor(devices, 'v2');
    expect(report.selected).toHaveLength(2);
    expect(report.synced).toBe(2);
    expect(report.confirmed.map(device => device.key)).toEqual(['b']);
    expect(progressFor(devices, 'v3').confirmed).toHaveLength(0);
    expect(progressFor(devices, '').confirmed).toHaveLength(0);
});

test('pending review blocks the matching receipt and a paused grant leaves the denominator', () => {
    const devices = [receipt('a', { pending: true }), receipt('b', { paused: true }), receipt('c')];
    const report = progressFor(devices, 'v1');
    expect(report.review).toBe(true);
    expect(report.selected).toHaveLength(2);
    expect(report.confirmed.map(device => device.key)).toEqual(['c']);
    expect(progressFor([receipt('a', { pending: true, paused: true })], 'v1').review).toBe(false);
});

test('same named devices and vaults never share a count or infer success from a missing receipt', () => {
    const travel = progressFor([receipt('a'), receipt('b', { confirmed: undefined })], 'v1');
    const work = progressFor([receipt('a', { confirmed: undefined, head: undefined })], '');
    expect(travel.confirmed).toHaveLength(1);
    expect(travel.synced).toBe(1);
    expect(work.confirmed).toHaveLength(0);
    expect(work.synced).toBe(0);
    expect(progressFor([], 'v1').selected).toHaveLength(0);
});
