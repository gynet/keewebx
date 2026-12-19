import { test, expect } from 'bun:test';
import { backupState, type Receipt, progressFor } from '../progress';

function receipt(key: string, fields: Partial<Receipt> = {}): Receipt {
    return { name: 'Phone', key, confirmed: 123, head: 'v1', pending: false, ...fields };
}

const live = (peers: Receipt[], head: string) => progressFor(peers, head, () => 'confirmed');

test('a copy target cannot put an editor into waiting or count as a two-way confirmation', () => {
    const editor = receipt('editor'), node = receipt('node');
    const sharing = { backups: new Set([node.key]), linked: new Set([node.key, editor.key]) };
    for (const state of ['waiting', 'failed', 'confirmed'] as const) {
        const report = progressFor([node, editor], 'v1', peer => peer === node ? state : 'confirmed', sharing);
        expect(report.selected).toEqual([editor]);
        expect(report.confirmed).toEqual([editor]);
        expect(report.synced).toBe(1);
        expect(report.awaiting).toBe(0);
    }
    expect(progressFor([node], 'v1', () => 'waiting', sharing).selected).toHaveLength(0);
});

test('a legacy copy-only grant leaves a separately selected editor visible', () => {
    const node = receipt('node');
    const sharing = { backups: new Set([node.key]), linked: new Set<string>() };
    expect(progressFor([node], 'v1', () => 'waiting', sharing).selected).toEqual([node]);
});

test('relabeling a peer as a copy target does not hide a pending review', () => {
    const node = receipt('node');
    const sharing = { backups: new Set([node.key]), linked: new Set([node.key]) };
    expect(progressFor([node], 'v1', () => 'review', sharing).reviewCount).toBe(1);
    expect(progressFor([{ ...node, pending: true }], 'v1', () => undefined, sharing).reviewCount).toBe(1);
});

test('a backup confirmation applies only to a saved version with a current report and receipt', () => {
    expect(backupState(false, true, true)).toBe('unsaved');
    expect(backupState(true, false, true)).toBe('unconfirmed');
    expect(backupState(true, true, false)).toBe('unconfirmed');
    expect(backupState(true, true, true)).toBe('confirmed');
});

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

test('a stopped device never contributes to selection or review even without a paused flag', () => {
    const stopped = receipt('stopped', { removed: true, pending: true });
    const current = receipt('current');
    const report = live([stopped, current], 'v1');
    expect(report.selected).toEqual([current]);
    expect(report.confirmed).toEqual([current]);
    expect(report.review).toBe(false);
    expect(report.synced).toBe(1);
});

test('an unusable confirmation time cannot report a saved or current confirmation', () => {
    for (const confirmed of [0, -1, Number.NaN, Infinity, 1.25, Number.MAX_SAFE_INTEGER]) {
        const report = live([receipt('phone', { confirmed })], 'v1');
        expect(report.synced).toBe(0);
        expect(report.confirmed).toHaveLength(0);
    }
});

test('each row uses one status observation for both the count and the summary', () => {
    let calls = 0;
    const report = progressFor([receipt('phone')], 'v1', () => ++calls === 1 ? 'confirmed' : 'waiting');
    expect(report.confirmed).toHaveLength(1);
    expect(report.waiting).toBe(false);
    expect(calls).toBe(1);
});

test('live review is visible before the stored branch report catches up', () => {
    const device = receipt('a');
    const report = progressFor([device], 'v1', () => 'review');
    expect(report.review).toBe(true);
    expect(report.states.get(device)).toBe('review');
    expect(report.confirmed).toHaveLength(0);
});

test('stored review takes precedence over a transient live confirmation', () => {
    const pending = receipt('a', { pending: true });
    const current = receipt('b');
    const report = live([pending, current], 'v1');
    expect(report.states.get(pending)).toBe('review');
    expect(report.states.get(current)).toBe('confirmed');
    expect(report.confirmed).toEqual([current]);
});

test('active devices fall into exactly one of confirmed, awaiting or review', () => {
    const devices = [
        receipt('confirmed'), receipt('old', { head: 'v0' }), receipt('unknown', { confirmed: undefined }),
        receipt('offline'), receipt('pending', { pending: true }), receipt('review'),
        receipt('paused', { paused: true }), receipt('removed', { removed: true })
    ];
    const report = progressFor(devices, 'v1', peer =>
        peer.key === 'offline' ? undefined : peer.key === 'review' ? 'review' : 'confirmed');
    expect(report.confirmed).toEqual([devices[0]]);
    expect(report.awaiting).toBe(3);
    expect(report.reviewCount).toBe(2);
    expect(report.awaiting + report.reviewCount + report.confirmed.length).toBe(report.selected.length);
});

test('a vault counts distinct pending versions separately from devices needing review', () => {
    const pending = (key: string, pendingHead: string) => receipt(key, { pending: true, pendingHead });
    const report = live([
        pending('one', 'a'), pending('two', 'a'), pending('three', 'b'),
        { ...pending('four', 'c'), paused: true }, { ...pending('five', 'd'), removed: true }
    ], 'v1');
    expect(report.reviewCount).toBe(3);
    expect(report.branchCount).toBe(2);
    expect(live([receipt('none')], 'v1').branchCount).toBe(0);
});

test('an unidentified review never reports zero or a partial branch count', () => {
    const known = receipt('one', { pending: true, pendingHead: 'a' });
    expect(live([known, receipt('two', { pending: true })], 'v1').branchCount).toBeUndefined();
    expect(progressFor([receipt('live')], 'v1', () => 'review').branchCount).toBeUndefined();
});

test('the last recorded version stays distinguishable from live confirmation after reopening', () => {
    const first = receipt('a'), second = receipt('b', { head: 'v2' });
    const unconfirmed = receipt('c', { confirmed: undefined });
    const noVersion = receipt('d', { head: undefined });
    const peers = [first, second, unconfirmed, noVersion];
    const report = progressFor(peers, 'v1', () => undefined);
    expect(report.lastVersion.get(first)).toBe('same');
    expect(report.lastVersion.get(second)).toBe('different');
    expect(report.lastVersion.has(unconfirmed)).toBe(false);
    expect(report.lastVersion.has(noVersion)).toBe(false);
    expect(report.confirmed).toEqual([]);
    expect(live(peers, '').lastVersion.size).toBe(0);
    expect(live(peers, 'v2').confirmed).toEqual([second]);
});
