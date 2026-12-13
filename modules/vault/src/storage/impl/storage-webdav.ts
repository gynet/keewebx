import * as kdbxweb from 'kdbxweb';
import { StorageBase } from 'storage/storage-base';
import { WebDavTransportError, webDavMoveRejected, webDavWriteNeedsEtag, webDavWriteUnverified } from 'storage/webdav-errors';
import { IdGenerator } from 'util/generators/id-generator';
import { Locale } from 'util/locale';
import { sessionPolicy, authUnreachable, type BrowserAuth } from 'vault/extensions/core/authentication';
import {
    AESGCM_PREFIX,
    encryptWebDavPassword,
    decryptWebDavPassword
} from 'comp/crypto/webdav-cred-crypto';

interface WebDavStat {
    rev: string;
    etag?: string;
    path?: string;
}

interface WebDavError {
    notFound?: boolean;
    revConflict?: boolean;
    toString(): string;
}

interface WebDavConnection {
    path: string;
    auth?: BrowserAuth;
    user?: string | null;
    password?: string | null;
    signal?: AbortSignal;
}

interface WebDavRequestConfig extends WebDavConnection {
    op: string;
    method: string;
    data?: ArrayBuffer;
    headers?: Record<string, string>;
    discardBody?: boolean;
}

interface WebDavResponse {
    headers: Headers;
    data?: ArrayBuffer;
}

function strongEtag(headers: Headers): string | undefined {
    const value = headers.get('ETag');
    return value && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) && value.endsWith('"') ? value : undefined;
}

function revisionConflict(): WebDavError {
    return { revConflict: true, toString: () => 'Revision conflict' };
}

function davIfTag(url: URL, etag: string): string {
    return '<' + url.pathname + url.search + '> ([' + etag + '])';
}

function sameBytes(first: ArrayBuffer, second: ArrayBuffer): boolean {
    if (first.byteLength !== second.byteLength) return false;
    const right = new Uint8Array(second);
    return new Uint8Array(first).every((byte, index) => byte === right[index]);
}

interface FileOpts {
    auth?: BrowserAuth;
    user?: string;
    password?: string;
    encpass?: string;
    encpassSalt?: string;
    encpassKey?: 'key-file';
}

function connection(path: string, opts: FileOpts | null, signal?: AbortSignal): WebDavConnection {
    return { path, auth: opts?.auth, user: opts?.user, password: opts?.password, signal };
}

function checkSignature(data: ArrayBuffer): void {
    const view = new DataView(data);
    if (data.byteLength < 8 || view.getUint32(0, true) !== kdbxweb.Consts.Signatures.FileMagic ||
        view.getUint32(4, true) !== kdbxweb.Consts.Signatures.Sig2Kdbx) {
        throw new Error('InvalidSig: expected a KDBX file');
    }
}

/** Probe just the signature, even when the server splits it across chunks. */
async function probeVault(response: Response): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return checkSignature(await response.arrayBuffer());
    const prefix = new Uint8Array(8);
    try {
        for (let offset = 0; offset < prefix.length;) {
            const { done, value } = await reader.read();
            if (done) break;
            const part = value.subarray(0, prefix.length - offset);
            prefix.set(part, offset);
            offset += part.length;
        }
        checkSignature(prefix.buffer);
    } finally { void reader.cancel().catch(() => {}); }
}

type WebDavFile = { uuid: string; db?: { credentials?: { keyFileHash?: kdbxweb.ProtectedValue } } };

class StorageWebDav extends StorageBase {
    name = 'webdav';
    icon = 'server';
    enabled = true;
    uipos = 10;

    /** Check the same read request used to open a vault without retaining its bytes. */
    async testConnection(path: string, opts: FileOpts, signal: AbortSignal): Promise<void> {
        await this.request({ ...connection(path, opts, signal), op: 'Test connection', method: 'GET', discardBody: true });
    }

    /** A strong ETag binds explicit replacement consent to the inspected destination. */
    async inspectSaveDestination(path: string, opts: FileOpts, signal: AbortSignal): Promise<string | null> {
        try {
            const { headers } = await this.request({ ...connection(path, opts, signal), op: 'SaveAs:inspect', method: 'HEAD' });
            const etag = strongEtag(headers);
            if (!etag) throw new Error('This server does not expose a strong ETag. Choose a new filename to avoid an unsafe overwrite.');
            if (opts.auth) await this.testConnection(path, opts, signal);
            return etag;
        } catch (error) {
            if ((error as WebDavError).notFound) return null;
            throw error;
        }
    }

    /** Save a verified encrypted copy before changing the vault's binding. */
    saveAs(path: string, opts: FileOpts, data: ArrayBuffer, etag: string | null, signal: AbortSignal,
        callback: (error?: unknown, rev?: string) => void): void {
        const config = connection(path, opts, signal);
        const headers: Record<string, string> = etag === null ? { 'If-None-Match': '*' } : { 'If-Match': etag };
        this.confirmedWrite(config, data, () => this.request({
            ...config, op: 'SaveAs:put', method: 'PUT', data, headers
        })).then(stat => callback(null, stat.rev), callback);
    }

    needShowOpenConfig(): boolean {
        return true;
    }

    getOpenConfig(): { fields: Array<Record<string, unknown>> } {
        return {
            fields: [
                {
                    id: 'path',
                    title: 'openUrl',
                    desc: 'openUrlDesc',
                    type: 'text',
                    required: true,
                    pattern: '^https://.+'
                },
                {
                    id: 'user',
                    title: 'openUser',
                    desc: 'openUserDesc',
                    placeholder: 'openUserPlaceholder',
                    type: 'text'
                },
                {
                    id: 'password',
                    title: 'openPass',
                    desc: 'openPassDesc',
                    placeholder: 'openPassPlaceholder',
                    type: 'password'
                }
            ]
        };
    }

    getSettingsConfig(): { fields: Array<Record<string, unknown>> } {
        return {
            fields: [
                {
                    id: 'webdavSaveMethod',
                    title: 'webdavSaveMethod',
                    desc: 'Use direct PUT only with a WebDAV server that enforces If-Match.',
                    type: 'select',
                    value:
                        (this.appSettings as unknown as Record<string, unknown>)
                            .webdavSaveMethod || 'default',
                    options: { default: 'webdavSaveMove', put: 'webdavSavePut' }
                },
                {
                    id: 'webdavStatReload',
                    title: 'webdavStatReload',
                    type: 'checkbox',
                    value: !!(this.appSettings as unknown as Record<string, unknown>)
                        .webdavStatReload
                }
            ]
        };
    }

    applySetting(key: string, value: unknown): void {
        (this.appSettings as unknown as Record<string, unknown>)[key] = value;
    }

    load(path: string, opts: FileOpts | null,
        callback: ((error: WebDavError | string | null, data?: ArrayBuffer, stat?: WebDavStat | null) => void) | null
    ): void {
        this.readVault(connection(path, opts)).then(({ data, stat }) => callback?.(null, data, stat),
            error => callback?.(error));
    }

    stat(path: string, opts: FileOpts | null,
        callback: ((error: WebDavError | string | null, stat?: WebDavStat | null) => void) | null
    ): void {
        this.readStat(connection(path, opts)).then(stat => callback?.(null, stat), error => callback?.(error));
    }

    save(path: string, opts: FileOpts | null, data: ArrayBuffer,
        callback: ((error: WebDavError | string | null, stat?: WebDavStat | null) => void) | null,
        rev?: string, canContinue?: () => boolean
    ): void {
        this.saveVault(connection(path, opts), data, rev, canContinue).then(stat => callback?.(null, stat),
            error => callback?.(error));
    }

    private async readVault(config: WebDavConnection) {
        const { headers, data } = await this.request({ ...config, op: 'Load', method: 'GET' });
        if (!data) throw new Error('No WebDAV data');
        const stat = await this.revision(headers, this.appSettings.webdavStatReload ? data : undefined);
        return { data, stat };
    }

    private async readStat(config: WebDavConnection): Promise<WebDavStat> {
        if (this.appSettings.webdavStatReload) return (await this.readVault(config)).stat;
        const { headers } = await this.request({ ...config, op: 'Stat', method: 'HEAD' });
        return this.revision(headers);
    }

    private async revision(headers: Headers, data?: ArrayBuffer): Promise<WebDavStat> {
        const etag = strongEtag(headers);
        if (data?.byteLength) {
            const digest = await kdbxweb.CryptoEngine.sha256(data);
            return { rev: kdbxweb.ByteUtils.bytesToHex(digest), etag };
        }
        const rev = etag ?? headers.get('Last-Modified');
        if (!rev) throw new Error((Locale as unknown as Record<string, string>).webdavNoLastModified);
        return { rev, etag };
    }

    private async saveVault(config: WebDavConnection, data: ArrayBuffer,
        expected: string | undefined, canContinue?: () => boolean): Promise<WebDavStat> {
        const checkCurrent = () => {
            if (canContinue?.() === false) throw new Error('The WebDAV save was canceled.');
        };
        checkCurrent();
        let target: WebDavStat | undefined;
        try {
            target = await this.readStat(config);
        } catch (error) {
            if (!(error as WebDavError).notFound) throw error;
        }
        checkCurrent();
        const targetTag = target?.etag;
        if (target && target.rev !== expected) throw revisionConflict();
        if (target && !targetTag) throw new Error(webDavWriteNeedsEtag);
        if (!targetTag || this.appSettings.webdavSaveMethod === 'put') {
            const headers: Record<string, string> = targetTag ? { 'If-Match': targetTag } : { 'If-None-Match': '*' };
            return this.confirmedWrite(config, data, () => this.request({
                ...config, op: 'Save:put', method: 'PUT', data, headers
            }), checkCurrent);
        }

        const destination = new URL(config.path, location.href);
        destination.hash = '';
        const temporary = new URL(destination);
        temporary.pathname = temporary.pathname.replace(/[^/]+$/, name => '.' + name + '.' + IdGenerator.uuid());
        if (temporary.pathname === destination.pathname) throw new Error('Choose a WebDAV file URL.');
        const staged = { ...config, path: temporary.href };
        const { headers: tempHeaders } = await this.request({
            ...staged, op: 'Save:stage', method: 'PUT', data, headers: { 'If-None-Match': '*' }
        });
        const tag = strongEtag(tempHeaders);
        try {
            checkCurrent();
            // Scope each tag to its resource. Some DAV servers check HTTP If-Match
            // against both resources in MOVE, even though it applies to the source.
            const targetCondition = davIfTag(destination, targetTag);
            const headers: Record<string, string> = {
                Destination: destination.href,
                Overwrite: 'T',
                If: tag ? targetCondition + ' ' + davIfTag(temporary, tag) : targetCondition
            };
            return await this.confirmedWrite(config, data, () => this.request({
                ...staged, op: 'Save:move', method: 'MOVE', headers
            }), checkCurrent);
        } catch (error) {
            if (tag) await this.request({
                ...staged, op: 'Save:clean', method: 'DELETE', headers: { 'If-Match': tag }
            }).catch(() => {});
            if ((error as WebDavError).revConflict) {
                checkCurrent();
                const latest = await this.readStat(config).catch(() => undefined);
                checkCurrent();
                if (latest && latest.rev === target?.rev && latest.etag === targetTag) {
                    throw new Error(webDavMoveRejected);
                }
            }
            throw error;
        }
    }

    private async confirmedWrite(config: WebDavConnection,
        data: ArrayBuffer, write: () => Promise<WebDavResponse>, checkCurrent?: () => void): Promise<WebDavStat> {
        let uncertain: unknown;
        try {
            await write();
        } catch (error) {
            if (!(error instanceof WebDavTransportError) || config.signal?.aborted) throw error;
            uncertain = error;
        }
        checkCurrent?.();
        const result = await this.readVault(config).catch(error => { throw uncertain ?? error; });
        checkCurrent?.();
        if (!sameBytes(result.data, data)) throw uncertain ?? new Error(webDavWriteUnverified);
        return result.stat;
    }

    async fileOptsToStoreOpts(
        opts: FileOpts,
        file: WebDavFile,
        passwordHash?: Uint8Array
    ): Promise<FileOpts> {
        const result: FileOpts = { user: opts.user, encpass: opts.encpass };
        if (opts.auth !== undefined) result.auth = opts.auth;
        if (opts.password) {
            const keyFileHash = !passwordHash ? file.db?.credentials?.keyFileHash?.getBinary() : undefined;
            try {
                const hash = passwordHash ?? keyFileHash;
                if (hash) {
                    const encrypted = await encryptWebDavPassword(opts.password, hash, file.uuid);
                    if (encrypted) {
                        result.encpass = encrypted;
                        result.encpassSalt = file.uuid;
                        if (keyFileHash) result.encpassKey = 'key-file';
                        return result;
                    }
                }
            } finally { keyFileHash?.fill(0); }
            // Legacy fallback has no public salt: publishing its XOR key would expose
            // the password. Key-file-only databases use authenticated encryption above.
            // Fallback to XOR if no passwordHash or crypto.subtle unavailable
            const encpass = this._xorString(opts.password, file.uuid);
            result.encpass = btoa(encpass);
        }
        return result;
    }

    /** Recover connection credentials before HEAD/GET; cached vault bytes are optional. */
    async prepareOpenOpts(opts: FileOpts, password: kdbxweb.ProtectedValue | null, keyFile?: ArrayBuffer | Uint8Array | null): Promise<FileOpts> {
        // Older records lack the UUID salt. They retain the cache-based migration
        // path; opening that database rewrites its connection options with a salt.
        if (!opts.encpass || !opts.encpassSalt) return { ...opts };
        let hash: Uint8Array | undefined;
        try {
            const credentials = opts.encpassKey === 'key-file' ? new kdbxweb.Credentials(null, keyFile) : undefined;
            if (credentials) await credentials.ready;
            else if (password) hash = new Uint8Array(await password.getHash());
            const decoded = await this.storeOptsToFileOpts({ ...opts }, { uuid: opts.encpassSalt, db: { credentials } }, hash);
            if (decoded.password === undefined) {
                throw Object.assign(new Error('Could not unlock saved WebDAV credentials.'), { code: 'InvalidKey' });
            }
            return decoded;
        } finally { hash?.fill(0); }
    }

    async storeOptsToFileOpts(
        opts: FileOpts,
        file: WebDavFile,
        passwordHash?: Uint8Array
    ): Promise<FileOpts> {
        const result: FileOpts = { user: opts.user, password: opts.password };
        if (opts.auth !== undefined) result.auth = opts.auth;
        if (opts.encpass) {
            if (opts.encpass.startsWith(AESGCM_PREFIX)) {
                // New AES-GCM format
                const keyFileHash = opts.encpassKey === 'key-file' ? file.db?.credentials?.keyFileHash?.getBinary() : undefined;
                const hash = opts.encpassKey === 'key-file' ? keyFileHash : passwordHash;
                try {
                    if (hash) {
                        result.password = await decryptWebDavPassword(opts.encpass, hash, file.uuid) ?? undefined;
                    } else {
                        result.password = undefined;
                    }
                } finally { keyFileHash?.fill(0); }
            } else {
                // Legacy XOR format -- decrypt
                const encpass = atob(opts.encpass);
                result.password = this._xorString(encpass, file.uuid);
                // Migrate: re-encrypt with AES-GCM if passwordHash available
                if (passwordHash && result.password) {
                    const encrypted = await encryptWebDavPassword(
                        result.password,
                        passwordHash,
                        file.uuid
                    );
                    if (encrypted) {
                        opts.encpass = encrypted;
                    }
                }
            }
        }
        return result;
    }

    _xorString(str: string, another: string): string {
        let result = '';
        for (let i = 0; i < str.length; i++) {
            const strCharCode = str.charCodeAt(i);
            const anotherIx = i % another.length;
            const anotherCharCode = another.charCodeAt(anotherIx);
            const resultCharCode = strCharCode ^ anotherCharCode;
            result += String.fromCharCode(resultCharCode);
        }
        return result;
    }

    private async request(config: WebDavRequestConfig): Promise<WebDavResponse> {
        if (config.signal?.aborted) throw new Error('WebDAV request canceled');
        if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('offline');
        const url = new URL(config.path, location.href);
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
            throw new Error('Use an HTTP or HTTPS WebDAV URL and enter sign-in details separately.');
        }
        const auth = sessionPolicy(url, config.auth);
        const headers = new Headers(config.headers);
        if (config.user) headers.set('Authorization', 'Basic ' + btoa(config.user + ':' + (config.password ?? '')));
        if (config.method === 'GET' || config.method === 'HEAD') headers.set('Cache-Control', 'no-cache');
        const body = config.data && new Blob([config.data], { type: 'application/octet-stream' });
        const controller = new AbortController();
        const abort = () => controller.abort();
        config.signal?.addEventListener('abort', abort, { once: true });
        if (typeof window !== 'undefined') window.addEventListener('offline', abort, { once: true });
        const timer = setTimeout(abort, 30_000);
        this.logger!.debug(config.op);
        let receivedResponse = false;
        try {
            const response = await fetch(url, {
                method: config.method, headers, body, signal: controller.signal, redirect: 'error',
                ...(auth && { credentials: auth.credentials, cache: 'no-store', referrerPolicy: 'no-referrer' })
            });
            receivedResponse = true;
            // A login page may also be returned for a staged PUT. Do not proceed to MOVE.
            const failure = auth?.classify(response.status, response.headers.get('Content-Type') ?? '');
            if (failure || !response.ok || config.method !== 'GET' || (config.discardBody && !auth)) {
                void response.body?.cancel().catch(() => {});
            }
            if (failure) throw new Error(failure);
            // A gateway may hide an unauthorized resource behind 404. Only an explicit
            // Save As inspection may propose creating a new file (If-None-Match: *).
            if (auth && response.status === 404 && config.op !== 'SaveAs:inspect') throw new Error('HTTP status 404');
            if (response.status === 404) throw { notFound: true, toString: () => 'Not found' };
            if (response.status === 412) throw revisionConflict();
            if (![200, 201, 204].includes(response.status)) throw new Error('HTTP status ' + response.status);
            if (auth && config.discardBody) await probeVault(response);
            const data = config.method === 'GET' && !config.discardBody ? await response.arrayBuffer() : undefined;
            if (auth && data) checkSignature(data);
            return { headers: response.headers, data };
        } catch (error) {
            if (controller.signal.aborted && !config.signal?.aborted) throw new WebDavTransportError('WebDAV request interrupted');
            if (error instanceof TypeError) {
                // A blocked preflight is indistinguishable from some network, TLS and redirect failures.
                const possibleCors = !receivedResponse && url.origin !== globalThis.origin;
                throw new WebDavTransportError(auth ? authUnreachable : 'Check the WebDAV URL, redirects and CORS permissions.', possibleCors);
            }
            throw error;
        } finally {
            clearTimeout(timer);
            config.signal?.removeEventListener('abort', abort);
            if (typeof window !== 'undefined') window.removeEventListener('offline', abort);
        }
    }
}

export { StorageWebDav };
export type { WebDavStat, WebDavError, FileOpts };
