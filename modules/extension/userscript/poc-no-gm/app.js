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
let pending;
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

function close(session) {
    clearTimeout(session.timer);
    session.port.close();
    if (pending === session) pending = undefined;
}

function reply(session, data) {
    session.port.postMessage({ ...data, id: session.id });
}

function sendDemo(session) {
    if (pending !== session) return;
    const { user, password } = session.entry;
    reply(session, { kind: 'demo-account', user, password });
    log('Matched demo entry sent');
    close(session);
}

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

navigator.serviceWorker?.addEventListener('message', event => {
    const { data, source } = event;
    if (source?.scriptURL !== `${location.origin}/worker.js` ||
        data?.kind !== 'handoff' || !sites.includes(data.site) || event.ports.length !== 1) return;
    if (pending) {
        reply(pending, { kind: 'error', message: 'A newer attempt replaced this connection.' });
        close(pending);
    }
    const session = { id: data.id, site: data.site, port: event.ports[0], lookedUp: false };
    pending = session;
    session.timer = setTimeout(() => close(session), 60000);
    log(`Received port from worker (${document.visibilityState})`);

    session.port.onmessage = async ({ data: request }) => {
        if (pending !== session || request?.id !== session.id || request.kind !== 'lookup' || session.lookedUp) return;
        session.lookedUp = true;
        log(`Received demo lookup (${document.visibilityState})`);
        session.entry = entries.find(entry => new URL(entry.url).origin === session.site);
        if (!session.entry) {
            reply(session, { kind: 'no-match' });
            log('No entry matches the requesting origin');
            close(session);
            return;
        }
        try {
            const approved = await isApproved();
            if (pending !== session) return;
            if (approved) sendDemo(session);
            else {
                reply(session, { kind: 'error', message: 'Enable demo autofill in the test App first, then come back and tap Fill demo account again.' });
                close(session);
            }
        } catch (error) {
            reply(session, { kind: 'error', message: `App IndexedDB failed: ${error.message}` });
            close(session);
        }
    };

    reply(session, { kind: 'app-ready' });
    const channel = new BroadcastChannel(`no-gm-poc:${session.id}`);
    channel.postMessage('app-ready');
    channel.close();
});

addEventListener('pagehide', () => { if (pending) close(pending); });

void navigator.serviceWorker?.register('/worker.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => log('Local connection worker ready'))
    .catch(error => log(`Could not start the local worker: ${error.message}`));
