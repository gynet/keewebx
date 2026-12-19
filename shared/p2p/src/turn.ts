import { check } from '@keewebx/crypto';
import { networkHost } from './hostname';

export type TurnKind = 'self-hosted' | 'third-party';

export type TurnInput = ({ kind: TurnKind } | { kind: 'keewebx'; expiresAt: number }) & {
    url: string;
    username: string;
    credential: string;
};

export interface TurnGrant {
    readonly kind: TurnInput['kind'];
    readonly url: string;
    /** Unix time in milliseconds, bounded by the provider lifetime. */
    readonly expiresAt: number;
    readonly signal: AbortSignal;
    revoke(): void;
}

const maxLifetime = 24 * 60 * 60 * 1000;
const browserLifetime = 2 * 60 * 60 * 1000;
const secrets = new WeakMap<TurnGrant, Pick<TurnInput, 'username' | 'credential'> & { limit: number }>();

export function normalizeTurnUrl(value: string) {
    check(typeof value === 'string' && value.length <= 300 && /^[!-~]+$/.test(value), 'URL');
    const match = /^(turns?):(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\?transport=(udp|tcp)$/.exec(value.toLowerCase());
    check(match, 'URL');
    const [, scheme, host, port, transport] = match;
    const tls = scheme === 'turns';
    check(!tls || transport === 'tcp', 'transport');
    check(!port || Number(port) <= 65535, 'port');

    const hostname = networkHost(host);
    return scheme + ':' + hostname + ':' + (port || (tls ? 5349 : 3478)) + '?transport=' + transport;
}

// The public expiry can be previewed without retaining the username or
// accepting a credential. Only a live grant authorizes a connection.
export function turnExpiry(username: string): number | undefined {
    if (typeof username !== 'string' || username.length > 128 ||
        !/^[1-9][0-9]{9}(?::[a-zA-Z0-9._@+-]+)?$/.test(username)) return;
    return Number(username.slice(0, 10)) * 1000;
}

function parse(input: TurnInput) {
    try {
        const { kind, url, username, credential } = input;
        if (kind === 'keewebx') {
            // The hosted issuer returns opaque credentials with an explicit lifetime.
            const { expiresAt } = input;
            check(url === normalizeTurnUrl(url) && url.startsWith('turns:') && url.endsWith(':443?transport=tcp'), 'provider');
            check([username, credential].every(s => typeof s === 'string' && /^[!-~]{16,512}$/.test(s)), 'response');
            check(Number.isSafeInteger(expiresAt), 'duration');
            return { kind, url, username, credential, expiresAt };
        }
        check(kind === 'self-hosted' || kind === 'third-party', 'kind');
        const expiresAt = turnExpiry(username);
        check(expiresAt !== undefined, 'username');

        // coturn REST uses standard padded Base64 of a 20- or 32-byte MAC.
        // Reject obvious placeholders. Only the server can authenticate the MAC.
        check(typeof credential === 'string' && (credential.length === 28 || credential.length === 44), 'credential');
        const mac = atob(credential);
        check((mac.length === 20 || mac.length === 32) && btoa(mac) === credential &&
            new Set(mac).size >= 12, 'credential');
        return { kind, url: normalizeTurnUrl(url), expiresAt, username, credential };
    } catch {
        // Native parser errors can contain the original input.
        throw Error('invalid TURN settings');
    }
}

export function createTurnGrant(input: TurnInput): TurnGrant {
    return issue(input, 'browser');
}

// Only the resident node uses the longer lease. Both peers still derive
// the same room from the hosted provider kind and endpoint.
export function createHeadlessTurnGrant(input: Extract<TurnInput, { kind: 'keewebx' }>): TurnGrant {
    return issue(input, 'headless');
}

function issue(input: TurnInput, client: 'browser' | 'headless'): TurnGrant {
    const { kind, url, expiresAt, username, credential } = parse(input);
    check(client !== 'headless' || kind === 'keewebx', 'invalid TURN settings');
    const limit = client === 'browser' && kind === 'keewebx' ? browserLifetime : maxLifetime;
    const lifetime = expiresAt - Date.now();
    check(lifetime > 0 && lifetime <= limit, 'invalid TURN expiry');
    const controller = new AbortController();
    const grant: TurnGrant = Object.freeze({
        kind, url, expiresAt, signal: controller.signal,
        // A timestamp alone can be the entire REST username.
        toJSON() { return { kind, url }; },
        revoke() {
            if (!secrets.delete(grant)) return;
            clearTimeout(timer);
            controller.abort();
        }
    });
    secrets.set(grant, { username, credential, limit });
    const timer = setTimeout(grant.revoke, lifetime) as ReturnType<typeof setTimeout> & { unref?(): void };
    timer.unref?.();
    return grant;
}

function active(grant: TurnGrant) {
    const secret = secrets.get(grant);
    check(secret, 'inactive TURN grant');
    // A suspended page may resume before its expiry timer fires.
    const remaining = grant.expiresAt - Date.now();
    if (!(remaining > 0 && remaining <= secret.limit)) {
        grant.revoke();
        throw Error('inactive TURN grant');
    }
    return secret;
}

export function checkTurn(grant: TurnGrant): void {
    active(grant);
}

// Web IDL dictionaries read named properties, including non-enumerable ones.
// Avoid exposing credentials to JSON, object spread or a stale configuration.
export function turnServer(grant: TurnGrant): {
    readonly urls: string;
    readonly username?: string;
    readonly credential?: string;
} {
    checkTurn(grant);
    return Object.defineProperties({ urls: grant.url }, {
        username: { get: () => active(grant).username },
        credential: { get: () => active(grant).credential }
    });
}
