self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
const sites = JSON.parse('__SITE_ORIGINS__');

function appListening(client, id) {
    const channel = new MessageChannel();
    return new Promise(resolve => {
        function finish(ready) {
            clearTimeout(timer);
            channel.port1.close();
            resolve(ready);
        }
        const timer = setTimeout(() => finish(false), 1500);
        channel.port1.onmessage = ({ data }) => {
            if (data?.kind === 'app-present' && data.id === id) finish(true);
        };
        try { client.postMessage({ kind: 'check-app', id }, [channel.port2]); }
        catch { channel.port2.close(); finish(false); }
    });
}

async function findApp() {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const apps = clients.filter(client => {
        const url = new URL(client.url);
        return client.frameType !== 'nested' && url.origin === location.origin && url.pathname === '/';
    });
    if (apps.length > 1) throw new Error('More than one test App tab found. Close the extra App tabs and retry.');
    return apps[0];
}

self.addEventListener('message', event => {
    const { data, source } = event;
    const port = event.ports[0];
    const index = sites.indexOf(data?.site);
    if (!['handoff', 'focus-app'].includes(data?.kind) || index < 0 || !/^[0-9a-f-]{36}$/.test(data.id) || !source?.url) return;
    const relayUrl = new URL(source.url);
    if (relayUrl.origin !== location.origin || relayUrl.pathname !== '/relay.html') return;

    function tellRelay(kind, message) {
        try { source.postMessage({ kind, id: data.id, message }); }
        catch { /* Safari may have closed the temporary tab. */ }
    }

    if (data.kind === 'focus-app') {
        event.waitUntil((async () => {
            if (relayUrl.hash && relayUrl.hash !== `#${data.id}/${index}`) return;
            const app = await findApp();
            if (!app) throw new Error('No test App tab found.');
            await app.focus();
        })().catch(() => tellRelay('focus-denied', 'Safari could not switch to the App. Use the tab switcher to open the existing Test App.')));
        return;
    }
    if (!port) return;

    event.waitUntil((async () => {
        if (relayUrl.hash && relayUrl.hash !== `#${data.id}/${index}`) throw new Error('Temporary page does not match this request. Close it and retry from the login page.');
        tellRelay('worker-received', 'Worker received the request. Looking for the test App…');
        let app = await findApp();
        if (!app) throw new Error('No test App tab found. Open or reload the test App in the same Safari window and browsing mode, then retry.');
        tellRelay('app-found', 'Found the test App. If this page stays open, switch to the existing App tab once, then return to the login site.');
        void app.focus().catch(() => tellRelay('focus-denied', 'Safari could not switch to the App automatically. Tap Open Test App or use the tab switcher.'));
        const deadline = Date.now() + 35000;
        while (Date.now() < deadline) {
            if (app && await appListening(app, data.id)) {
                app.postMessage({ kind: 'handoff', id: data.id, site: data.site, expiresAt: deadline + 8000 }, [port]);
                tellRelay('port-sent', 'The test App has the request. Return to the login tab.');
                return;
            }
            if (!app) await new Promise(resolve => setTimeout(resolve, 1500));
            app = await findApp();
        }
        throw new Error('Found the test App tab, but it did not respond. Bring it to the foreground or reload it, then retry.');
    })().catch(error => {
        const message = { kind: 'error', id: data.id, message: error.message };
        tellRelay('error', message.message);
        port.postMessage(message);
        port.close();
    }));
});
