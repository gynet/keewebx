import type { ConnectionState } from './progress';

export type MemberKind = 'desktop' | 'mobile' | 'headless';
export type MemberLabel = { kind: MemberKind | undefined } | { name: string };
export type Presence = 'online' | 'connecting' | 'disconnected' | 'paused' | 'offline';

export const memberNameLimit = 50;

export function normalizeMemberName(value: string) {
    return value.trim().slice(0, memberNameLimit);
}

interface NamedMember { key: string; name: string }

// A cleared alias intentionally overrides the older name saved on a receipt.
// Keep the historical name only when that device is no longer paired.
export function memberName(peer: NamedMember, paired: readonly NamedMember[]) {
    return paired.find(device => device.key === peer.key)?.name ?? peer.name;
}

export function memberKind(value: unknown): MemberKind | undefined {
    return value === 'desktop' || value === 'mobile' || value === 'headless' ? value : undefined;
}

// Only current sessions count. A saved receipt, pending review or a reachable
// discovery service says nothing about whether a device is connected now.
export function presence(enabled: boolean, offline: boolean, catalogReady: boolean,
    sessions: readonly (ConnectionState | undefined)[]): Presence {
    if (!enabled) return 'paused';
    if (offline) return 'offline';
    if (catalogReady || sessions.some(state => state === 'syncing' || state === 'confirmed' || state === 'review')) {
        return 'online';
    }
    return sessions.includes('waiting') ? 'connecting' : 'disconnected';
}
