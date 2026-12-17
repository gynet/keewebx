// App-shell cache used by the service worker. Kept free of service
// worker globals so it can be unit tested with injected dependencies.

export const CACHE_PREFIX = 'keewebx-shell-';

// Static files the app needs to boot, relative to the worker scope.
export const SHELL_ASSETS = [
    'index.html',
    'classic.html',
    'classic/index.html',
    'next.html',
    'js/next.js',
    'css/next.css',
    'manifest-new.json',
    'manifest.json',
    'icons/favicon-16x16.png',
    'icons/favicon-32x32.png',
    'icons/favicon-ink-16x16.png',
    'icons/favicon-ink-32x32.png',
    'icons/apple-touch-icon.png',
    'icons/android-chrome-192x192.png',
    'icons/android-chrome-512x512.png'
];

// Removed assets may still be in the installed Classic or combined shell.
const retiredAssets = ['js/app.js', 'css/app.css', 'manifest-classic.json'];

export interface ShellDeps {
    caches: CacheStorage;
    fetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
    scope: string;
}

function scopePrefix(scope: string): string {
    return CACHE_PREFIX + encodeURIComponent(new URL(scope).pathname) + ':';
}

function isScopedCache(name: string, scope: string): boolean {
    const prefix = scopePrefix(scope);
    const path = prefix.slice(CACHE_PREFIX.length);
    return name.startsWith(prefix) || name.startsWith(CACHE_PREFIX + 'new-' + path) ||
        name.startsWith(CACHE_PREFIX + 'classic-' + path);
}

export function cacheName(version: string, scope: string): string {
    return scopePrefix(scope) + version;
}

function inScope(url: string, scope: string): boolean {
    const target = new URL(url);
    const root = new URL(scope);
    return target.origin === root.origin && target.pathname.startsWith(root.pathname);
}

export function stripQuery(url: string): string {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.href;
}

function assetUrls(scope: string): string[] {
    return SHELL_ASSETS.map((asset) => new URL(asset, scope).href);
}

async function fetchFresh(deps: ShellDeps, url: string): Promise<Response> {
    return deps.fetch(new Request(url, { cache: 'reload' }));
}

// Navigation requests use manual redirects. A followed network response cannot
// be returned to them directly; retain the redirect and cache its final document.
async function storeResponse(deps: ShellDeps, cache: Cache, key: string, response: Response): Promise<Response> {
    if (!response.redirected) {
        await cache.put(key, response.clone());
        return response;
    }
    if (!response.url || !inScope(response.url, deps.scope)) {
        throw new Error('Redirected shell response left its deployment scope');
    }
    const finalUrl = new URL(response.url);
    finalUrl.hash = '';
    const document = new Response(response.body, {
        status: response.status, statusText: response.statusText, headers: response.headers
    });
    await cache.put(finalUrl.href, document.clone());
    const entry = key === finalUrl.href ? document : Response.redirect(finalUrl.href, 302);
    if (key !== finalUrl.href) await cache.put(key, entry.clone());
    return entry;
}

async function cachedResponse(deps: ShellDeps, version: string, request: Request): Promise<Response> {
    const cache = await deps.caches.open(cacheName(version, deps.scope));
    const exact = new URL(request.url);
    exact.hash = '';
    const key = stripQuery(request.url);
    const cached = await cache.match(exact.href) || await cache.match(key);
    if (!cached) return deps.fetch(request);
    if (!cached.redirected) return cached;
    // Repair entries left by workers that cached a followed redirect unchanged.
    try { return await storeResponse(deps, cache, key, cached); }
    catch { return deps.fetch(request); }
}

// Precache the current shell and refresh the app pages that are still served.
// Report whether the upgrade replaces an interface that has been retired.
export async function install(deps: ShellDeps, version: string): Promise<boolean> {
    const assets = new Set(assetUrls(deps.scope));
    const retired = new Set(retiredAssets.map(asset => new URL(asset, deps.scope).href));
    const classicScript = new URL('js/app.js', deps.scope).href;
    const name = cacheName(version, deps.scope);
    const pages = new Set<string>();
    let replacesClassic = false;
    for (const oldName of await deps.caches.keys()) {
        const scoped = isScopedCache(oldName, deps.scope);
        if (oldName !== name && (scoped || /^keewebx-shell-(?:[a-f0-9]{7}|unknown)$/.test(oldName))) {
            const old = await deps.caches.open(oldName);
            for (const request of await old.keys()) {
                const url = stripQuery(request.url);
                if (scoped && url === classicScript) replacesClassic = true;
                if (inScope(url, deps.scope) && !assets.has(request.url) && !retired.has(url)) {
                    pages.add(request.url);
                }
            }
        }
    }
    const cache = await deps.caches.open(name);
    try {
        for (const url of [...assets, ...pages]) {
            const response = await fetchFresh(deps, url);
            if (!response.ok) {
                // A retired bookmark must not block installation of the new shell.
                if (!assets.has(url) && (response.status === 404 || response.status === 410)) continue;
                throw new Error(`Precache failed for ${url}: ${response.status}`);
            }
            await storeResponse(deps, cache, url, response);
        }
        return replacesClassic;
    } catch (error) {
        await deps.caches.delete(name);
        throw error;
    }
}

export async function activate(deps: ShellDeps, version: string): Promise<void> {
    for (const name of await deps.caches.keys()) {
        if (isScopedCache(name, deps.scope) && name !== cacheName(version, deps.scope)) {
            await deps.caches.delete(name);
        }
    }
}

// Called by the page after registration: stores the HTML of the page the
// app was opened from (for example /app, /demo or a self-hosted index).
export async function cachePage(deps: ShellDeps, version: string, url: string): Promise<void> {
    const target = stripQuery(url);
    if (!inScope(target, deps.scope)) {
        return;
    }
    const cache = await deps.caches.open(cacheName(version, deps.scope));
    // Registration on a later visit must not replace this build's HTML with
    // a newer deployment while its worker is still waiting.
    if (await cache.match(target)) return;
    const response = await fetchFresh(deps, target).catch(() => null);
    const type = response?.headers.get('content-type') || '';
    if (response && response.ok && type.includes('text/html')) {
        await storeResponse(deps, cache, target, response);
    }
}

// Returns a response for requests the shell owns, or null to leave the
// request entirely to the browser. Only GET requests for the shell assets
// and for cached app pages are answered; everything else, including any
// other same-origin path, is never intercepted or stored.
export function handleFetch(
    deps: ShellDeps,
    version: string,
    request: Request
): Promise<Response> | null {
    if (request.method !== 'GET') {
        return null;
    }
    if (!inScope(request.url, deps.scope)) {
        return null;
    }
    const key = stripQuery(request.url);
    if (assetUrls(deps.scope).includes(key)) {
        return cachedResponse(deps, version, request);
    }
    if (request.mode === 'navigate') {
        return cachedResponse(deps, version, request);
    }
    return null;
}
