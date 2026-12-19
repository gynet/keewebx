import { check } from '@keewebx/crypto';
import { shareKey, type PrivateNetwork, type SharedVault } from '@keewebx/mesh';
import type { ExchangeEndpoint } from '@keewebx/p2p';
import { decodeRevision, encodeRevision } from '@keewebx/sync/revision-codec';
import type { VaultRevision } from '@keewebx/sync/revision';
import { checkInitial, initialCopy, stagedShares } from './replicas';
import type { exchangeHistory } from './history-exchange';

type Phase = 'start' | 'inventory' | 'offers' | 'revision' | 'snapshot' | 'stored' | 'end' | 'done';

function flags(size: number) {
    const bytes = new Uint8Array(size + 1);
    bytes[0] = 1;
    return bytes;
}

function unpack(bytes: ArrayBuffer | undefined, size: number) {
    check(bytes && bytes.byteLength === size + 1, 'initial inventory length');
    const bits = new Uint8Array(bytes);
    check(bits[0] === 1 && bits.every(value => value <= 1), 'initial inventory format');
    return bits;
}

/** Both endpoints already confirmed the same ordered catalog. Use its positions
 * rather than accepting file or revision IDs from the other device. A leading
 * format byte keeps even an empty inventory a nonempty binary frame. */
export function exchangeInitial(db: IDBDatabase, network: PrivateNetwork, peer: string, endpoint: ExchangeEndpoint,
    history?: ReturnType<typeof exchangeHistory>) {
    const { digest } = network.roster;
    const ends = network.deviceId < peer;
    const tasks: { share: SharedVault; send: boolean }[] = [];
    let phase: Phase = 'start';
    let shares: (SharedVault | undefined)[];
    let requested: Uint8Array;
    let offered: Uint8Array;
    let position = 0;
    let missing = 0;
    let received = 0;
    let pending: VaultRevision | undefined;

    async function ready() {
        check(phase === 'start', 'initial exchange started');
        const { index } = await network.catalogFor(peer, digest);
        endpoint.check();
        const visible = new Map(network.shares.map(share => [shareKey(share), share]));
        const stored = await stagedShares(db, network, endpoint.check);
        shares = index.map(([key]) => visible.get(key));
        // A hidden entry and a complete entry make the same request: none.
        // Never announce available copies unless the other editor needs one.
        const status = flags(shares.length);
        shares.forEach((share, i) => {
            if (share && !stored.has(shareKey(share))) status[i + 1] = 1;
        });
        requested = status;
        phase = 'inventory';
        await endpoint.send(['inventory'], status.buffer);
    }

    // Drain one revision at a time, in the same order on both devices.
    // The next sender cannot start until the previous copy is durable.
    async function advance() {
        endpoint.check();
        const task = tasks[position];
        if (!task) {
            if (history) {
                phase = 'done';
                return history.ready(shares);
            }
            phase = ends ? 'done' : 'end';
            if (ends) await endpoint.end();
            return;
        }
        phase = task.send ? 'stored' : 'revision';
        if (!task.send) return;
        const snapshot = await initialCopy(db, network, task.share).read();
        check(snapshot, 'initial copy unavailable');
        await endpoint.send(['revision'], encodeRevision(snapshot.revision));
        await endpoint.send(['snapshot'], snapshot.bytes);
    }

    async function message(fields: string[], bytes?: ArrayBuffer) {
        endpoint.check();
        if (history && phase === 'done') return history.message(fields, bytes);
        check(phase !== 'start' && phase !== 'done' && fields.length === 1 && fields[0] === phase, 'initial phase');
        if (phase === 'inventory') {
            const remote = unpack(bytes, shares.length);
            const response = flags(shares.length);
            shares.forEach((share, i) => {
                if (share && !requested[i + 1] && remote[i + 1]) response[i + 1] = 1;
            });
            offered = response;
            phase = 'offers';
            return endpoint.send(['offers'], response.buffer);
        }
        if (phase === 'offers') {
            const remote = unpack(bytes, shares.length);
            shares.forEach((share, i) => {
                check(!remote[i + 1] || requested[i + 1], 'unsolicited initial copy');
                if (share && (remote[i + 1] || offered[i + 1])) {
                    tasks.push({ share, send: !!offered[i + 1] });
                } else if (requested[i + 1]) {
                    missing++;
                }
            });
            return advance();
        }
        if (phase === 'end') {
            check(!bytes, 'initial end');
            await network.checkPeer(peer, digest);
            phase = 'done';
            return endpoint.finish();
        }
        const { share } = tasks[position];
        if (phase === 'revision') {
            check(bytes, 'missing initial metadata');
            pending = await decodeRevision(share.vaultId, bytes);
            checkInitial(share, pending);
            phase = 'snapshot';
            return;
        }
        if (phase === 'snapshot') {
            check(bytes && pending, 'missing initial bytes');
            await initialCopy(db, network, share).save({ revision: pending, bytes }, endpoint.check);
            pending = undefined;
            received++;
            await endpoint.send(['stored']);
        } else {
            check(phase === 'stored' && !bytes, 'initial receipt');
        }
        position++;
        return advance();
    }

    return {
        ready, message,
        result() {
            check(phase === 'done' && position === tasks.length, 'incomplete initial exchange');
            const extra = history?.result() ?? { historySent: 0, historyReceived: 0 };
            return { sent: position - received, received, missing, ...extra };
        }
    };
}
