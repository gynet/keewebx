import { check } from '@keewebx/crypto';

export type TurnKind = 'self-hosted' | 'third-party';

export interface TurnInput {
    kind: TurnKind;
    url: string;
    username: string;
    credential: string;
}

export interface TurnGrant {
    readonly kind: TurnKind;
    readonly url: string;
    /** Unix time in milliseconds, derived from the REST username. */
    readonly expiresAt: number;
    readonly signal: AbortSignal;
    revoke(): void;
}

const maxLifetime = 24 * 60 * 60 * 1000;
const secrets = new WeakMap<TurnGrant, Pick<TurnInput, 'username' | 'credential'>>();

function normalizeUrl(value: string) {
    check(typeof value === 'string' && value.length <= 300 && /^[!-~]+$/.test(value), 'URL');
    const match = /^(turns?):(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\?transport=(udp|tcp)$/.exec(value.toLowerCase());
    check(match, 'URL');
    const [, scheme, host, port, transport] = match;
    const tls = scheme === 'turns';
    check(!tls || transport === 'tcp', 'transport');
    check(!port || Number(port) <= 65535, 'port');

    // Use the URL parser for IPv6 compression. Reject its alternate IPv4 spellings
    // (short, integer, octal or hexadecimal) instead of silently changing hosts.
    const hostname = new URL('https://' + host).hostname;
    if (!host.startsWith('[')) {
        check(hostname === host && host.length <= 253 && host.split('.').every(label =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'host');
    }
    return scheme + ':' + hostname + ':' + (port || (tls ? 5349 : 3478)) + '?transport=' + transport;
}

function parse(input: TurnInput) {
    try {
        const { kind, url, username, credential } = input;
        check(kind === 'self-hosted' || kind === 'third-party', 'kind');
        check(typeof username === 'string' && username.length <= 128 &&
            /^[1-9][0-9]{9}(?::[a-zA-Z0-9._@+-]+)?$/.test(username), 'username');
        const expiresAt = Number(username.slice(0, 10)) * 1000;

        // coturn REST uses standard padded Base64 of a 20- or 32-byte MAC.
        // Reject obvious placeholders. Only the server can authenticate the MAC.
        check(typeof credential === 'string' && (credential.length === 28 || credential.length === 44), 'credential');
        const mac = atob(credential);
        check((mac.length === 20 || mac.length === 32) && btoa(mac) === credential &&
            new Set(mac).size >= 12, 'credential');
        return { kind, url: normalizeUrl(url), expiresAt, username, credential };
    } catch {
        // Native parser errors can contain the original input.
        throw Error('invalid TURN settings');
    }
}

export function createTurnGrant(input: TurnInput): TurnGrant {
    const { kind, url, expiresAt, username, credential } = parse(input);
    const lifetime = expiresAt - Date.now();
    check(lifetime > 0 && lifetime <= maxLifetime, 'invalid TURN expiry');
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
    secrets.set(grant, { username, credential });
    const timer = setTimeout(grant.revoke, lifetime) as ReturnType<typeof setTimeout> & { unref?(): void };
    timer.unref?.();
    return grant;
}

function active(grant: TurnGrant) {
    const secret = secrets.get(grant);
    check(secret, 'inactive TURN grant');
    // A suspended page may resume before its expiry timer fires.
    const remaining = grant.expiresAt - Date.now();
    if (!(remaining > 0 && remaining <= maxLifetime)) {
        grant.revoke();
        throw Error('inactive TURN grant');
    }
    return secret;
}

export function checkTurn(grant: TurnGrant): void {
    active(grant);
}

/** Pass directly to the local ICE configuration. Keep secrets out of JSON. */
export function turnServer(grant: TurnGrant) {
    const secret = active(grant);
    const server = { urls: grant.url, ...secret };
    return Object.defineProperty(server, 'toJSON', { value: () => ({ urls: server.urls }) });
}
