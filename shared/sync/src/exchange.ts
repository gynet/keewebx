import { check, hash, isDigest, nonce } from '@keewebx/crypto';
import type { Session } from '@keewebx/p2p/session';
import type { Guard } from '@keewebx/mesh';
import { maxBytes } from '@keewebx/p2p/transport';

export interface Snapshot {
    head: string;
    base: string;
    replaces?: string;
    pending?: string;
    bytes: ArrayBuffer;
}
export interface VaultHost {
    read(): Promise<Snapshot>;
    equivalent?(local: Snapshot, remote: ArrayBuffer): Promise<boolean>;
    // Return the verified new snapshot or stage both branches for review.
    reconcile(local: Snapshot, remote: ArrayBuffer, sharedBase: boolean): Promise<Snapshot | undefined>;
    install(local: Snapshot, bytes: ArrayBuffer): Promise<Snapshot>;
    stage(local: Snapshot, bytes: ArrayBuffer, sharedBase: boolean): Promise<void>;
    confirm(local: Snapshot): Promise<void>;
}

/** One round per channel. The ordering of public keys only selects who runs a merge.
 * Both sides retain the last mutually confirmed encrypted snapshot as a three-way base.
 * A signed digest is a revision of the exact bytes. Wall clocks never select a winner.
 */
export function exchange(first: boolean, host: VaultHost, guard: Guard, send: Session['send'],
    done: (result: 'confirmed' | 'review') => void) {
    let phase = first ? 'start' : 'probe';
    let round = '';
    let local: Snapshot;
    const emit = (op: string, includeFile = false, expected = '') => {
        guard(includeFile ? 'send' : 'announce');
        return send([op, round, local.head, local.base, expected, local.replaces || '', local.pending || ''], includeFile ? local.bytes : undefined);
    };
    const read = async () => {
        guard('announce');
        const value = await host.read();
        check(value.bytes.byteLength && value.bytes.byteLength <= maxBytes &&
            await hash(value.bytes) === value.head, 'local snapshot');
        return value;
    };
    async function install(bytes: ArrayBuffer, head: string) {
        guard('apply');
        const saved = await host.install(local, bytes);
        check(saved.head === head && await hash(saved.bytes) === head, 'incomplete install');
        return saved;
    }
    async function confirm() {
        guard('apply');
        await host.confirm(local);
        guard('announce');
    }
    async function requestReview(head: string) {
        phase = 'finished';
        await emit('review', true, head);
        done('review');
    }
    return {
        async start() {
            if (!first) return;
            check(phase === 'start', 'started');
            round = nonce();
            local = await read();
            phase = 'reply';
            await emit('probe');
        },
        async receive(fields: string[], bytes?: ArrayBuffer) {
            guard('receive');
            const [op, id, head, base, expected, replaces, pending] = fields;
            check(fields.length === 7 && (!replaces || isDigest(replaces)) && (!pending || isDigest(pending)) && isDigest(id) && isDigest(head) && (!base || isDigest(base)) &&
                (!round || id === round), 'round');
            check(['result', 'review', 'held'].includes(op) ? isDigest(expected) : !expected, 'unexpected target');
            const sharedBase = !!base && base === local?.base;
            if (bytes) check(bytes.byteLength && bytes.byteLength <= maxBytes && await hash(bytes) === head, 'digest');
            if (phase === 'probe' && op === 'probe' && !bytes) {
                round = id;
                local = await read();
                phase = 'result';
                // Only omit bytes for equality or a proven one-sided change.
                const competing = local.replaces === head && replaces === local.head;
                await emit('reply', head !== local.head && (competing || !base || local.head !== base || local.base !== base));
            } else if (phase === 'reply' && op === 'reply') {
                phase = 'receipt';
                // Both users independently chose to keep their own snapshot.
                // Public key ordering elects the initiator, never the winner.
                if (head !== local.head && local.replaces === head && replaces === local.head) {
                    check(bytes, 'missing branch');
                    guard('apply');
                    await host.stage(local, bytes, sharedBase);
                    return requestReview(head);
                }
                if (head !== local.head && pending === local.head && local.pending === head) {
                    // Older clients could stage two equivalent re-saves before their first
                    // receipt. Retry only verified equality, never resolve a fork by age.
                    if (bytes && !local.base && !base && host.equivalent) {
                        guard('apply');
                        if (await host.equivalent(local, bytes)) return emit('result', true, head);
                    }
                    phase = 'finished';
                    await emit('held', false, head);
                    return done('review');
                }
                if (head === local.head || local.replaces === head) {
                    check(!bytes || local.replaces === head, 'redundant');
                } else if (base && base === local.base && head === base) {
                    check(!bytes, 'redundant');
                } else {
                    check(bytes, 'missing snapshot');
                    guard('apply');
                    if ((replaces === local.head && local.pending) || (base && base === local.base && local.head === base)) {
                        local = await install(bytes, head);
                    } else {
                        const next = await host.reconcile(local, bytes, sharedBase);
                        if (!next) return requestReview(head);
                        check(next.bytes.byteLength && next.bytes.byteLength <= maxBytes &&
                            await hash(next.bytes) === next.head, 'invalid merge result');
                        local = next;
                    }
                }
                await emit('result', local.head !== head, head);
            } else if (phase === 'result' && expected === local.head && (op === 'result' || op === 'review' || op === 'held')) {
                phase = 'finished';
                guard('apply');
                if (op === 'held') {
                    check(!bytes && local.pending === head && pending === local.head, 'pending');
                    return done('review');
                }
                if (op === 'review') {
                    check(bytes, 'missing branch');
                    await host.stage(local, bytes, sharedBase);
                    return done('review');
                }
                if (head !== local.head) {
                    check(local.replaces !== head || replaces !== local.head, 'competing resolutions');
                    check(bytes, 'missing result');
                    local = await install(bytes, head);
                }
                else check(!bytes, 'redundant');
                check(local.head === head, 'result');
                await confirm();
                await emit('receipt');
                done('confirmed');
            } else if (phase === 'receipt' && op === 'receipt' && head === local.head && !bytes) {
                phase = 'finished';
                await confirm();
                done('confirmed');
            } else throw Error('unexpected operation');
        }
    };
}
