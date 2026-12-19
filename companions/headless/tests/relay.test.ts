import { afterEach, expect, jest, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeConfig } from '../src/node-config';
import { NodeRelay, type RelayEvent } from '../src/relay';

const issued = {
    ttl: 86_400, url: 'turns:turn.example.org:443?transport=tcp',
    username: 'synthetic-username', credential: 'synthetic-credential'
};
const active = new AbortController().signal;

afterEach(() => { jest.useRealTimers(); });

test('existing directories allow fallback by default and settings can opt out', () => {
    const directory = mkdtempSync(join(tmpdir(), 'node-relay-'));
    const path = join(directory, 'config.json');
    function read(config: object) {
        writeFileSync(path, JSON.stringify(config));
        return nodeConfig(['--config', path]);
    }
    try {
        expect(nodeConfig(['--dir', directory]).relay).toBe(true);
        expect(read({ dir: '.' }).relay).toBe(true);
        expect(read({ relay: false, stun: [] })).toMatchObject({ relay: false, stun: [] });
        for (const relay of [null, 'false', 1, {}]) expect(() => read({ relay })).toThrow();
        for (const stun of [null, 'stun:host', [12], ['turn:host'], ['stun:host:65536']]) {
            expect(() => read({ stun })).toThrow();
        }
    } finally { rmSync(directory, { recursive: true }); }
});

test('pairing and subsequent sessions share one lazily issued grant until shutdown', async () => {
    const log: string[] = [];
    const issue = mock(async (_url: string, _init: RequestInit) => Response.json(issued));
    using relay = new NodeRelay(message => log.push(message), issue);
    const request = relay.request;
    await expect(request(AbortSignal.abort())).rejects.toThrow();
    expect(issue).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([request(active), request(active)]);
    expect(second).toBe(first);
    expect(await request(active)).toBe(first);
    expect(issue).toHaveBeenCalledTimes(1);
    const [url, init] = issue.mock.calls[0];
    expect(url).toBe('https://beta.keewebx.app/api/headless/turn');
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'error' });
    expect(new Headers(init.headers).get('X-KeeWebX-Relay')).toBe('headless-v2');
    expect(init.body).toBeUndefined();
    expect(first).toMatchObject({ kind: 'keewebx', url: issued.url });
    expect(log).toContain('Direct connection failed. Trying KeeWebX Relay.');
    expect(JSON.stringify({ log, first })).not.toContain('synthetic-');
    relay[Symbol.dispose]();
    expect(first.signal.aborted).toBe(true);
    await expect(request(active)).rejects.toThrow();
    expect(issue).toHaveBeenCalledTimes(1);
});

test('only the last cancellation stops issuance and a late response cannot replace a newer grant', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<Response>();
    const issue = mock(async (_url: string, _init: RequestInit) => Response.json(issued));
    issue.mockImplementationOnce(async (_url, init) => {
        started.resolve(init.signal!);
        return late.promise;
    });
    using relay = new NodeRelay(() => {}, issue);
    const a = new AbortController(), b = new AbortController();
    const first = relay.request(a.signal), second = relay.request(b.signal);
    const signal = await started.promise;
    a.abort();
    await expect(first).rejects.toThrow();
    expect(signal.aborted).toBe(false);
    b.abort();
    await expect(second).rejects.toThrow();
    expect(signal.aborted).toBe(true);
    const fresh = await relay.request(active);
    late.resolve(Response.json({ ...issued, ttl: 600 }));
    await Bun.sleep(0);
    expect(await relay.request(active)).toBe(fresh);
    expect(issue).toHaveBeenCalledTimes(2);
});

test('shutdown cancels an in-flight request even if the issuer replies successfully', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<Response>();
    using relay = new NodeRelay(() => {}, async (_url, init) => {
        started.resolve(init.signal!);
        return late.promise;
    });
    const pending = relay.request(active);
    const signal = await started.promise;
    relay[Symbol.dispose]();
    expect(signal.aborted).toBe(true);
    late.resolve(Response.json(issued));
    await expect(pending).rejects.toThrow();
});

test('expiry includes the time spent requesting a grant and never triggers background renewal', async () => {
    jest.useFakeTimers();
    const start = Date.now();
    const issue = mock(async () => {
        jest.advanceTimersByTime(1000);
        return Response.json(issued);
    });
    using relay = new NodeRelay(() => {}, issue);
    const first = await relay.request(active);
    expect(first.expiresAt).toBe(start + 86_400_000);
    jest.advanceTimersByTime(86_399_000);
    expect(first.signal.aborted).toBe(true);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(await relay.request(active)).not.toBe(first);
    expect(issue).toHaveBeenCalledTimes(2);
});

test('concurrent renewals keep the old route usable until its own expiry', async () => {
    jest.useFakeTimers();
    const events: RelayEvent[] = [];
    const issue = mock(async () => Response.json(issued));
    using relay = new NodeRelay(() => {}, issue, event => events.push(event));
    const original = await relay.request(active);
    jest.advanceTimersByTime(86_400_000 - 165_001);
    expect(await relay.request(active)).toBe(original);
    jest.advanceTimersByTime(1);
    expect(issue).toHaveBeenCalledTimes(1);
    const [renewed, concurrent] = await Promise.all([relay.request(active), relay.request(active)]);
    expect(renewed).not.toBe(original);
    expect(concurrent).toBe(renewed);
    expect(issue).toHaveBeenCalledTimes(2);
    expect(events.map(event => event.action)).toEqual(['issued', 'reused', 'renewed']);
    expect(events[0]).toMatchObject({ ttlSeconds: 86_400, expiresAt: original.expiresAt });
    expect(events[2]).toMatchObject({ ttlSeconds: 86_400, expiresAt: renewed.expiresAt });
    expect(JSON.stringify(events)).not.toMatch(/synthetic-|example\.org/);
    jest.advanceTimersByTime(164_999);
    expect(original.signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(original.signal.aborted).toBe(true);
    expect(await relay.request(active)).toBe(renewed);
});

test('a failed renewal leaves existing transfers alone and shutdown revokes all live grants', async () => {
    jest.useFakeTimers();
    const issue = mock(async () => Response.json(issued));
    using relay = new NodeRelay(() => {}, issue);
    const original = await relay.request(active);
    jest.advanceTimersByTime(86_400_000 - 165_000);
    issue.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await expect(relay.request(active)).rejects.toThrow();
    jest.advanceTimersByTime(60_000);
    expect(issue).toHaveBeenCalledTimes(2);
    const fresh = await relay.request(active);
    expect(original.signal.aborted || fresh.signal.aborted).toBe(false);
    relay[Symbol.dispose]();
    expect(original.signal.aborted && fresh.signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
});

test('malformed and failed responses never expose credential material', async () => {
    for (const response of [
        ...[0, -1, 0.5, '600', 165, 86_401].map(ttl => Response.json({ ...issued, ttl })),
        Response.json({ ...issued, url: 'turn:turn.example.org:443?transport=tcp' }),
        Response.json({ ...issued, credential: '' }),
        Response.json(issued, { status: 502 }), new Response(issued.credential)
    ]) {
        const log: string[] = [];
        using relay = new NodeRelay(message => log.push(message), async () => response);
        const error = await relay.request(active).catch(reason => reason);
        expect(error).toBeInstanceOf(Error);
        expect([String(error), ...log].join(' ')).not.toContain('synthetic-');
    }
});

test.each([[429, 600_000], [503, 60_000]])('HTTP %i pauses new requests for %i ms', async (status, delay) => {
    jest.useFakeTimers();
    const issue = mock(async () => Response.json(issued))
        .mockImplementationOnce(async () => new Response(null, { status }));
    using relay = new NodeRelay(() => {}, issue);
    await expect(relay.request(active)).rejects.toThrow();
    jest.advanceTimersByTime(delay - 1);
    await expect(relay.request(active)).rejects.toThrow();
    expect(issue).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect((await relay.request(active)).kind).toBe('keewebx');
    expect(issue).toHaveBeenCalledTimes(2);
});
