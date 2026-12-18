import { beforeEach, expect, mock, test } from 'bun:test';

let notify: () => void;
const stop = mock(() => {});
const read = mock(async (): Promise<string[]> => []);
const deliver = mock(async (_key: string) => {});
const db = {} as IDBDatabase;

mock.module('../revisions/report', () => ({
    async pendingDestinations(_db: IDBDatabase, _file: string, _vault: string, select: (peer: string) => boolean) {
        return (await read()).filter(select);
    }
}));
mock.module('../revisions/report-changes', () => ({
    watchReport(_db: IDBDatabase, _file: string, wake: () => void) {
        notify = wake;
        return stop;
    }
}));
const { observeOutbox } = await import('../revisions/resume');

beforeEach(() => {
    read.mockReset();
    stop.mockClear();
    deliver.mockClear();
});

test('enqueue during a failed initial read still triggers exactly one fresh read', async () => {
    const controller = new AbortController();
    const first = Promise.withResolvers<string[]>();
    read.mockImplementationOnce(() => first.promise).mockResolvedValue(['phone']);
    observeOutbox(db, 'file', 'vault', controller.signal, deliver);
    notify();
    notify();
    first.reject(Error('read interrupted'));
    await Bun.sleep(0);
    controller.abort();
    expect(read).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls).toEqual([['phone']]);
    expect(stop).toHaveBeenCalledTimes(1);
});

test('a failed read without new work does not spin or imply a successful delivery', async () => {
    const controller = new AbortController();
    read.mockRejectedValueOnce(Error('read interrupted')).mockResolvedValue(['phone']);
    observeOutbox(db, 'file', 'vault', controller.signal, deliver);
    await Bun.sleep(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();
    notify();
    await Bun.sleep(0);
    controller.abort();
    expect(deliver.mock.calls).toEqual([['phone']]);
});

test('cancelling during the initial read discards both its result and a pending wake', async () => {
    const controller = new AbortController();
    const first = Promise.withResolvers<string[]>();
    read.mockImplementationOnce(() => first.promise);
    observeOutbox(db, 'file', 'vault', controller.signal, deliver);
    notify();
    controller.abort();
    first.resolve(['phone']);
    notify();
    await Bun.sleep(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
});

test('a busy destination does not block new work or retry an unrelated failure when it settles', async () => {
    const controller = new AbortController();
    const busy = Promise.withResolvers<void>();
    const start = mock(async (peer: string) => {
        if (peer === 'tablet') throw Error('interrupted');
        return busy.promise;
    });
    read.mockResolvedValueOnce(['phone']).mockResolvedValueOnce(['phone']).mockResolvedValue(['phone', 'tablet']);
    observeOutbox(db, 'file', 'vault', controller.signal, start);
    await Bun.sleep(0);
    notify();
    notify();
    await Bun.sleep(0);
    const before = start.mock.calls.slice();
    busy.resolve();
    await Bun.sleep(0);
    controller.abort();
    expect(before).toEqual([['phone'], ['tablet']]);
    expect(start.mock.calls).toEqual([['phone'], ['tablet'], ['phone']]);
});

test('a scan that overlaps a completed delivery must recheck its rows before scheduling it again', async () => {
    const controller = new AbortController();
    const busy = Promise.withResolvers<void>();
    const stale = Promise.withResolvers<string[]>();
    const start = mock(async (_peer: string) => busy.promise);
    read.mockResolvedValueOnce(['phone']).mockImplementationOnce(() => stale.promise).mockResolvedValue([]);
    observeOutbox(db, 'file', 'vault', controller.signal, start);
    await Bun.sleep(0);
    notify();
    busy.resolve();
    await Bun.sleep(0);
    stale.resolve(['phone']);
    await Bun.sleep(0);
    controller.abort();
    expect(start.mock.calls).toEqual([['phone']]);
    expect(read).toHaveBeenCalledTimes(3);
});

test('aborting a busy destination cancels its deferred read', async () => {
    const controller = new AbortController();
    const busy = Promise.withResolvers<void>();
    const start = mock(async (_peer: string) => busy.promise);
    read.mockResolvedValue(['phone']);
    observeOutbox(db, 'file', 'vault', controller.signal, start);
    await Bun.sleep(0);
    notify();
    await Bun.sleep(0);
    const scans = read.mock.calls.length;
    controller.abort();
    busy.reject(Error('cancelled'));
    await Bun.sleep(0);
    expect(start.mock.calls).toEqual([['phone']]);
    expect(read).toHaveBeenCalledTimes(scans);
});
