declare global {
    interface Window {
        kwConnectBridgeInstalled: boolean;
    }
}

interface KeeWebConnectTabMessage {
    kwConnect?: string;
    kwConnection?: string;
}

// Autofill discovery can run on the app tab before a connection is attempted.
// Its listener and the app port bridge must be installed independently.
if (!window.kwConnectBridgeInstalled) {
    window.kwConnectBridgeInstalled = true;

    // The app posts a summary of its sync state; the toolbar badge shows it.
    window.addEventListener('message', (e: MessageEvent) => {
        const state = (e.data as { kwSyncState?: unknown } | null)?.kwSyncState;
        if (e.source === window && state && typeof state === 'object') {
            chrome.runtime.sendMessage({ action: 'sync-state', state }).catch(() => {});
        }
    });

    chrome.runtime.onConnect.addListener((port) => {
        if (port.sender?.id !== chrome.runtime.id) {
            return;
        }
        if (!port.name) {
            return;
        }

        // A file document can report "file://" through location.origin while
        // postMessage treats its origin as opaque. Both ends check the source window.
        const { protocol, origin } = window.location;
        const targetOrigin = protocol === 'file:' || origin === 'null' ? '*' : origin;

        const onWindowMessage = (e: MessageEvent) => {
            if (e.source !== window) {
                return;
            }
            if (targetOrigin !== '*' && e.origin !== targetOrigin) {
                return;
            }
            const data = e?.data as KeeWebConnectTabMessage;
            if (data?.kwConnect === 'response' && (!data.kwConnection || data.kwConnection === port.name)) {
                const { kwConnect: _kind, kwConnection: _connection, ...response } = e.data;
                port.postMessage(response);
            }
        };

        window.addEventListener('message', onWindowMessage);
        port.onDisconnect.addListener(() => {
            window.removeEventListener('message', onWindowMessage);
            window.postMessage({ kwConnect: 'disconnected', kwConnection: port.name }, targetOrigin);
        });
        port.onMessage.addListener((msg: KeeWebConnectTabMessage) => {
            window.postMessage({ ...msg, kwConnect: 'request', kwConnection: port.name }, targetOrigin);
        });
    });
}

export {};
