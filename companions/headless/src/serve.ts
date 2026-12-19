import type { Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog, type Offer } from '@keewebx/sync/catalog';
import { backoffDelay, waitForRetry } from '@keewebx/sync/retry';
import { saveCatalogCopy } from './catalog-backup';
import { pairingNetwork } from './pair-device';
import type { HeadlessStore } from './store';

interface PeerOptions {
    transport: PairTransport;
    local: Identity;
    peer: Pair;
    signal: AbortSignal;
    current(): void;
    store?: HeadlessStore;
    log(message: string): void;
}

const listingTimeout = 45_000;
const copyTimeout = 90_000;

// A listing is valid for exactly one connection. The remote browser publishes a
// fresh listing on share changes. Never re-use an offer across a reconnect.
async function session({ transport, local, peer, signal, current, store, log }: PeerOptions) {
    const listed = Promise.withResolvers<Offer[]>();
    const closed = Promise.withResolvers<void>();
    let pending: ReturnType<typeof Promise.withResolvers<ArrayBuffer | undefined>> | undefined;
    let active = true;
    let online = false;
    let channel: Awaited<ReturnType<typeof catalog>> | undefined;
    function stop() {
        active = false;
        closed.resolve();
    }
    function available() {
        if (!active || signal.aborted) return false;
        current();
        return true;
    }
    signal.addEventListener('abort', stop, { once: true });
    let deadline = setTimeout(stop, listingTimeout);
    try {
        try {
            channel = await catalog(transport, local, pairingNetwork(), peer, {
                current: available,
                async list() { return []; },
                async read() { throw Error('No outbound offers'); },
                changed(state) {
                    if (state.declined) pending?.resolve(undefined);
                    if (state.ready) listed.resolve(state.available);
                },
                received(_offer, bytes) { pending?.resolve(bytes); },
                closed: stop
            });
        } catch {
            // A room can fail to open while offline. Check local state before retrying.
            current();
            return false;
        }
        const offers = await Promise.race([listed.promise, closed.promise]);
        clearTimeout(deadline);
        if (!offers || !available()) return false;
        online = true;
        log('Peer online.');
        if (store) {
            // request() itself emits changed events, including one immediately
            // before received(). Only a completed copy may advance the queue.
            for (const offer of offers) {
                if (!available()) break;
                deadline = setTimeout(stop, copyTimeout);
                pending = Promise.withResolvers<ArrayBuffer | undefined>();
                void channel.request(offer).catch(stop);
                const bytes = await Promise.race([pending.promise, closed.promise]);
                pending = undefined;
                clearTimeout(deadline);
                if (!bytes || !available()) continue;
                try {
                    const result = await saveCatalogCopy(store, local, peer, offer, bytes, () => {
                        if (!available()) throw Error('Session closed');
                    });
                    log(result === 'saved' ? 'Snapshot saved.' : 'Snapshot unchanged.');
                } catch (error) {
                    if (active) throw error;
                }
            }
        }
        await closed.promise;
        return true;
    } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', stop);
        stop();
        channel?.stop();
        if (online) log('Peer offline.');
    }
}

export async function servePeer(options: PeerOptions, wait = waitForRetry) {
    const { current, signal } = options;
    let failures = 0;
    while (!signal.aborted) {
        current();
        const connected = await session(options);
        if (signal.aborted) break;
        current();
        failures = connected ? 1 : failures + 1;
        try { await wait(backoffDelay(failures), signal); }
        catch (error) { if (!signal.aborted) throw error; }
    }
}
