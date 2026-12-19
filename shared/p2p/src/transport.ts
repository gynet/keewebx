import { networkHost } from './hostname';
import { checkTurn, type TurnGrant } from './turn';
export {
    createTurnGrant, createHeadlessTurnGrant, checkTurn, turnExpiry, turnServer,
    type TurnGrant, type TurnInput, type TurnKind
} from './turn';

/** One confidential, ordered, reliable channel. Callbacks run serially, after open returns.
 * Bindings identify the actual two endpoints of this channel, independently of signalling.
 * Never substitute a routing ID or a value supplied in a message for a channel binding.
 */
export interface PairTransport {
    open(route: Route, events: ChannelEvents, mode?: DiscoveryMode): Channel;
}
// On retry send one complete offer/answer. A passive listener only responds to a retry.
export type DiscoveryMode = 'bundled' | 'passive';
export interface Network {
    relays: string[];
    stun: string[];
    /** Live capability. Never restore it from a serialized preference or a peer. */
    turn?: TurnGrant;
    /** Optional per-session permission to request a relay after a failed direct negotiation. */
    requestRelay?(signal: AbortSignal): Promise<TurnGrant>;
}
export interface Route extends Network {
    room: string;
    secret: string;
    relayRoute?(signal: AbortSignal): Promise<Route>;
}
/** A transport interruption can be retried with a fresh authenticated session. */
export class ChannelInterrupted extends Error {}

export interface ChannelEvents {
    /** Advertise live catalog support on this channel only. */
    liveCatalog?: boolean;
    /** Advertise the protocol version only, never a name. */
    deviceNames?: boolean;
    negotiating?(): void;
    unreachable?(reason: 'relay' | 'peer'): void;
    connected(localBinding: string, remoteBinding: string): Promise<void>;
    message(frame: unknown, payload?: Uint8Array): Promise<void>;
    closed(error?: unknown): void;
}
export interface Channel {
    /** True only after the current peer advertises live catalog support. */
    readonly liveCatalog?: boolean;
    readonly deviceNames?: boolean;
    /** Transport round-trip time in milliseconds. Does not acknowledge application messages. */
    ping?(): Promise<number>;
    /** Sessions check after signing. A buffering transport must recheck after
     * its last asynchronous route lookup, before dispatching to the wire.
     * The check must be repeatable if the route changes before dispatch. */
    send(frame: string[], payload?: Uint8Array, beforeDispatch?: () => Promise<void>): Promise<void>;
    close(): Promise<void>;
}
export const maxBytes = 32 * 1024 * 1024;

export function validateNetwork(network: Network): Network {
    if (!Array.isArray(network?.relays) || !Array.isArray(network.stun) ||
        !network.relays.length || network.relays.length > 8 || network.stun.length > 8) throw Error('network');
    for (const item of network.relays) {
        if (typeof item !== 'string' || !/^wss:\/\//i.test(item) || /[\s\\?#@]/.test(item)) throw Error('relay');
        const authority = /^wss:\/\/(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::[1-9][0-9]{0,4})?(?:\/|$)/i.exec(item);
        const url = new URL(item);
        if (!authority || networkHost(authority[1]) !== url.hostname) throw Error('relay');
        if (item.length > 512 || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
            throw Error('relay');
        }
    }
    for (const item of network.stun) {
        if (typeof item !== 'string') throw Error('stun');
        const match = /^stun:([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(item);
        if (!match || Number(match[2]) > 65535) throw Error('stun');
        networkHost(match[1]);
    }
    if (network.turn !== undefined) checkTurn(network.turn);
    return network;
}
