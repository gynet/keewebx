import type { ConnectionState } from './progress';

export type MemberKind = 'desktop' | 'mobile' | 'headless';
export type Presence = 'online' | 'connecting' | 'disconnected' | 'paused' | 'offline';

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
