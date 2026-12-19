import type { Peer } from './store';

export type Receipt = Pick<Peer, 'name' | 'key' | 'head' | 'pendingHead' | 'paused' | 'removed' | 'confirmed'> & { pending: boolean };
export type ConnectionState = 'waiting' | 'syncing' | 'confirmed' | 'review' | 'failed';

// Presence and two-way sync receipts cannot attest to a copy stored on a node.
export function backupState(ready: boolean, current: boolean, confirmed: boolean) {
    if (!ready) return 'unsaved';
    return current && confirmed ? 'confirmed' : 'unconfirmed';
}

export function confirmationDate(timestamp: number | undefined): Date | undefined {
    if (timestamp === undefined || timestamp <= 0 || !Number.isSafeInteger(timestamp)) return;
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? date : undefined;
}

// A receipt is history. Only a live session that has confirmed this exact
// revision can count towards the current status.
export function progressFor(peers: readonly Receipt[], head: string, status: (peer: Receipt) => ConnectionState | undefined,
    sharing?: { backups: Pick<ReadonlySet<string>, 'has'>; linked: ReadonlySet<string> }) {
    const selected: Receipt[] = [];
    const confirmed: Receipt[] = [];
    const states = new Map<Receipt, ConnectionState | undefined>();
    const lastVersion = new Map<Receipt, 'same' | 'different'>();
    let synced = 0;
    let waiting = true;
    let reviewCount = 0;
    const branches = new Set<string>();
    let branchesKnown = true;
    for (const peer of peers) {
        if (peer.paused || peer.removed) continue;
        const state = peer.pending ? 'review' : status(peer);
        // Exclude only the editor link created by sharing with a node. A
        // legacy copy grant can coexist with an independent manual sync.
        if (sharing?.backups.has(peer.key) && sharing.linked.has(peer.key) && state !== 'review') continue;
        selected.push(peer);
        states.set(peer, state);
        if (state && state !== 'failed' && state !== 'waiting') waiting = false;
        if (state === 'review') {
            reviewCount++;
            if (peer.pending && peer.pendingHead) branches.add(peer.pendingHead);
            else branchesKnown = false;
        }
        if (!confirmationDate(peer.confirmed)) continue;
        synced++;
        if (!head || !peer.head) continue;
        const matches = peer.head === head;
        lastVersion.set(peer, matches ? 'same' : 'different');
        if (matches && state === 'confirmed') confirmed.push(peer);
    }
    // These are device counts. An absent confirmation does not imply a queued write.
    const awaiting = selected.length - reviewCount - confirmed.length;
    const branchCount = branchesKnown ? branches.size : undefined;
    return {
        selected, confirmed, waiting, synced, review: reviewCount > 0, reviewCount,
        branchCount, awaiting, states, lastVersion
    };
}
