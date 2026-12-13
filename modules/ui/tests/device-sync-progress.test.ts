import { test, expect } from 'bun:test';
import { type Receipt, progressFor } from '../src/extensions/core/device-sync/progress';

function receipt(key: string, fields: Partial<Receipt> = {}): Receipt {
    return { name: 'Phone', key, confirmed: 123, head: 'v1', pending: false, ...fields };
}

const live = (peers: Receipt[], head: string) => progressFor(peers, head, () => 'confirmed');

test('a saved receipt counts only for the exact revision on a live confirmed session', () => {
    const devices = [receipt('a'), receipt('b', { head: 'v2' })];
    const report = live(devices, 'v2');
    expect(report.selected).toHaveLength(2);
    expect(report.synced).toBe(2);
    expect(report.confirmed.map(device => device.key)).toEqual(['b']);
    expect(live(devices, 'v3').confirmed).toHaveLength(0);
    expect(live(devices, '').confirmed).toHaveLength(0);
});

test('pending review blocks the matching receipt and a paused grant leaves the denominator', () => {
    const devices = [receipt('a', { pending: true }), receipt('b', { paused: true }), receipt('c')];
    const report = live(devices, 'v1');
    expect(report.review).toBe(true);
    expect(report.selected).toHaveLength(2);
    expect(report.confirmed.map(device => device.key)).toEqual(['c']);
    expect(live([receipt('a', { pending: true, paused: true })], 'v1').review).toBe(false);
});

test('same named devices and vaults never share a count or infer success from a missing receipt', () => {
    const travel = live([receipt('a'), receipt('b', { confirmed: undefined })], 'v1');
    const work = live([receipt('a', { confirmed: undefined, head: undefined })], '');
    expect(travel.confirmed).toHaveLength(1);
    expect(travel.synced).toBe(1);
    expect(work.confirmed).toHaveLength(0);
    expect(work.synced).toBe(0);
    expect(live([], 'v1').selected).toHaveLength(0);
});

test('offline, reconnecting and removed peers cannot count as a live confirmation', () => {
    for (const status of [undefined, 'waiting', 'failed', 'syncing'] as const) {
        const progress = progressFor([receipt('a')], 'v1', () => status);
        expect(progress.confirmed).toHaveLength(0);
        expect(progress.synced).toBe(1);
        expect(progress.waiting).toBe(status !== 'syncing');
    }
    const progress = live([receipt('a', { removed: true, paused: true }), receipt('b')], 'v1');
    expect(progress.selected.map(peer => peer.key)).toEqual(['b']);
    expect(progress.confirmed).toEqual(progress.selected);
});
