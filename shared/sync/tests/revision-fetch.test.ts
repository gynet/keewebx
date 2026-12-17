import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { signRevision, type RevisionSnapshot, type RevisionStore } from '../src/revision';
import { revisionFetcher, type RevisionFetchOptions } from '../src/revision-fetch';

const device = () => generateIdentity().then(identity);

async function setup(vaultId = nonce()) {
    const [author, first, second, third] = await Promise.all([device(), device(), device(), device()]);
    const controller = new AbortController();
    const local = new Map<string, RevisionSnapshot>();
    let writes = 0;
    const store: RevisionStore = {
        async read(vault, id) {
            expect(vault).toBe(vaultId);
            return local.get(id);
        },
        async putIfAbsent(snapshot, guard) {
            guard();
            const id = snapshot.revision.revisionId;
            if (!local.has(id)) {
                local.set(id, snapshot);
                writes++;
            }
        },
        async list() { throw Error('unexpected history lookup'); }
    };
    async function signed(timestamp: number, vault = vaultId) {
        const bytes = Uint8Array.of(1, 2, 3).buffer;
        const revision = await signRevision(author, { vaultId: vault, timestamp, parents: [] }, bytes);
        return { revision, bytes };
    }
    const snapshot = await signed(1);
    const requests: string[] = [];
    let generation: string | undefined = nonce();
    const options: RevisionFetchOptions = {
        store, vaultId, signal: controller.signal, grant: () => generation,
        async fetch(peer) {
            requests.push(peer);
            return snapshot;
        }
    };
    return {
        options, local, controller, requests, signed, snapshot, revision: snapshot.revision,
        a: first.publicKey, b: second.publicKey, c: third.publicKey, writes: () => writes,
        rotate(value?: string) { generation = value; }
    };
}

test('six announcements from three non-authors share one request and one verified write', async () => {
    const f = await setup();
    const { announce } = revisionFetcher(f.options);
    const input = { ...f.revision };
    const jobs = [f.a, f.b, f.c, f.c, f.b, f.a].map(peer => announce(input, peer));
    input.contentHash = input.revisionId = nonce();
    expect(await Promise.all(jobs)).toEqual(Array(6).fill('stored'));
    expect(f.requests).toEqual([f.a]);
    expect(f.writes()).toBe(1);
    const saved = f.local.get(f.revision.revisionId)!;
    expect(saved).toEqual(f.snapshot);
    expect(saved.bytes).not.toBe(f.snapshot.bytes);
    new Uint8Array(f.snapshot.bytes).fill(0);
    expect(await revisionFetcher(f.options).announce(f.revision, f.b)).toBe('present');
    expect(f.requests).toEqual([f.a]);
});

test('a late source joins a rejected request, with no second attempt for duplicate peers', async () => {
    const f = await setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<RevisionSnapshot>();
    const { announce } = revisionFetcher({
        ...f.options,
        async fetch(peer, id, signal) {
            f.requests.push(peer);
            if (id !== f.revision.revisionId || signal !== f.controller.signal) throw Error('wrong request');
            if (peer === f.a) {
                started.resolve();
                return response.promise;
            }
            return peer === f.c ? f.snapshot : undefined;
        }
    });
    const first = announce(f.revision, f.a);
    await started.promise;
    response.reject(Error('disconnected'));
    const others = [f.a, f.b, f.b, f.c].map(peer => announce(f.revision, peer));
    expect(await Promise.all([first, ...others])).toEqual(['stored', 'stored', 'stored', 'stored', 'stored']);
    expect(f.requests).toEqual([f.a, f.b, f.c]);
    expect(f.writes()).toBe(1);
});

test('reject substituted metadata even for identical ciphertext and fail over on bad peer data', async () => {
    const f = await setup();
    const other = await f.signed(2);
    expect(other.revision.contentHash).toBe(f.revision.contentHash);
    const bad = [
        other, await f.signed(1, nonce()), { ...f.snapshot, bytes: Uint8Array.of(9).buffer },
        { ...f.snapshot, revision: { ...f.revision, signature: '0'.repeat(128) } }
    ];
    for (const reply of bad) {
        f.local.clear();
        f.requests.length = 0;
        const { announce } = revisionFetcher({
            ...f.options,
            async fetch(peer) {
                f.requests.push(peer);
                return peer === f.a ? reply : f.snapshot;
            }
        });
        const results = await Promise.all([f.a, f.b].map(peer => announce(f.revision, peer)));
        expect(results).toEqual(['stored', 'stored']);
        expect(f.requests).toEqual([f.a, f.b]);
        expect([...f.local.values()]).toEqual([f.snapshot]);
    }
});

test('invalid announcements cannot trigger a request or poison a concurrent valid source', async () => {
    const f = await setup();
    const { announce } = revisionFetcher(f.options);
    await expect(announce(f.revision, 'unknown')).rejects.toThrow();
    await expect(announce({ ...f.revision, vaultId: nonce() }, f.a)).rejects.toThrow();
    const forged = announce({ ...f.revision, signature: '0'.repeat(128) }, f.a);
    const valid = announce(f.revision, f.b);
    await expect(forged).rejects.toThrow();
    expect(await valid).toBe('stored');
    expect(f.requests).toEqual([f.b]);
});

test('a bad signature cannot reserve the same peer ahead of a legitimate announcement', async () => {
    const f = await setup();
    const { announce } = revisionFetcher(f.options);
    const bad = announce({ ...f.revision, signature: '0'.repeat(128) }, f.a);
    const valid = announce(f.revision, f.a);
    await expect(bad).rejects.toThrow();
    expect(await valid).toBe('stored');
    expect(f.requests).toEqual([f.a]);
});

test('exhaustion releases the job for a fresh announcement, including after synchronous failure', async () => {
    const f = await setup();
    const { announce } = revisionFetcher({
        ...f.options,
        fetch(peer) {
            f.requests.push(peer);
            if (f.requests.length === 1) throw Error('offline');
            return Promise.resolve(f.snapshot);
        }
    });
    expect(await announce(f.revision, f.a)).toBe('unavailable');
    expect(f.local.size).toBe(0);
    expect(await announce(f.revision, f.a)).toBe('stored');
    expect(f.requests).toEqual([f.a, f.a]);
});

test('a concurrent local save wins, with no redundant insert or blind trust in the local key', async () => {
    const f = await setup();
    const { announce } = revisionFetcher({
        ...f.options,
        async fetch(peer) {
            f.requests.push(peer);
            f.local.set(f.revision.revisionId, f.snapshot);
            return f.snapshot;
        }
    });
    expect(await announce(f.revision, f.a)).toBe('present');
    expect(f.writes()).toBe(0);
    f.local.set(f.revision.revisionId, await f.signed(2));
    await expect(announce(f.revision, f.b)).rejects.toThrow('wrong revision');
    f.local.set(f.revision.revisionId, { ...f.snapshot, bytes: new ArrayBuffer(1) });
    await expect(announce(f.revision, f.b)).rejects.toThrow('snapshot digest');
    expect(f.requests).toEqual([f.a]);
});

test('different revisions can download together but writes serialize and recover from failure', async () => {
    const f = await setup();
    const other = await f.signed(2);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const readyToWrite = Promise.withResolvers<void>();
    let secondReceived = false;
    const insert = f.options.store.putIfAbsent;
    const events: string[] = [];
    f.options.store.putIfAbsent = async (value, guard) => {
        if (!events.length) {
            events.push('first');
            entered.resolve();
            await release.promise;
            events.push('rollback');
            throw Error('disk failure');
        }
        events.push('insert');
        await insert(value, guard);
    };
    const { announce } = revisionFetcher({
        ...f.options,
        grant() {
            if (secondReceived) readyToWrite.resolve();
            return f.options.grant();
        },
        async fetch(peer, id) {
            f.requests.push(peer);
            if (id === f.revision.revisionId) return f.snapshot;
            secondReceived = true;
            return other;
        }
    });
    const first = announce(f.revision, f.a);
    await entered.promise;
    const duplicate = announce(f.revision, f.b);
    const second = announce(other.revision, f.c);
    // Let the second job finish verification and drain its microtasks while
    // the first insert still owns the write slot.
    await readyToWrite.promise;
    await Bun.sleep(0);
    expect(events).toEqual(['first']);
    release.resolve();
    const results = await Promise.allSettled([first, duplicate, second]);
    expect(results.map(r => r.status === 'rejected' ? r.reason.message : r.value))
        .toEqual(['disk failure', 'disk failure', 'stored']);
    expect(f.requests).toEqual([f.a, f.c]);
    expect(events).toEqual(['first', 'rollback', 'insert']);
    expect(await announce(f.revision, f.b)).toBe('stored');
    expect(f.writes()).toBe(2);
});

test('success requires readback of the exact signed snapshot, without retrying storage errors', async () => {
    const f = await setup();
    const { announce } = revisionFetcher(f.options);
    const wrong = await f.signed(2);
    for (const saved of [undefined, wrong, { ...f.snapshot, bytes: new ArrayBuffer(2) }]) {
        f.local.clear();
        f.requests.length = 0;
        f.options.store.putIfAbsent = async (_, guard) => {
            guard();
            if (saved) f.local.set(f.revision.revisionId, saved);
        };
        const results = await Promise.allSettled([f.a, f.b].map(peer => announce(f.revision, peer)));
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(f.requests).toEqual([f.a]);
    }
});

test('withdrawal on refusal stops failover and a new generation cannot revive an old job', async () => {
    const f = await setup();
    const { announce } = revisionFetcher({
        ...f.options,
        async fetch(peer) {
            f.requests.push(peer);
            f.rotate();
            throw Error('offline');
        }
    });
    const results = await Promise.allSettled([f.a, f.b].map(peer => announce(f.revision, peer)));
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(f.requests).toEqual([f.a]);
    expect(() => revisionFetcher(f.options)).toThrow();
    f.rotate(nonce());
    await expect(announce(f.revision, f.c)).rejects.toThrow('access denied');
    expect(await revisionFetcher(f.options).announce(f.revision, f.c)).toBe('stored');
});

test('the atomic commit guard blocks both grant rotation and cancellation', async () => {
    for (const abort of [false, true]) {
        const f = await setup();
        const insert = f.options.store.putIfAbsent;
        f.options.store.putIfAbsent = async (value, guard) => {
            if (abort) f.controller.abort();
            else f.rotate(nonce());
            await insert(value, guard);
        };
        await expect(revisionFetcher(f.options).announce(f.revision, f.a)).rejects.toThrow();
        expect(f.requests).toEqual([f.a]);
        expect(f.writes()).toBe(0);
    }
});

test('abort settles stalled requests and duplicate waiters even if a peer ignores it', async () => {
    const f = await setup();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<RevisionSnapshot>();
    const { announce } = revisionFetcher({
        ...f.options,
        async fetch(peer) {
            f.requests.push(peer);
            if (f.requests.length === 4) started.resolve();
            return late.promise;
        }
    });
    const snapshots = await Promise.all([1, 2, 3, 4, 5].map(n => f.signed(n)));
    const jobs = snapshots.slice(0, 4).map(s => announce(s.revision, f.a));
    await started.promise;
    jobs.push(announce(f.revision, f.b));
    await expect(announce(snapshots[4].revision, f.c)).rejects.toThrow('capacity');
    const done = Promise.allSettled(jobs);
    f.controller.abort();
    expect((await done).map(r => r.status)).toEqual(Array(5).fill('rejected'));
    await expect(announce(f.revision, f.c)).rejects.toThrow();
    late.resolve(f.snapshot);
    await Bun.sleep(0);
    expect(f.requests).toEqual(Array(4).fill(f.a));
    expect(f.writes()).toBe(0);
});

test('a stalled share cannot block another share of the same revision or absorb its requests', async () => {
    const f = await setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<RevisionSnapshot>();
    const stalled = revisionFetcher({
        ...f.options,
        async fetch() {
            started.resolve();
            return response.promise;
        }
    });
    const jobs = Array.from({ length: 64 }, () => stalled.announce(f.revision, f.a));
    await started.promise;
    await expect(stalled.announce(f.revision, f.b)).rejects.toThrow('capacity');
    const other = await setup(f.options.vaultId);
    const independent = revisionFetcher({
        ...other.options,
        async fetch(peer) {
            other.requests.push(peer);
            return f.snapshot;
        }
    });
    expect(await independent.announce(f.revision, f.c)).toBe('stored');
    expect(other.requests).toEqual([f.c]);
    expect(other.writes()).toBe(1);
    expect(f.writes()).toBe(0);
    response.resolve(f.snapshot);
    expect(await Promise.all(jobs)).toEqual(Array(64).fill('stored'));
    expect(f.writes()).toBe(1);
});
