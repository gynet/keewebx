import { afterAll, afterEach, expect, test } from 'bun:test';
import { authChallenge, authInvalid, authUnreachable } from '../src/core-extensions/authentication';

const originals = ['window', 'location', 'fetch'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
Object.assign(globalThis, { window: new EventTarget(), location: new URL('https://app.example.com/') });
const { StorageWebDav } = await import('../src/storage/impl/storage-webdav');
const storage = new StorageWebDav().init();
const url = 'https://dav.example.com/db.kdbx';
const auth = { type: 'cloudflare-access', version: 1, loginUrl: 'https://dav.example.com/' } as const;
const login = { user: 'alice', password: 'test' };
const opts = { ...login, auth };
const signal = new AbortController().signal;
const signature = new Uint8Array([3, 217, 162, 154, 103, 251, 75, 181]);
const calls: RequestInit[] = [];
function respond(fn: (request: RequestInit) => Response) {
    Object.assign(globalThis, { fetch: async (_url: URL, request: RequestInit) => {
        calls.push(request);
        return fn(request);
    } });
}
afterEach(() => { calls.length = 0; });
afterAll(() => {
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test('protected reads add a browser session to Basic, only for the chosen origin', async () => {
    respond(() => new Response(signature));
    await storage.testConnection(url, login, signal);
    await storage.testConnection(url, opts, signal);
    await expect(storage.testConnection('https://wrong.example.com/db.kdbx', opts, signal)).rejects.toThrow(authInvalid);
    expect(calls).toHaveLength(2);
    expect(calls[0].credentials).toBeUndefined();
    expect(calls[1]).toMatchObject({ credentials: 'include', referrerPolicy: 'no-referrer', cache: 'no-store' });
    for (const request of calls) {
        expect(request.method).toBe('GET');
        expect(request.redirect).toBe('error');
        const headers = new Headers(request.headers);
        expect(headers.get('Authorization')).toBe('Basic ' + btoa('alice:test'));
        expect(headers.has('Cookie')).toBe(false);
    }
});

test('probes accept a split KDBX header and fail closed on truncated or interrupted reads', async () => {
    respond(() => new Response(new ReadableStream({
        start(controller) { controller.enqueue(signature.slice(0, 2)); controller.enqueue(signature.slice(2)); }
    })));
    await storage.testConnection(url, opts, signal);
    respond(() => new Response(signature.slice(0, 4)));
    await expect(storage.testConnection(url, opts, signal)).rejects.toThrow('InvalidSig');
    respond(() => new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('disconnected')); }
    })));
    await expect(storage.testConnection(url, opts, signal)).rejects.toThrow(authUnreachable);
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'GET']);
});

function save() {
    return new Promise(resolve => storage.save(url, opts, signature.buffer, resolve, '"v1"'));
}

test('a concealed 404 cannot recreate an existing protected file during sync', async () => {
    respond(() => new Response(null, { status: 404 }));
    expect(String(await save())).toContain('HTTP status 404');
    expect(calls.map(c => c.method)).toEqual(['HEAD']);
});

test('a login page at the upload step cannot trigger a MOVE or a write retry', async () => {
    respond(request => request.method === 'HEAD' ? new Response(null, { headers: { ETag: '"v1"' } }) :
        new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }));
    expect(String(await save())).toContain(authChallenge);
    expect(calls.map(c => c.method)).toEqual(['HEAD', 'PUT']);
});
