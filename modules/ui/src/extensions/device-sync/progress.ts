import type { Peer } from './store';

export type Receipt = Pick<Peer, 'name' | 'key' | 'head' | 'paused' | 'confirmed'> & { pending: boolean };
export type ConnectionState = 'waiting' | 'syncing' | 'confirmed' | 'review' | 'failed';

// A transport can disconnect after a durable receipt, or still be connected
// after a new edit. Neither event tells us which revision the peer accepted.
export function progressFor(peers: Receipt[], head: string) {
    const selected = peers.filter(peer => !peer.paused);
    const confirmed = selected.filter(peer => head && peer.confirmed && peer.head === head && !peer.pending);
    return {
        selected, confirmed,
        synced: selected.filter(peer => peer.confirmed).length,
        review: selected.some(peer => peer.pending)
    };
}
