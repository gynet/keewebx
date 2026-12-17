import { check, type Identity } from '@keewebx/crypto';
import { connect } from '@keewebx/p2p/session';
import type { PairTransport, Route } from '@keewebx/p2p/transport';
import { exchange, type VaultHost } from './exchange';
import type { Guard } from '@keewebx/mesh';

export type SyncProgress = 'syncing' | 'confirmed' | 'review';

export interface ReplicationHost extends VaultHost {
    onVaultSaved?(callback: () => void): () => void;
}

export interface Replication {
    changed(): void;
    close(): Promise<void>;
}

export interface ReplicationOptions {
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
    let unsubscribe: (() => void) | undefined;
    const current = () => {
        check(!stopped, 'closed');
        guard('announce');
    };
    function stop() {
        if (stopped) return;
        stopped = true;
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
        if (round || state === 'review') return;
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
    async function wake() {
        if (stopped || round || state !== 'confirmed') return;
        current();
        if (first) return begin();
        state = 'syncing';
        progress(state);
        await session.send(['changed']);
    }
    function changed() {
        void wake().catch(() => {
            lost();
            void session.close();
        });
    }
    const session = connect(transport, route, identity, vault, peer, {
        check: current,
        closed: lost,
        ready: begin,
        async message(fields, bytes) {
            if (first && fields.length === 1 && fields[0] === 'changed' && !bytes) return begin();
            if (!round && !first) await begin();
            check(round, 'unexpected frame');
            await round.receive(fields, bytes);
        }
    });
    return {
        changed,
        close() {
            stop();
            return session.close();
        }
    };
}

// Use a fresh authenticated channel after failure. Keep retries bounded when a
// peer stays offline. A visibility or network change starts a fresh cycle.
export function retryDelay(failures: number, random: () => number = Math.random) {
    if (!Number.isInteger(failures) || failures < 1 || failures > 6) return;
    return Math.min(60000, 3000 * 2 ** (failures - 1)) + Math.floor(random() * 2000);
}
