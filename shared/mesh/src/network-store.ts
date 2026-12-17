import { check } from '@keewebx/crypto';
import type { NetworkState } from './network-catalog';
import { maxRosterChanges } from './network-history';
import { maxCheckpoints, type CheckpointIndex } from './network-recovery';
import type { SignedRoster } from './network-roster';
import { items } from './validation';

export interface StoredNetwork {
    readonly generation: number;
    readonly state: NetworkState;
    readonly previous?: readonly SignedRoster[];
    readonly checkpoints?: CheckpointIndex;
}

export type RosterChange =
    | { readonly kind: 'advance'; readonly previous: readonly SignedRoster[]; readonly checkpoints?: CheckpointIndex }
    | { readonly kind: 'recover' };

export interface NetworkStore {
    read(): Promise<StoredNetwork | undefined>;
    /** Replace the head and its history together. A recovery breaks the
     * contiguous history. Catalog edits leave both records unchanged. */
    save(expectedGeneration: number, state: NetworkState, guard: () => void, change?: RosterChange): Promise<boolean>;
}

// Run inside the generation-checked write. The network has already verified
// the signatures. Never concatenate lists on opposite sides of a gap.
export function nextNetworkRecord(saved: StoredNetwork | undefined, state: NetworkState,
    change?: RosterChange): StoredNetwork {
    const row = { generation: (saved?.generation ?? 0) + 1, state };
    if (!saved) {
        check(!change, 'unexpected network history');
        return row;
    }
    const { epoch, networkId, adminKey } = saved.state.roster;
    const distance = state.roster.epoch - epoch;
    check(state.roster.networkId === networkId && state.roster.adminKey === adminKey, 'network identity');
    if (!change) {
        check(distance === 0 && state.roster.signature === saved.state.roster.signature, 'unexpected roster change');
        return { ...saved, ...row };
    }
    if (change.kind === 'recover') {
        check(distance > maxRosterChanges && distance <= maxCheckpoints, 'network recovery range');
        return row;
    }
    check(change.kind === 'advance', 'invalid roster change');
    const lists = items(change.previous, maxRosterChanges);
    check(distance === lists.length && distance > 0 && lists.every((entry, index) =>
        entry.networkId === networkId && entry.adminKey === adminKey && entry.epoch === epoch + index),
        'invalid network history');
    const previous = [...(saved.previous ?? []), ...lists].slice(-maxRosterChanges);
    return change.checkpoints ? { ...row, previous, checkpoints: change.checkpoints } : { ...row, previous };
}
