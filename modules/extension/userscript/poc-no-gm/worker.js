self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
const sites = JSON.parse('__SITE_ORIGINS__');

self.addEventListener('message', event => {
    const { data, source } = event;
    const port = event.ports[0];
    const index = sites.indexOf(data?.site);
    if (data?.kind !== 'handoff' || !port || index < 0 ||
        !/^[0-9a-f-]{36}$/.test(data.id) || source?.url !== `${location.origin}/relay.html#${data.id}/${index}`) return;

    event.waitUntil((async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const apps = clients.filter(client => {
            const url = new URL(client.url);
            return client.frameType !== 'nested' && url.origin === location.origin && url.pathname === '/';
        });
        if (apps.length === 0) throw new Error('No test App tab found. Open or reload the test App in the same Safari window and browsing mode, then retry.');
        if (apps.length > 1) throw new Error('More than one test App tab found. Close the extra App tabs and retry.');
        apps[0].postMessage({ kind: 'handoff', id: data.id, site: data.site }, [port]);
    })().catch(error => {
        const message = { kind: 'error', id: data.id, message: error.message };
        port.postMessage(message);
        port.close();
        const relay = new BroadcastChannel(`no-gm-poc:${data.id}`);
        relay.postMessage(message);
        relay.close();
    }));
});
