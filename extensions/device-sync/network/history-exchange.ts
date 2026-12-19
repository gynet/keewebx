import { check, isDigest } from '@keewebx/crypto';
import { shareKey, type PrivateNetwork, type SharedVault } from '@keewebx/mesh';
import type { ExchangeEndpoint } from '@keewebx/p2p';
import { decodeRevision, encodeRevision } from '@keewebx/sync/revision-codec';
import type { VaultRevision } from '@keewebx/sync/revision';
import { browserSnapshots, localVersionGraph } from '../revisions/snapshots';
import { stagedHistory } from './history';
import type { OpenHistory } from './repair';
import { stagedShares } from './replicas';

type Slots = readonly (SharedVault | undefined)[];
type Reply = { op: string; bytes?: ArrayBuffer };
type Request = { fields: string[]; current(): void };

// Walk from missing children towards the root using only metadata. Ask for
// bytes in postorder, one snapshot at a time. A restart resumes from disk.
async function* pull(db: IDBDatabase, network: PrivateNetwork, slots: Slots, histories: readonly OpenHistory[],
    endpoint: ExchangeEndpoint): AsyncGenerator<Request, void, Reply> {
    const roots = await stagedShares(db, network, endpoint.check);
    for (const [slot, share] of slots.entries()) {
        if (!share || !roots.has(shareKey(share))) continue;
        const store = stagedHistory(db, network, share);
        const available = new Set([share.initialRevisionId]);
        const visited = new Set<string>();
        let loaded = false;
        for (const history of histories) {
            if (history.vaultId !== share.vaultId) continue;
            const current = () => { endpoint.check(); history.current(); };
            const graph = await localVersionGraph(db, history.fileId, history.vaultId, current);
            if (!graph.missing.length) continue;
            const known = new Set(graph.revisions.map(row => row.revisionId));
            const local = browserSnapshots(db, history.fileId, history.vaultId, current);
            if (!loaded) {
                for (const row of await store.list()) available.add(row.revisionId);
                loaded = true;
            }
            const stack: { id: string; revision?: VaultRevision }[] = graph.missing.map(id => ({ id }));
            while (stack.length) {
                current();
                const { id, revision } = stack.pop()!;
                if (available.has(id)) continue;
                if (!revision) {
                    if (visited.has(id)) continue;
                    visited.add(id);
                    const reply = yield { fields: ['describe', String(slot), id], current };
                    current();
                    if (reply.op === 'absent' && !reply.bytes) continue;
                    check(reply.op === 'description' && reply.bytes, 'expected history description');
                    const row = await decodeRevision(share.vaultId, reply.bytes);
                    check(row.revisionId === id && row.deviceId === share.originalOwner && row.parents.length > 0,
                        'wrong history description');
                    stack.push({ id, revision: row });
                    for (const parent of row.parents) stack.push({ id: parent });
                    continue;
                }
                if (!revision.parents.every(parent => available.has(parent))) continue;
                // A peer may have explicitly offered a predecessor we already
                // have in this file. Reuse only the exact bytes, retaining the
                // offered metadata. Never source an offer from local history.
                const saved = known.has(id) && await local.read(share.vaultId, id);
                if (saved) {
                    await store.save({ revision, bytes: saved.bytes }, current);
                } else {
                    const reply = yield { fields: ['fetch', String(slot), id], current };
                    current();
                    check(reply.op === 'ancestor' && reply.bytes, 'expected history snapshot');
                    await store.save({ revision, bytes: reply.bytes }, current);
                }
                available.add(id);
            }
        }
    }
}

/** Each endpoint takes one turn requesting ancestors. Requests use the
 * confirmed catalog order and can reach only an explicitly staged version
 * of that publication. The responder never looks up an editor's files. */
export function exchangeHistory(db: IDBDatabase, network: PrivateNetwork, peer: string,
    endpoint: ExchangeEndpoint, histories: readonly OpenHistory[]) {
    const first = network.deviceId < peer;
    const { digest } = network.roster;
    let phase: 'start' | 'pull' | 'serve' | 'done' = 'start';
    let slots: Slots;
    let requests: ReturnType<typeof pull>;
    let historySent = 0, historyReceived = 0;

    async function next(reply?: Reply) {
        phase = 'pull';
        const step = reply ? await requests.next(reply) : await requests.next();
        if (!step.done) {
            const { fields, current } = step.value;
            current();
            return endpoint.send(fields, undefined, async () => current());
        }
        if (first) {
            phase = 'serve';
            return endpoint.send(['turn']);
        }
        phase = 'done';
        return endpoint.end();
    }

    async function ready(confirmed: Slots) {
        check(phase === 'start', 'history started');
        slots = confirmed;
        requests = pull(db, network, slots, histories, endpoint);
        if (first) return next();
        phase = 'serve';
    }

    async function message(fields: string[], bytes?: ArrayBuffer) {
        endpoint.check();
        const [op, slot, id] = fields;
        if (phase === 'pull') {
            check(fields.length === 1, 'history reply');
            if (op === 'ancestor') historyReceived++;
            return next({ op, bytes });
        }
        check(phase === 'serve' && !bytes, 'history request');
        if (fields.length === 1) {
            if (!first && op === 'turn') return next();
            check(first && op === 'end', 'history turn');
            await network.checkPeer(peer, digest);
            phase = 'done';
            return endpoint.finish();
        }
        check(fields.length === 3 && (op === 'describe' || op === 'fetch') &&
            /^([1-9][0-9]*|0)$/.test(slot) && Number(slot) < slots.length && isDigest(id), 'history request');
        const share = slots[Number(slot)];
        const store = share && stagedHistory(db, network, share);
        if (op === 'describe') {
            const revision = await store?.describe(id);
            if (!revision) return endpoint.send(['absent']);
            return endpoint.send(['description'], encodeRevision(revision));
        }
        const snapshot = await store?.read(id);
        check(snapshot, 'history unavailable');
        await endpoint.send(['ancestor'], snapshot.bytes);
        historySent++;
    }

    return {
        ready, message,
        result() {
            check(phase === 'done', 'incomplete history');
            return { historySent, historyReceived };
        }
    };
}
