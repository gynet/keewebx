import { setTimeout as delay } from 'node:timers/promises';
import { StorageError, storageError } from './errors';
import type { StoreLocation } from './files';
import { completeVaultHistory, observeStore, planVaultCompletion } from './store';

export type FollowUpdate =
    | { state: 'complete'; copied: number; heads: number }
    | { state: 'waiting'; missing: number }
    | { state: 'busy' };

type Observer = ReturnType<typeof observeStore>;

function receiver(to: Observer, from: Observer, vaultId: string, signal: AbortSignal) {
    let seen: number | undefined;
    let waitingAt: number | undefined;
    let busy = false;

    function current() {
        signal.throwIfAborted();
        from.assertCurrent();
        to.assertCurrent();
    }

    async function copy(version: number, destination: number): Promise<FollowUpdate> {
        try {
            const { copied, heads } = await completeVaultHistory(to.location, from.location, vaultId, current);
            return { state: 'complete', copied: copied.length, heads: heads.length };
        } catch (error) {
            current();
            if (!(error instanceof StorageError && error.code === 'missing')) throw error;
            // A child can arrive first. Distinguish an incomplete graph from
            // a missing file, and replan if the last parent just arrived.
            const { unavailable } = await planVaultCompletion(to.location, from.location, vaultId);
            if (unavailable.length) return { state: 'waiting', missing: unavailable.length };
            if (version !== from.version() || destination !== to.version()) throw new StorageError('busy');
            throw error;
        }
    }

    return async function poll(): Promise<FollowUpdate | undefined> {
        try {
            // Sample before copying so a concurrent arrival wakes the next poll.
            // Only a pending gap needs to wake on a target-side commit.
            const version = from.version();
            const destination = to.version();
            if (!busy && version === seen && (waitingAt === undefined || waitingAt === destination)) return;
            const report = await copy(version, destination);
            current();
            const silent = seen !== undefined && !busy && waitingAt === undefined &&
                report.state === 'complete' && !report.copied;
            seen = version;
            waitingAt = report.state === 'waiting' ? destination : undefined;
            busy = false;
            if (!silent) return report;
        } catch (error) {
            const failure = storageError(error);
            if (failure.code !== 'busy') throw failure;
            if (busy) return;
            busy = true;
            return { state: 'busy' };
        }
    };
}

/** Follow one vault in another local store. The source stays read-only and
 * the immutable revisions already in the target are the restart checkpoint. */
export async function* followVaultHistory(target: StoreLocation, source: StoreLocation,
    vaultId: string, signal: AbortSignal): AsyncGenerator<FollowUpdate> {
    if (signal.aborted) return;
    try {
        using from = observeStore(source);
        using to = observeStore(target);
        if (from.storeId === to.storeId) throw new StorageError('invalid-config');
        const poll = receiver(to, from, vaultId, signal);
        while (!signal.aborted) {
            const update = await poll();
            if (update && !signal.aborted) yield update;
            await delay(1000, undefined, { signal });
        }
    } catch (error) {
        if (signal.aborted) return;
        throw storageError(error);
    }
}
