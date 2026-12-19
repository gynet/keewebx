import { expect, mock, test } from 'bun:test';
import { inviteEditor, type CatalogProgress } from '../network/catalog-invitation';

type Session = Parameters<typeof inviteEditor>[0];

function attempt(invitation?: string) {
    const abort = new AbortController();
    const handle = Promise.withResolvers<Awaited<ReturnType<Session['pair']>>>();
    const stop = mock(() => {});
    const accept = mock(async () => {});
    const views: CatalogProgress[] = [];
    let events: Parameters<Session['pair']>[1];
    const result = inviteEditor({
        signal: abort.signal,
        pair(text, next) {
            expect(text).toBe(invitation);
            events = next;
            return handle.promise;
        }
    }, invitation, view => views.push(view));
    async function ready() {
        handle.resolve({ stop, accept: invitation ? undefined : accept });
        await handle.promise;
    }
    return { abort, ready, handle, accept, stop, views, result, events: events! };
}

for (const early of [true, false]) {
    test(`a comparison arriving ${early ? 'before' : 'after'} startup allows exactly one confirmation`, async () => {
        const h = attempt();
        h.events.invite('invitation');
        if (!early) await h.ready();
        h.events.compare('shown');
        if (early) await h.ready();
        const action = h.views.at(-1);
        if (action?.kind !== 'compare' || !action.accept) throw Error('expected owner action');
        action.accept();
        action.accept();
        h.events.invite('late');
        h.events.compare('duplicate');
        expect(h.accept).toHaveBeenCalledTimes(1);
        expect(h.views.map(item => item.kind)).toEqual(['invite', 'compare', 'connecting']);
        h.events.complete('pending');
        await h.result;
    });
}

test('the other editor only sees the code and waits for local completion', async () => {
    const h = attempt('catalog');
    await h.ready();
    h.events.compare('shown');
    expect(h.views).toEqual([{ kind: 'compare', code: 'shown', accept: undefined }]);
    h.events.complete('pending');
    await h.result;
    expect(h.accept).not.toHaveBeenCalled();
});

test('closing before startup drops late events and stops the returned handle', async () => {
    const h = attempt();
    h.abort.abort(Error('panel closed'));
    await expect(h.result).rejects.toThrow('panel closed');
    h.events.invite('late');
    h.events.compare('late');
    await h.ready();
    expect(h.views).toEqual([]);
    expect(h.stop).toHaveBeenCalledTimes(1);
});

test('closing while the code is visible invalidates the previous action', async () => {
    const h = attempt();
    await h.ready();
    h.events.compare('shown');
    const action = h.views[0];
    if (action.kind !== 'compare' || !action.accept) throw Error('expected owner action');
    h.abort.abort(Error('offline'));
    action.accept();
    h.events.complete('late');
    await expect(h.result).rejects.toThrow('offline');
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalledTimes(1);
});

test('a failed startup or a rejected confirmation releases the pending task', async () => {
    const first = attempt();
    first.handle.reject(Error('startup'));
    await expect(first.result).rejects.toThrow('catalog invitation failed');
    const second = attempt();
    second.accept.mockRejectedValueOnce(Error('interrupted'));
    await second.ready();
    second.events.compare('shown');
    const action = second.views[0];
    if (action.kind !== 'compare' || !action.accept) throw Error('expected owner action');
    action.accept();
    await expect(second.result).rejects.toThrow('catalog invitation failed');
});
