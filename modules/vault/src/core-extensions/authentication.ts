import { defineCoreExtensions, type CoreExtension } from './registry';

/** Only the non-secret, origin-bound configuration belongs in recent vaults. */
export interface BrowserAuth {
    type: 'cloudflare-access';
    version: 1;
    loginUrl: string;
}

interface BrowserAuthPlugin extends CoreExtension<'authentication'> {
    readonly type: BrowserAuth['type'];
    readonly version: BrowserAuth['version'];
    readonly credentials: 'include';
    loginUrl(resource: URL, override?: string): string;
    classify(status: number, contentType: string): string | undefined;
}

export const authInvalid = 'Use an HTTPS sign-in page on the same server and port, without credentials, a query or a fragment.';
export const authDenied = 'Access denied. Check the browser session and file permissions.';
export const authChallenge = 'The server returned a sign-in page instead of a vault.';
export const authUnreachable = 'Unable to reach the protected server.';

// This is a policy, not a fetch wrapper. It never sees headers, vault bytes or credentials.
const plugins = defineCoreExtensions([{
    id: 'core.authentication.cloudflare-access', kind: 'authentication', name: 'Cloudflare Access',
    type: 'cloudflare-access', version: 1, credentials: 'include',
    loginUrl(resource: URL, override?: string) {
        const address = override === undefined ? resource.origin + '/' : override.trim();
        if (resource.protocol !== 'https:' || resource.username || resource.password || resource.hash ||
            !/^https:\/\/[^/?#]+/i.test(address) || /[\x00-\x20\x7f\\?#]/.test(address)) throw new Error(authInvalid);
        const url = new URL(address);
        if (url.origin !== resource.origin || url.username || url.password) throw new Error(authInvalid);
        return url.href;
    },
    classify(status: number, contentType: string) {
        if (status === 403) return authDenied;
        if (status === 200 && /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType)) return authChallenge;
    }
}] as const satisfies readonly BrowserAuthPlugin[]);

export const [cloudflareAccess] = plugins;

function resolve(resource: URL, config: unknown) {
    const saved = config as Partial<BrowserAuth> | null;
    const plugin = plugins.find(p => p.type === saved?.type && p.version === saved.version);
    if (!plugin || typeof saved?.loginUrl !== 'string' || !saved.loginUrl) throw new Error(authInvalid);
    return { plugin, loginUrl: plugin.loginUrl(resource, saved.loginUrl) };
}

export function browserAuth(resource: URL, config: unknown): BrowserAuth | undefined {
    if (config === undefined) return;
    const { plugin, loginUrl } = resolve(resource, config);
    return { type: plugin.type, version: plugin.version, loginUrl };
}

export function authFailure(error?: string | null): boolean {
    return !!error && [authDenied, authChallenge, authUnreachable].some(message => error.includes(message));
}

export function sessionPolicy(resource: URL, config: unknown) {
    if (config !== undefined) return resolve(resource, config).plugin;
}
