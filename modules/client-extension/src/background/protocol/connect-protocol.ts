import type {
    KeeWebConnectRequest,
    KeeWebConnectResponse,
    KeeWebConnectChangePublicKeysRequest,
    KeeWebConnectChangePublicKeysResponse,
    KeeWebConnectEncryptedRequest,
    KeeWebConnectEncryptedResponse,
    KeeWebConnectPingRequest,
    KeeWebConnectPingResponse
} from './types';
import { fromBase64, randomBase64, randomBytes, toBase64, utf8Bytes } from '../utils';
import { box as tweetnaclBox, sign as tweetnaclSign, type BoxKeyPair } from 'tweetnacl';
import { ProtocolError } from './protocol-error';

export interface KeeWebXFeatures {
    features: string[];
    locked: boolean;
    paired: boolean;
    canList: boolean;
    websiteOrigin?: string;
}

export interface KeeWebXEntry {
    handle: string;
    title: string;
    user: string;
    url: string;
    icon: string | null;
    customIcon: string | null;
    hasOtp: boolean;
}

export interface KeeWebXEntryList {
    locked: boolean;
    suggested: KeeWebXEntry[];
    items: KeeWebXEntry[];
}

export interface ProtocolTransportAdapter {
    request(request: KeeWebConnectRequest): Promise<KeeWebConnectResponse>;
}

export interface ProtocolRuntimeAdapter {
    getVersion(): string;
    getMessage(key: string): string;
    /** Set to false to suppress plaintext logging even when the global debug flag is enabled. */
    allowDebug?: boolean;
}

declare global {
    interface Window {
        logDecryptedPayload: boolean;
    }
}

/** Shared handshake and encrypted operations used by the userscript and browser extension. */
export class ConnectProtocol {
    private readonly _keySize = 24;

    protected readonly _clientId: string;
    private readonly _runtime: ProtocolRuntimeAdapter;
    private _transport: ProtocolTransportAdapter;
    private _keys: BoxKeyPair;
    private _keewebPublicKey: Uint8Array | undefined;
    private _connectedAppName: string | undefined;

    constructor(transport: ProtocolTransportAdapter, runtime: ProtocolRuntimeAdapter) {
        this._transport = transport;
        this._runtime = runtime;
        this._clientId = randomBase64(this._keySize);
        this._keys = tweetnaclBox.keyPair();
    }

    protected generateNonce(): Uint8Array {
        return randomBytes(this._keySize);
    }

    protected makeEncryptedRequest(payload: KeeWebConnectRequest): KeeWebConnectEncryptedRequest {
        if (
            this._runtime.allowDebug !== false &&
            ((typeof window !== 'undefined' && window.logDecryptedPayload) ||
                (typeof self !== 'undefined' && self.logDecryptedPayload))
        ) {
            // eslint-disable-next-line no-console
            console.log('Request payload', payload);
        }

        const json = JSON.stringify(payload);
        const data = utf8Bytes(json);

        const nonce = this.generateNonce();

        if (!this._keewebPublicKey) {
            throw new Error('KeeWeb public key is not set');
        }

        const encrypted = tweetnaclBox(data, nonce, this._keewebPublicKey, this._keys.secretKey);

        return {
            action: payload.action,
            message: toBase64(encrypted),
            nonce: toBase64(nonce),
            clientID: this._clientId
        };
    }

    private static fieldFromBase64(base64: string, fieldName: string): Uint8Array {
        if (!base64) {
            throw new Error(`Empty value ${fieldName}: expected base64`);
        }
        try {
            return fromBase64(base64);
        } catch {
            throw new Error(`Bad value ${fieldName}: failed to decode base64`);
        }
    }

    protected decryptResponsePayload(
        request: { nonce: string },
        response: KeeWebConnectEncryptedResponse
    ): KeeWebConnectResponse | undefined {
        if (!response.message) {
            return undefined;
        }

        ConnectProtocol.validateNonce(request.nonce, response.nonce);

        const message = ConnectProtocol.fieldFromBase64(response.message, 'message');
        const nonce = ConnectProtocol.fieldFromBase64(response.nonce, 'nonce');

        if (!this._keewebPublicKey) {
            throw new Error('KeeWeb public key is not set');
        }

        const data = tweetnaclBox.open(message, nonce, this._keewebPublicKey, this._keys.secretKey);

        if (!data) {
            throw new Error('Error decrypting data');
        }

        const json = new TextDecoder().decode(data);
        const payload = <KeeWebConnectEncryptedResponse>JSON.parse(json);

        if (
            this._runtime.allowDebug !== false &&
            ((typeof window !== 'undefined' && window.logDecryptedPayload) ||
                (typeof self !== 'undefined' && self.logDecryptedPayload))
        ) {
            // eslint-disable-next-line no-console
            console.log('Response payload', payload);
        }

        if (!payload) {
            throw new Error('Empty response payload');
        }
        if (payload.nonce !== response.nonce) {
            throw new Error("Response nonce doesn't match");
        }

        return this.checkResponseError(payload);
    }

    private static validateNonce(nonce: string, incrementedNonce: string) {
        const nonceData = fromBase64(nonce);

        // from libsodium/utils.c, like it is in KeePassXC
        let i = 0;
        let c = 1;
        for (; i < nonceData.length; ++i) {
            c += nonceData[i];
            nonceData[i] = c;
            c >>= 8;
        }

        const expected = toBase64(nonceData);

        if (expected !== incrementedNonce) {
            throw new Error('Bad nonce in response');
        }
    }

    protected async request(request: KeeWebConnectRequest): Promise<KeeWebConnectResponse> {
        const response = await this._transport.request(request);
        return this.checkResponseError(response);
    }

    private checkResponseError(response: KeeWebConnectResponse): KeeWebConnectResponse {
        if (response.error) {
            if (response.keeWebConnectError) {
                const locErr = this._runtime.getMessage(response.keeWebConnectError);
                throw new Error(locErr);
            } else {
                const locErr = this._runtime.getMessage('errorAppReturnedError');
                if (response.errorCode) {
                    const errCodeStr = `[code=${response.errorCode}] `;
                    const resErr = `${errCodeStr}${response.error}`;
                    throw new ProtocolError(`${locErr}: ${resErr}`, response.errorCode);
                } else {
                    throw new Error(`${locErr}: ${response.error}`);
                }
            }
        }
        return response;
    }

    get connectedAppName(): string | undefined {
        return this._connectedAppName;
    }

    async ping(): Promise<void> {
        const request: KeeWebConnectPingRequest = { action: 'ping', data: randomBase64(10) };
        const response = <KeeWebConnectPingResponse>await this.request(request);
        if (response.data !== request.data) {
            throw new Error('Ping data is different');
        }
    }

    async changePublicKeys(): Promise<void> {
        const request: KeeWebConnectChangePublicKeysRequest = {
            action: 'change-public-keys',
            // On-the-wire identifier: MUST remain 'KeeWeb Connect' for
            // protocol compat with the app-side whitelist in
            // modules/vault/src/extensions/core/connect/protocol-impl.ts
            // (isKeeWebConnect() and UI extension-names registry).
            // Renaming this breaks the change-public-keys handshake.
            extensionName: 'KeeWeb Connect',
            version: this._runtime.getVersion(),
            publicKey: toBase64(this._keys.publicKey),
            nonce: toBase64(this.generateNonce()),
            clientID: this._clientId
        };
        const response = <KeeWebConnectChangePublicKeysResponse>await this.request(request);
        ConnectProtocol.validateNonce(request.nonce, response.nonce);
        const publicKey = ConnectProtocol.fieldFromBase64(response.publicKey, 'publicKey');
        if (publicKey.length !== tweetnaclBox.publicKeyLength) {
            throw new Error('Bad publicKey length: expected 32 bytes');
        }
        this._keewebPublicKey = publicKey;
        this._connectedAppName = response.appName;
    }

    // ---- KeeWebX additions (the app answers "Handler not found" if older) ----

    private async encryptedCall<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
        const request = this.makeEncryptedRequest(<KeeWebConnectRequest>{ action, ...fields });
        const response = <KeeWebConnectEncryptedResponse>await this.request(request);
        return <T>(<unknown>this.decryptResponsePayload(request, response));
    }

    /**
     * Proves this extension holds its identity key by signing both public
     * keys of this session. Returns whether the app already knows the key.
     */
    async pair(identity: { publicKey: Uint8Array; secretKey: Uint8Array }): Promise<boolean> {
        if (!this._keewebPublicKey) {
            throw new Error('KeeWeb public key is not set');
        }
        const signed = new Uint8Array([
            ...utf8Bytes('kwx-pair-v1'),
            ...this._keys.publicKey,
            ...this._keewebPublicKey
        ]);
        const signature = tweetnaclSign.detached(signed, identity.secretKey);
        const payload = await this.encryptedCall<{ known?: boolean }>('kwx-pair', {
            identityKey: toBase64(identity.publicKey),
            signature: toBase64(signature)
        });
        return !!payload.known;
    }

    features(): Promise<KeeWebXFeatures> {
        return this.encryptedCall<KeeWebXFeatures>('kwx-features');
    }

    getEntries(url: string | undefined, query: string | undefined): Promise<KeeWebXEntryList> {
        return this.encryptedCall<KeeWebXEntryList>('kwx-get-entries', { url, query });
    }

    async getEntryFields(handle: string, fields: string[]): Promise<Record<string, string>> {
        const payload = await this.encryptedCall<{ values: Record<string, string> }>('kwx-get-entry-fields', {
            handle,
            fields
        });
        return payload.values;
    }
}
