import { checkTurn, type TurnGrant } from './turn';
export { createTurnGrant, checkTurn, turnServer, type TurnGrant, type TurnInput, type TurnKind } from './turn';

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
}
export interface Route extends Network {
    room: string;
    secret: string;
}
export interface ChannelEvents {
    // Recheck the original session before attempting ICE recovery.
    checkCurrent?(): void;
    negotiating?(): void;
    unreachable?(reason: 'relay' | 'peer'): void;
    connected(localBinding: string, remoteBinding: string): Promise<void>;
    message(frame: unknown, payload?: Uint8Array): Promise<void>;
    closed(error?: unknown): void;
}
export interface Channel {
    send(frame: string[], payload?: Uint8Array): Promise<void>;
    close(): Promise<void>;
}
export const maxBytes = 32 * 1024 * 1024;

export function validateNetwork(network: Network): Network {
    if (!Array.isArray(network?.relays) || !Array.isArray(network.stun) ||
        !network.relays.length || network.relays.length > 8 || network.stun.length > 8) throw Error('network');
    for (const item of network.relays) {
        if (typeof item !== 'string' || !/^wss:\/\//i.test(item) || /[\s\\?#@]/.test(item)) throw Error('relay');
        const url = new URL(item);
        if (item.length > 512 || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
            throw Error('relay');
        }
    }
    for (const item of network.stun) {
        if (typeof item !== 'string') throw Error('stun');
        const match = /^stun:([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(item);
        if (!match || match[1].length > 253 || Number(match[2]) > 65535 ||
            match[1].split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw Error('stun');
    }
    if (network.turn !== undefined) checkTurn(network.turn);
    return network;
}
