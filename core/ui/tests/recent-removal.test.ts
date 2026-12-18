import { beforeEach, expect, mock, test } from 'bun:test';
import type { AppModel } from '../../vault/src/models/app-model';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';

let complete: (error?: unknown) => void;
let canRemove: () => boolean;
const remove = mock((_id: string, _opts: unknown, callback: typeof complete, check: typeof canRemove) => {
    complete = callback;
    canRemove = check;
});
const forget = mock(async (_path: string, _canForget: () => boolean) => {});
mock.module('storage', () => ({ Storage: { cache: { remove }, [linkedFileStorage]: { forget } } }));
const { removeRecent } = await import('../src/recent-removal');

beforeEach(() => {
    remove.mockClear();
    forget.mockClear();
});

function fixture(linked = false) {
    const selected = { id: 'selected', storage: linked ? linkedFileStorage : null, path: linked ? 'link-a' : null };
    const other = { id: 'other', storage: null, path: null };
    const infos = new Map([['selected', selected], ['other', other]]);
    const removed: string[] = [];
    const save = mock((id: string): ReturnType<AppModel['fileInfos']['tryRemovePersisted']> => {
        infos.delete(id);
        removed.push(id);
        return 'removed';
    });
    const files = new Map<string, { active: boolean }>();
    const matchesPersisted = mock(() => true);
    const model = {
        fileInfos: {
            get: (id: string) => infos.get(id),
            matchesPersisted,
            tryRemovePersisted: save
        },
        files,
        settings: { canRemoveLatest: true }
    } as unknown as AppModel;
    return { model, infos, selected, other, files, save, removed, matchesPersisted };
}

test('cancelling removal touches neither the browser copy nor the file link', async () => {
    const f = fixture(true);
    expect(await removeRecent(f.model, 'selected', () => false)).toBe('cancelled');
    expect(remove).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(f.infos.get('other')).toBe(f.other);
    expect(f.save).not.toHaveBeenCalled();
});

test('an invalid legacy date cannot prevent an explicitly confirmed local removal', async () => {
    const f = fixture();
    Object.assign(f.selected, { openDate: new Date(NaN) });
    const pending = removeRecent(f.model, 'selected', () => true);
    expect(canRemove()).toBe(true);
    complete();
    expect(await pending).toBe('removed');
    expect(f.removed).toEqual(['selected']);
});

test('aborted durable deletion preserves both recents; retry publishes removal only after completion', async () => {
    const f = fixture(), first = removeRecent(f.model, 'selected', () => true);
    expect(f.infos.size).toBe(2);
    expect(f.save).not.toHaveBeenCalled();
    complete(new Error('transaction aborted'));
    await expect(first).rejects.toThrow('transaction aborted');
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(f.save).not.toHaveBeenCalled();
    const retry = removeRecent(f.model, 'selected', () => true);
    expect(canRemove()).toBe(true);
    complete();
    expect(await retry).toBe('removed');
    expect(f.removed).toEqual(['selected']);
    expect(f.infos.get('other')).toBe(f.other);
    expect(f.save).toHaveBeenCalledTimes(1);
});

test('failure to delete a linked browser copy keeps the original link and both recent entries', async () => {
    const f = fixture(true);
    const pending = removeRecent(f.model, 'selected', () => true);
    complete(new Error('transaction aborted'));
    await expect(pending).rejects.toThrow('transaction aborted');
    expect(forget).not.toHaveBeenCalled();
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(f.infos.get('other')).toBe(f.other);
    expect(f.save).not.toHaveBeenCalled();
});

async function failLinkCleanup() {
    const f = fixture(true);
    forget.mockRejectedValueOnce(new Error('link transaction aborted'));
    const pending = removeRecent(f.model, 'selected', () => true);
    expect(forget).not.toHaveBeenCalled();
    complete();
    const result = await pending;
    if (typeof result === 'string' || result.remaining !== 'link') throw new Error('Expected a pending link removal');
    expect(result.isCurrent()).toBe(true);
    return { ...f, retryLink: result.retry, isCurrent: result.isCurrent };
}

test('a failed link cleanup can be retried without deleting the browser copy again', async () => {
    const f = await failLinkCleanup();
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(f.save).not.toHaveBeenCalled();
    expect(await f.retryLink()).toBe('removed');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(forget.mock.calls.map(([path]) => path)).toEqual(['link-a', 'link-a']);
    expect(f.removed).toEqual(['selected']);
    expect(f.infos.get('other')).toBe(f.other);
    expect(f.save).toHaveBeenCalledTimes(1);
});

test('retry never removes a replacement link even if the same recent entry was updated in place', async () => {
    const f = await failLinkCleanup();
    f.selected.path = 'link-b';
    expect(f.isCurrent()).toBe(false);
    await expect(f.retryLink()).rejects.toThrow('vault changed');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledTimes(1);
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(f.save).not.toHaveBeenCalled();
});

test('a replacement recorded by a second page stops a fresh removal and a pending link retry', async () => {
    const fresh = fixture();
    fresh.matchesPersisted.mockReturnValueOnce(false);
    await expect(removeRecent(fresh.model, 'selected', () => true)).rejects.toThrow('vault changed');
    expect(remove).not.toHaveBeenCalled();
    const f = await failLinkCleanup();
    f.matchesPersisted.mockReturnValueOnce(false);
    await expect(f.retryLink()).rejects.toThrow('vault changed');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledTimes(1);
    expect(f.save).not.toHaveBeenCalled();
});

test('another page can replace the target while either browser database is opening', async () => {
    const first = fixture();
    const pending = removeRecent(first.model, 'selected', () => true);
    first.matchesPersisted.mockReturnValue(false);
    expect(canRemove).toThrow('vault changed');
    complete(new Error('vault changed'));
    await expect(pending).rejects.toThrow('vault changed');
    expect(first.save).not.toHaveBeenCalled();

    const linked = fixture(true);
    forget.mockImplementationOnce(async (_path, canForget) => {
        linked.matchesPersisted.mockReturnValue(false);
        canForget();
    });
    const removal = removeRecent(linked.model, 'selected', () => true);
    complete();
    await expect(removal).rejects.toThrow('vault changed');
    expect(linked.save).not.toHaveBeenCalled();
});

test('a later failure to save recents retries only that list after link cleanup succeeds', async () => {
    const f = await failLinkCleanup();
    f.save.mockReturnValueOnce('retry');
    const result = await f.retryLink();
    if (typeof result === 'string' || result.remaining !== 'recent') throw new Error('Expected a pending list update');
    expect(f.infos.get('selected')).toBe(f.selected);
    expect(result.isCurrent()).toBe(true);
    expect(await result.retry()).toBe('removed');
    expect(result.isCurrent()).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledTimes(2);
    expect(f.save).toHaveBeenCalledTimes(2);
    expect(f.removed).toEqual(['selected']);
    expect(f.infos.get('other')).toBe(f.other);
    await expect(result.retry()).rejects.toThrow('vault changed');
    expect(f.save).toHaveBeenCalledTimes(2);
});

test('policy revocation or record replacement before cache transaction denies deletion and recent publication', async () => {
    for (const reason of ['policy', 'replacement', 'open'] as const) {
        const f = fixture(), pending = removeRecent(f.model, 'selected', () => true);
        if (reason === 'policy') f.model.settings.canRemoveLatest = false;
        else if (reason === 'replacement') f.infos.set('selected', { ...f.selected });
        else f.files.set('selected', { active: true });
        expect(canRemove()).toBe(false);
        complete();
        await expect(pending).rejects.toThrow('vault changed');
        expect(f.save).not.toHaveBeenCalled();
        expect(f.removed).toEqual([]);
    }
});
