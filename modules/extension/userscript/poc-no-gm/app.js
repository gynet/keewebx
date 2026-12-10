const sites = JSON.parse('__SITE_ORIGINS__');
const entries = [
    { url: `${sites[0]}/example-login`, user: 'demo-a@example.invalid', password: 'fixture-a-only' },
    { url: `${sites[1]}/example-login`, user: 'demo-b@example.invalid', password: 'fixture-b-only' }
];
const grantKey = 'demo-autofill-enabled';
const allow = document.querySelector('#allow');
const forget = document.querySelector('#forget');
const status = document.querySelector('#status');
const events = document.querySelector('#events');
const log = text => { events.textContent += `${new Date().toISOString()} ${text}\n`; };

const database = new Promise((resolve, reject) => {
    const request = indexedDB.open('keewebx-no-gm-connect-poc', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('settings');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

async function grant(mode, operation) {
    const db = await database;
    return new Promise((resolve, reject) => {
        const transaction = db.transaction('settings', mode);
        const request = operation(transaction.objectStore('settings'));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
    });
}
const isApproved = () => grant('readonly', store => store.get(grantKey));

async function refresh() {
    const approved = await isApproved();
    status.textContent = approved ? 'Demo autofill enabled. Go to a test login page and tap Fill demo account.' : 'Demo autofill is disabled. Enable it here before testing.';
    allow.hidden = allow.disabled = Boolean(approved);
    forget.hidden = !approved;
    forget.disabled = !approved;
}
void refresh().catch(error => { status.textContent = `IndexedDB failed: ${error.message}`; });

allow.addEventListener('click', async event => {
    if (!event.isTrusted || allow.disabled) return;
    allow.disabled = true;
    try {
        await grant('readwrite', store => store.put(true, grantKey));
        await refresh();
    } catch (error) {
        status.textContent = `Could not save approval: ${error.message}`;
        allow.disabled = false;
    }
});

forget.addEventListener('click', async event => {
    if (!event.isTrusted) return;
    forget.disabled = true;
    try {
        await grant('readwrite', store => store.delete(grantKey));
        await refresh();
        log('Approval removed');
    } catch (error) {
        status.textContent = `Could not remove approval: ${error.message}`;
        forget.disabled = false;
    }
});

navigator.serviceWorker?.addEventListener('message', async event => {
    const { data, source } = event;
    if (source?.scriptURL !== `${location.origin}/worker.js` || event.ports.length !== 1) return;

    const port = event.ports[0];
    if (data?.kind === 'check-app') {
        port.postMessage({ kind: 'app-present', id: data.id });
        port.close();
        return;
    }
    if (data?.kind !== 'handoff' || !sites.includes(data.site)) { port.close(); return; }
    const reply = message => {
        if (Date.now() < data.expiresAt) port.postMessage({ ...message, id: data.id });
    };
    try {
        if (Date.now() >= data.expiresAt) return;
        log(`Accepted port and lookup (${document.visibilityState})`);
        reply({ kind: 'app-ready' });
        const channel = new BroadcastChannel(`no-gm-poc:${data.id}`);
        channel.postMessage('app-ready');
        channel.close();

        const entry = entries.find(entry => new URL(entry.url).origin === data.site);
        if (!entry) {
            reply({ kind: 'no-match' });
            log('No entry matches the requesting origin');
        } else if (await isApproved()) {
            reply({ kind: 'demo-account', user: entry.user, password: entry.password });
            log('Matched demo entry sent');
        } else {
            reply({ kind: 'error', message: 'Enable demo autofill in the test App first, then come back and tap Fill demo account again.' });
        }
    } catch (error) {
        reply({ kind: 'error', message: `App could not process the request: ${error.message}` });
    } finally {
        port.close();
    }
});

let preparingWorker;
function prepareWorker() {
    if (preparingWorker || document.hidden || !navigator.serviceWorker) return;
    preparingWorker = navigator.serviceWorker.register('/worker.js')
        .then(() => navigator.serviceWorker.ready)
        .then(() => log('Local connection worker ready'))
        .catch(error => log(`Could not start the local worker: ${error.message}`))
        .finally(() => { preparingWorker = undefined; });
}
addEventListener('pageshow', prepareWorker);
document.addEventListener('visibilitychange', prepareWorker);
prepareWorker();
