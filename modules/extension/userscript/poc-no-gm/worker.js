self.addEventListener('install', () => self.skipWaiting());
const sites = JSON.parse('__SITE_ORIGINS__');

self.addEventListener('message', event => {
    const { data, source } = event;
    const port = event.ports[0];
    const index = sites.indexOf(data?.site);
    if (data?.kind !== 'handoff' || !port || index < 0 ||
        !/^[0-9a-f-]{36}$/.test(data.id) || source?.url !== `${location.origin}/relay.html#${data.id}/${index}`) return;

    event.waitUntil((async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const apps = clients.filter(client => client.url === `${location.origin}/` && client.frameType === 'top-level');
        if (apps.length !== 1) throw new Error('Open exactly one test App tab, then try again.');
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
