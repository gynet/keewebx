import { check, type Identity } from '@keewebx/crypto';
import { connect, type DeviceNameEvents } from '@keewebx/p2p/session';
import type { PairTransport, Route } from '@keewebx/p2p/transport';
import { exchange, type VaultHost } from './exchange';
import type { Guard } from '@keewebx/mesh';

export type SyncProgress = 'syncing' | 'confirmed' | 'review';

export interface ReplicationHost extends VaultHost {
    onVaultSaved?(callback: () => void): () => void;
}

export interface Replication {
    changed(): void;
    rename?(name: string): Promise<void>;
    /** A local decision has committed and can now start a fresh exchange. */
    resolved(): void;
    close(): Promise<void>;
}

export interface ReplicationOptions extends DeviceNameEvents {
    transport: PairTransport;
    route: Route;
    identity: Identity;
    vault: string;
    peer: string;
    guard: Guard;
    // Every round gets a fresh, revocable snapshot of the vault.
    host(): ReplicationHost;
    progress(state: SyncProgress): void;
    disconnected(): void;
}

/** One authenticated channel per grant. A save wakes an idle channel, never a
 * second round in parallel. Keep the original two-peer wire format. */
export function replicate(options: ReplicationOptions): Replication {
    const { transport, route, identity, vault, peer, guard, progress } = options;
    const first = identity.publicKey < peer;
    let round: ReturnType<typeof exchange> | undefined;
    let state: SyncProgress | undefined;
    let stopped = false;
    let connected = false;
    let closing: Promise<void> | undefined;
    let awaitingProbe: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const current = () => {
        check(!stopped, 'closed');
        guard('announce');
    };
    function stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(awaitingProbe);
        unsubscribe?.();
        unsubscribe = undefined;
        round = undefined;
    }
    function lost() {
        if (stopped) return;
        stop();
        options.disconnected();
    }
    async function begin() {
        current();
        if (round) return;
        clearTimeout(awaitingProbe);
        unsubscribe?.();
        unsubscribe = undefined;
        if (state !== 'syncing') {
            state = 'syncing';
            progress(state);
        }
        const host = options.host();
        round = exchange(first, host, guard, session.send, result => {
            current();
            state = result;
            round = undefined;
            if (result === 'confirmed') unsubscribe = host.onVaultSaved?.(changed);
            progress(result);
        });
        await round.start();
    }
    async function wake(from: 'confirmed' | 'review') {
        if (stopped || round || state !== from) return;
        current();
        if (first) return begin();
        state = 'syncing';
        progress(state);
        if (from === 'review') {
            // Older initiators ignore a save notification during review.
            // Wait only for their probe, never time out a running merge here.
            awaitingProbe = setTimeout(interrupt, 5000);
        }
        await session.send(['changed']);
    }
    function close() {
        stop();
        return closing ??= session.close();
    }
    function interrupt() {
        lost();
        // The owner already knows the session failed. Keep the rejected
        // close promise available to explicit callers without a second loss.
        void close().catch(() => {});
    }
    function changed() {
        void wake('confirmed').catch(interrupt);
    }
    function resolved() {
        void wake('review').catch(interrupt);
    }
    const session = connect(transport, route, identity, vault, peer, {
        check: current,
        deviceName: options.deviceName,
        named: options.named,
        connected() { connected = true; },
        unreachable(reason) {
            // Leave discovery running if just one discovery service failed.
            // An explicit peer failure can use the runtime's normal backoff
            // without also waiting for the silent-peer timeout.
            if (reason !== 'peer') return;
            queueMicrotask(() => {
                if (!connected && !stopped) interrupt();
            });
        },
        closed: lost,
        ready: begin,
        async message(fields, bytes) {
            if (first && fields.length === 1 && fields[0] === 'changed' && !bytes) return begin();
            if (!round && !first && fields[0] === 'probe' && !bytes) await begin();
            check(round, 'unexpected frame');
            await round.receive(fields, bytes);
        }
    });
    return {
        changed, resolved, close,
        async rename(name) {
            current();
            await session.rename?.(name);
        }
    };
}

export { retryDelay } from './retry';
