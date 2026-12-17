import { defaultAppUrl, migrateAppUrl } from 'common/app-location';
import { matchesAppUrl } from 'common/app-url';
import { TypedEmitter } from 'tiny-typed-emitter';
import { BackendConnectionState } from 'common/backend-connection-state';
import { TransportBase } from './transport/transport-base';
import { TransportBrowserTab } from './transport/transport-browser-tab';
import {
    KeeWebConnectGetLoginsResponseEntry,
    KeeWebConnectRequest,
    KeeWebConnectResponse
} from './protocol/types';
import { KeeWebXEntryList, KeeWebXFeatures, ProtocolImpl } from './protocol/protocol-impl';
import { getIdentity } from './identity';
import { ProtocolError } from './protocol/protocol-error';
import { noop } from 'common/utils';

interface RequestQueueItem {
    request: KeeWebConnectRequest;
    resolve: (response: KeeWebConnectResponse) => void;
    reject: (error: Error) => void;
    timeout: number;
}

interface BackendEvents {
    'state-changed': () => void;
    'connect-finished': (error?: Error) => void;
}

class Backend extends TypedEmitter<BackendEvents> {
    private readonly _defaultKeeWebUrl = defaultAppUrl();
    private readonly _requestTimeoutMillis = 60000;
    private readonly _consoleLogStyle =
        'background: {}; color: #000; padding: 2px 4px 0; border-radius: 2px;';
    private readonly _consoleLogStyleIn = this._consoleLogStyle.replace('{}', '#825fe3');
    private readonly _consoleLogStyleOut = this._consoleLogStyle.replace('{}', '#15be5c');

    private _keeWebUrl: string | undefined = this._defaultKeeWebUrl;

    private _state = BackendConnectionState.Initializing;
    private _connectionError: string | undefined;
    private _transport: TransportBase | undefined;
    private _requestQueue: RequestQueueItem[] = [];
    private _currentRequest: RequestQueueItem | undefined;
    private _protocol: ProtocolImpl | undefined;
    private _paired = false;

    get state(): BackendConnectionState {
        return this._state;
    }
    private setState(state: BackendConnectionState) {
        if (this._state !== state) {
            this._state = state;
            this.emit('state-changed');
        }
    }

    get connectionError(): string | undefined {
        return this._connectionError;
    }

    get keeWebUrl() {
        return this._keeWebUrl || this._defaultKeeWebUrl;
    }

    init(): Promise<void> {
        return new Promise((resolve) => {
            chrome.storage.onChanged.addListener((changes) => this.storageChanged(changes));
            chrome.storage.local.get(['keeWebUrl'], (storageData) => {
                this._keeWebUrl = this.readConfiguredUrl(storageData.keeWebUrl);
                this.resetStateByConfig();
                resolve();
            });
        });
    }

    private readConfiguredUrl(value: string | undefined): string | undefined {
        const url = migrateAppUrl(value);
        if (url !== value) chrome.storage.local.set({ keeWebUrl: url });
        return url;
    }

    private async storageChanged(changes: { [prop: string]: chrome.storage.StorageChange }) {
        if (changes.keeWebUrl) {
            const url = this.readConfiguredUrl(changes.keeWebUrl.newValue);
            if (url === this._keeWebUrl) return;
            this._keeWebUrl = url;
        } else {
            return;
        }

        const transport = this._transport;
        const connecting = this.state === BackendConnectionState.Connecting;
        this._transport = undefined;
        this._protocol = undefined;
        transport?.removeAllListeners();
        this.resetStateByConfig();
        this.rejectPendingRequests('Config changed');
        if (connecting) this.emit('connect-finished', new Error('Config changed'));
        await transport?.disconnect();
    }

    async connect(): Promise<void> {
        if (this.state === BackendConnectionState.Connected) {
            return Promise.resolve();
        }
        if (this.state === BackendConnectionState.Connecting) {
            return new Promise((resolve, reject) =>
                this.once('connect-finished', (e) => {
                    e ? reject(e) : resolve();
                })
            );
        }

        this.rejectPendingRequests('Reconnecting');

        this._connectionError = undefined;
        this.setState(BackendConnectionState.Connecting);

        let transport: TransportBase | undefined;
        try {
            this.initTransport();

            transport = this._transport;
            if (!transport) {
                throw new Error('Transport not initialized');
            }
            const protocol = this._protocol;
            if (!protocol) {
                throw new Error('Protocol not initialized');
            }

            await transport.connect();
            if (transport !== this._transport) return;
            await protocol.changePublicKeys();
            if (transport !== this._transport) return;

            this.setState(BackendConnectionState.Connected);

            // Older apps do not know pairing; everything else still works.
            const paired = await getIdentity()
                .then((identity) => protocol.pair(identity))
                .then(
                    () => true,
                    () => false
                );

            if (transport !== this._transport) return;
            this._paired = paired;
            this.emit('connect-finished');
        } catch (e) {
            if (transport && transport !== this._transport) return;
            // eslint-disable-next-line no-console
            console.error('[KeeWebX Connect] backend.connect failed:', (<Error>e).message);

            this._connectionError = (<Error>e).message;
            this.setState(BackendConnectionState.Error);

            this.emit('connect-finished', <Error>e);
        }
    }

    private resetStateByConfig() {
        this._connectionError = undefined;
        this._paired = false;

        if (this._state !== undefined) {
            // eslint-disable-next-line no-console
            console.log('Config changed');
        }

        this.setState(BackendConnectionState.ReadyToConnect);
    }

    private initTransport() {
        this._transport = new TransportBrowserTab(this._keeWebUrl || this._defaultKeeWebUrl);

        this._transport.on('disconnected', () => {
            // eslint-disable-next-line no-console
            console.log('KeeWeb disconnected');

            if (this.state === BackendConnectionState.Connecting) {
                this._connectionError = chrome.i18n.getMessage('errorConnectionErrorWeb');
            } else {
                this._connectionError = chrome.i18n.getMessage('errorKeeWebDisconnected');
            }

            this.setState(BackendConnectionState.Error);

            this.rejectPendingRequests(this._connectionError);
        });

        this._transport.on('message', (msg) => this.transportMessage(msg));

        this._protocol = new ProtocolImpl({ request: (r) => this.request(r) });
    }

    private request(request: KeeWebConnectRequest): Promise<KeeWebConnectResponse> {
        return new Promise((resolve, reject) => {
            const timeout = self.setTimeout(() => {
                this._currentRequest = undefined;
                const errStr = chrome.i18n.getMessage('errorRequestTimeout');
                reject(new Error(errStr));
            }, this._requestTimeoutMillis);

            this._requestQueue.push({ request, resolve, reject, timeout });
            this.processRequestQueue();
        });
    }

    private processRequestQueue() {
        if (this._currentRequest || !this._requestQueue.length) {
            return;
        }
        if (this._state === BackendConnectionState.Connecting) {
            const { request } = this._requestQueue[0];
            const allowedWhileConnecting = request.action === 'change-public-keys';
            if (!allowedWhileConnecting) {
                return;
            }
        } else if (this._state !== BackendConnectionState.Connected) {
            return;
        }
        this._currentRequest = this._requestQueue.shift();
        if (this._currentRequest) {
            this.sendTransportRequest(this._currentRequest.request);
        }
    }

    private sendTransportRequest(request: KeeWebConnectRequest) {
        // eslint-disable-next-line no-console
        console.log('%c-> KW', this._consoleLogStyleOut, request);
        this._transport?.request(request);
    }

    private transportMessage(msg: KeeWebConnectResponse) {
        // eslint-disable-next-line no-console
        console.log('%c<- KW', this._consoleLogStyleIn, msg);

        switch (msg.action) {
            case 'database-locked':
            case 'database-unlocked':
                // Lets an open popup or side panel refresh.
                chrome.runtime.sendMessage({ webEvent: msg.action }).catch(noop);
                return;
            case 'attention-required':
                this.focusKeeWebTab();
                return;
        }

        if (this._currentRequest) {
            clearTimeout(this._currentRequest.timeout);
            this._currentRequest.resolve(msg);
            this._currentRequest = undefined;
        }

        this.processRequestQueue();
    }

    private rejectPendingRequests(error: string) {
        const err = new Error(error);
        if (this._currentRequest) {
            clearTimeout(this._currentRequest.timeout);
            this._currentRequest.reject(err);
            this._currentRequest = undefined;
        }
        for (const req of this._requestQueue) {
            req.reject(err);
        }
        this._requestQueue.length = 0;
    }

    private focusKeeWebTab() {
        this._transport?.focusKeeWeb();
    }

    checkConnection() {
        if (this.state === BackendConnectionState.Connected) {
            this._protocol?.ping().catch(noop);
        }
    }

    private async reconnect(): Promise<void> {
        // eslint-disable-next-line no-console
        console.log('[KeeWebX Connect] Stale session detected, reconnecting...');
        if (this._transport) {
            this._transport.removeAllListeners();
            await this._transport.disconnect();
            this._transport = undefined;
        }
        this._protocol = undefined;
        this.setState(BackendConnectionState.ReadyToConnect);
        await this.connect();
    }

    private async withAutoReconnect<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (e) {
            // A permission or lock denial must never reconnect to reload stored grants.
            if (e instanceof ProtocolError) throw e;
            const msg = (<Error>e).message || '';
            const isStaleSession =
                /(?:^|: )Client not connected: [A-Za-z0-9+/]+={0,2}$/.test(msg) ||
                msg.includes('decrypt') ||
                msg.includes('nonce') ||
                msg.includes('timeout') ||
                msg.includes('Timeout');
            if (isStaleSession) {
                await this.reconnect();
                if (!this._protocol) {
                    throw new Error('Reconnect failed');
                }
                return await fn();
            }
            throw e;
        }
    }

    async getLogins(url: string): Promise<KeeWebConnectGetLoginsResponseEntry[]> {
        this.checkConnection();
        if (!this._protocol) {
            throw new Error('Not connected');
        }
        return this.withAutoReconnect(() => this._protocol!.getLogins(url));
    }

    get paired(): boolean {
        return this._paired;
    }

    async features(): Promise<KeeWebXFeatures | undefined> {
        if (!this._protocol || !this._paired) {
            return undefined;
        }
        try {
            return await this.withAutoReconnect(() => this._protocol!.features());
        } catch (error) {
            // Only an explicitly unsupported command indicates an older app.
            if (!(error instanceof ProtocolError) && /(?:^|: )Handler not found: kwx-features$/.test((error as Error).message || '')) return undefined;
            throw error;
        }
    }

    async getEntries(url: string | undefined, query: string | undefined): Promise<KeeWebXEntryList> {
        if (!this._protocol) {
            throw new Error('Not connected');
        }
        return this.withAutoReconnect(() => this._protocol!.getEntries(url, query));
    }

    async getEntryFields(handle: string, fields: string[]): Promise<Record<string, string>> {
        if (!this._protocol) {
            throw new Error('Not connected');
        }
        return this.withAutoReconnect(() => this._protocol!.getEntryFields(handle, fields));
    }

    async lock(): Promise<void> {
        if (this._protocol) {
            await this.withAutoReconnect(() => this._protocol!.lockDatabase());
        }
    }

    async focusKeeWeb(): Promise<void> {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => matchesAppUrl(t.url, this.keeWebUrl));
        if (tab?.id) {
            await chrome.tabs.update(tab.id, { active: true });
            if (tab.windowId !== undefined) {
                await chrome.windows.update(tab.windowId, { focused: true });
            }
        }
    }

    async getTotp(url: string, title: string): Promise<string> {
        if (!this._protocol) {
            throw new Error('Not connected');
        }
        return this.withAutoReconnect(() => this._protocol!.getTotp(url, title));
    }

    async getAnyField(url: string, title: string): Promise<string> {
        if (!this._protocol) {
            throw new Error('Not connected');
        }
        return this.withAutoReconnect(() => this._protocol!.getAnyField(url, title));
    }
}

const backend = new Backend();

export { backend };
