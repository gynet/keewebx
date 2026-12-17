import { expect, test } from 'bun:test';
import { h, render, type ContainerNode } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { Events } from 'framework/events';
import { registerStorageUi, useStorageExtensions } from '../src/storage-extensions';

// The probes render no DOM. Run the actual Preact commit and effect queues.
function container(): ContainerNode {
    const unexpected = (): never => { throw new Error('Unexpected DOM mutation'); };
    return {
        nodeType: 1, parentNode: null, firstChild: null, childNodes: [],
        insertBefore: unexpected, appendChild: unexpected, removeChild: unexpected
    };
}

for (const timing of ['child layout effect', 'microtask after commit']) {
    test(`provider refresh during ${timing} updates the first storage list`, async () => {
        const root = container();
        const initialListeners = Events.listenerCount('refresh');
        const provider = { name: 'sample', enabled: false };
        const unregister = registerStorageUi({ id: 'sample-ui', provider: provider.name, title: 'Sample' });
        const views: string[][] = [];
        function setEnabled(enabled: boolean) {
            provider.enabled = enabled;
            Events.emit('refresh');
        }
        function ProviderReady() {
            useLayoutEffect(() => {
                if (timing === 'child layout effect') setEnabled(true);
            }, []);
            return null;
        }
        function StorageList() {
            const extensions = useStorageExtensions();
            views.push(extensions.filter(item => item.provider === provider.name && provider.enabled).map(item => item.title));
            return h(ProviderReady, null);
        }
        try {
            await act(async () => {
                render(h(StorageList, null), root);
                if (timing === 'microtask after commit') {
                    await Promise.resolve();
                    setEnabled(true);
                }
            });
            expect(views[0]).toEqual([]);
            expect(views.at(-1)).toEqual(['Sample']);
            await act(() => setEnabled(false));
            expect(views.at(-1)).toEqual([]);
            await act(() => setEnabled(true));
            expect(views.at(-1)).toEqual(['Sample']);
            await act(unregister);
            expect(views.at(-1)).toEqual([]);
        } finally {
            await act(() => render(null, root));
            unregister();
        }
        expect(Events.listenerCount('refresh')).toBe(initialListeners);
    });
}
