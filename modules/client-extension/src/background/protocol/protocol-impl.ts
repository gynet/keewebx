/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */

import type {
    KeeWebConnectResponse,
    KeeWebConnectEncryptedResponse,
    KeeWebConnectGetDatabaseHashResponsePayload,
    KeeWebConnectGetDatabaseHashRequestPayload,
    KeeWebConnectLockDatabaseRequestPayload,
    KeeWebConnectGeneratePasswordRequest,
    KeeWebConnectGeneratePasswordResponsePayload,
    KeeWebConnectGetLoginsResponseEntry,
    KeeWebConnectGetLoginsRequestPayload,
    KeeWebConnectGetLoginsResponsePayload,
    KeeWebConnectGetTotpByUrlRequestPayload,
    KeeWebConnectGetTotpByUrlResponsePayload,
    KeeWebConnectGetAnyFieldRequestPayload,
    KeeWebConnectGetAnyFieldResponsePayload
} from './types';
import { toBase64 } from '../utils';
import {
    ConnectProtocol,
    type ProtocolRuntimeAdapter,
    type ProtocolTransportAdapter
} from './connect-protocol';
import { ProtocolError, ProtocolErrorCode } from './protocol-error';

export type {
    KeeWebXFeatures,
    KeeWebXEntry,
    KeeWebXEntryList,
    ProtocolRuntimeAdapter
} from './connect-protocol';

/** Keep legacy extension commands out of the userscript bundle. */
class ProtocolImpl extends ConnectProtocol {
    constructor(
        transport: ProtocolTransportAdapter,
        runtime: ProtocolRuntimeAdapter = {
            getVersion: () => chrome.runtime.getManifest().version,
            getMessage: (key) => chrome.i18n.getMessage(key)
        }
    ) {
        super(transport, runtime);
    }

    async getDatabaseHash(): Promise<string | undefined> {
        const requestPayload: KeeWebConnectGetDatabaseHashRequestPayload = {
            action: 'get-databasehash'
        };
        const request = this.makeEncryptedRequest(requestPayload);

        let response: KeeWebConnectResponse;
        try {
            response = await this.request(request);
        } catch (e) {
            if (e instanceof ProtocolError && e.code === ProtocolErrorCode.DatabaseNotOpened) {
                return undefined;
            }
            throw e;
        }

        const payload = <KeeWebConnectGetDatabaseHashResponsePayload>(
            this.decryptResponsePayload(request, <KeeWebConnectEncryptedResponse>response)
        );
        return payload.hash;
    }

    async generatePassword(): Promise<string> {
        const request: KeeWebConnectGeneratePasswordRequest = {
            action: 'generate-password',
            nonce: toBase64(this.generateNonce()),
            clientID: this._clientId
        };
        const response = await this.request(request);
        const payload = <KeeWebConnectGeneratePasswordResponsePayload>(
            this.decryptResponsePayload(request, <KeeWebConnectEncryptedResponse>response)
        );
        const password = payload.entries?.[0]?.password;
        if (!password) {
            throw new Error('Password was not generated');
        }
        return password;
    }

    async lockDatabase(): Promise<void> {
        const requestPayload: KeeWebConnectLockDatabaseRequestPayload = {
            action: 'lock-database'
        };
        const request = this.makeEncryptedRequest(requestPayload);

        try {
            const response = await this.request(request);
            this.decryptResponsePayload(request, <KeeWebConnectEncryptedResponse>response);
        } catch (e) {
            if (e instanceof ProtocolError && e.code === ProtocolErrorCode.DatabaseNotOpened) {
                return;
            }
            throw e;
        }
    }

    async getLogins(url: string): Promise<KeeWebConnectGetLoginsResponseEntry[]> {
        const requestPayload: KeeWebConnectGetLoginsRequestPayload = {
            action: 'get-logins',
            url
        };
        const request = this.makeEncryptedRequest(requestPayload);

        let response: KeeWebConnectEncryptedResponse;
        try {
            response = <KeeWebConnectEncryptedResponse>await this.request(request);
        } catch (e) {
            if (e instanceof ProtocolError && e.code === ProtocolErrorCode.NoMatches) {
                return [];
            }
            throw e;
        }

        const payload = <KeeWebConnectGetLoginsResponsePayload>(
            this.decryptResponsePayload(request, response)
        );

        return payload.entries;
    }

    async getTotp(url: string, title: string): Promise<string> {
        const requestPayload: KeeWebConnectGetTotpByUrlRequestPayload = {
            action: 'get-totp-by-url',
            url,
            title
        };
        const request = this.makeEncryptedRequest(requestPayload);

        const response = <KeeWebConnectEncryptedResponse>await this.request(request);

        const payload = <KeeWebConnectGetTotpByUrlResponsePayload>(
            this.decryptResponsePayload(request, response)
        );

        return payload.totp;
    }

    async getAnyField(url: string, title: string): Promise<string> {
        const requestPayload: KeeWebConnectGetAnyFieldRequestPayload = {
            action: 'get-any-field',
            url,
            title
        };
        const request = this.makeEncryptedRequest(requestPayload);

        const response = <KeeWebConnectEncryptedResponse>await this.request(request);

        const payload = <KeeWebConnectGetAnyFieldResponsePayload>(
            this.decryptResponsePayload(request, response)
        );

        return payload.value;
    }
}

/* eslint-enable @typescript-eslint/no-unsafe-enum-comparison */

export { ProtocolImpl };
