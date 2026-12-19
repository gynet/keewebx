import { check, isDigest } from '@keewebx/crypto';
import { shareKey, type ShareEvent } from './network-catalog';
import { compareCatalogs, maxShares } from './network-catalog-index';
import type { PrivateNetwork } from './network';
import { items } from './validation';

// Upper bounds for a pair of strings per share and for a complete signed
// publication, including JSON punctuation and the longest safe epoch.
const indexLimit = 2 + maxShares * 272;
const eventLimit = 2 + maxShares * 704;

interface Endpoint {
    check(): void;
    send(fields: string[], bytes?: ArrayBuffer): Promise<void>;
    end(): Promise<void>;
    finish(): void;
}

function pack(rows: readonly unknown[], limit: number) {
    const bytes = new TextEncoder().encode(JSON.stringify(rows));
    check(bytes.byteLength <= limit, 'catalog size');
    return bytes.buffer;
}

function unpack(data: ArrayBuffer | undefined, limit: number) {
    check(data && data.byteLength > 0 && data.byteLength <= limit, 'catalog size');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

type Phase = 'start' | 'roster' | 'head' | 'index' | 'events' | 'confirmed' | 'end' | 'done';

interface FollowUp {
    ready(): Promise<void>;
    message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
}

/** Symmetric reconciliation over a single authenticated, ordered channel.
 * A lost receipt is safe: a new exchange compares the committed heads again.
 * A host using a separate protocol scope can continue on the same channel
 * only after both catalogs have committed and confirmed the same digest.
 */
export function exchangeCatalog(endpoint: Endpoint, network: PrivateNetwork, peer: string, followUp?: FollowUp) {
    const { digest } = network.roster;
    const ends = network.deviceId < peer;
    let generation = network.generation;
    let phase: Phase = 'start';
    let next: FollowUp | undefined;
    let local: Awaited<ReturnType<PrivateNetwork['catalogFor']>>;
    let remote: string;
    let plan: Awaited<ReturnType<typeof compareCatalogs>> | undefined;

    function current() {
        check(network.generation === generation && network.roster.digest === digest, 'network changed');
    }

    function confirm() {
        current();
        phase = 'confirmed';
        return endpoint.send(['confirmed', plan?.digest ?? local.digest]);
    }

    return {
        check: current,
        async ready() {
            check(phase === 'start', 'catalog started');
            await network.checkPeer(peer, digest);
            current();
            phase = 'roster';
            await endpoint.send(['roster', digest]);
        },
        async message(fields: string[], bytes?: ArrayBuffer) {
            current();
            if (next) return next.message(fields, bytes);
            check(phase !== 'start' && phase !== 'done' && fields[0] === phase, 'catalog phase');
            const binary = phase === 'index' || phase === 'events';
            check(fields.length === (binary || phase === 'end' ? 1 : 2) && binary === !!bytes, 'catalog frame');
            if (phase === 'roster') {
                check(fields[1] === digest, 'roster mismatch');
                local = await network.catalogFor(peer, digest);
                current();
                phase = 'head';
                return endpoint.send(['head', local.digest]);
            }
            if (phase === 'head') {
                remote = fields[1];
                check(isDigest(remote), 'catalog head');
                if (remote === local.digest) return confirm();
                phase = 'index';
                return endpoint.send(['index'], pack(local.index, indexLimit));
            }
            if (phase === 'index') {
                plan = await compareCatalogs(digest, local.index, remote, unpack(bytes, indexLimit), local.retainedCount);
                current();
                const { send } = plan;
                const delta = local.events.filter(event => send.has(shareKey(event)));
                phase = 'events';
                return endpoint.send(['events'], pack(delta, eventLimit));
            }
            if (phase === 'events') {
                check(plan, 'missing catalog index');
                const { receive } = plan;
                const delta = items<ShareEvent>(unpack(bytes, eventLimit), maxShares);
                check(delta.length === receive.length &&
                    delta.every((event, i) => event && shareKey(event) === receive[i]), 'unexpected share');
                await network.receiveCatalog(peer, digest, delta, plan.digest, endpoint.check);
                if (delta.length) generation++;
                return confirm();
            }
            if (phase === 'confirmed') {
                check(fields[1] === (plan?.digest ?? local.digest), 'catalog receipt');
                if (followUp) {
                    phase = 'done';
                    next = followUp;
                    return next.ready();
                }
                phase = ends ? 'done' : 'end';
                if (ends) await endpoint.end();
                return;
            }
            await network.checkPeer(peer, digest);
            current();
            phase = 'done';
            endpoint.finish();
        }
    };
}
