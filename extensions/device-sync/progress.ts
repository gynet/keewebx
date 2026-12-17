import type { Peer } from './store';

export type Receipt = Pick<Peer, 'name' | 'key' | 'head' | 'paused' | 'removed' | 'confirmed'> & { pending: boolean };
export type ConnectionState = 'waiting' | 'syncing' | 'confirmed' | 'review' | 'failed';

// A receipt is history. Only a live session that has confirmed this exact
// revision can count towards the current status.
export function progressFor(peers: Receipt[], head: string, status: (peer: Receipt) => ConnectionState | undefined) {
    const selected = peers.filter(peer => !peer.paused);
    const confirmed = selected.filter(peer => head && peer.confirmed && peer.head === head && !peer.pending && status(peer) === 'confirmed');
    return {
        selected, confirmed,
        waiting: selected.every(peer => {
            const connection = status(peer);
            return !connection || connection === 'failed' || connection === 'waiting';
        }),
        synced: selected.filter(peer => peer.confirmed).length,
        review: selected.some(peer => peer.pending)
    };
}
