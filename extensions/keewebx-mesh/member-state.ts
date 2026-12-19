import { normalizeDeviceName } from '@keewebx/p2p/session';
import type { ConnectionState } from './progress';

export type MemberKind = 'desktop' | 'mobile' | 'headless';
export type MemberLabel = { kind: MemberKind | undefined } | { name: string };
export type Presence = 'online' | 'connecting' | 'disconnected' | 'paused' | 'offline';

export const memberNameLimit = 50;

export function normalizeMemberName(value: string) {
    const name = value.trim().slice(0, memberNameLimit);
    return name ? normalizeDeviceName(name) : '';
}

export interface DeviceNames {
    /** Effective label for views and receipts. */
    name: string;
    alias?: string;
    proposedName?: string;
}

export function deviceNames(alias: string, proposal?: string): DeviceNames {
    const local = normalizeMemberName(alias);
    const proposedName = proposal ? normalizeDeviceName(proposal) : '';
    return {
        name: local || proposedName,
        ...(local ? { alias: local } : {}),
        ...(proposedName ? { proposedName } : {})
    };
}

// Older records only have a local name. Preserve that choice even when the
// peer later proposes the same string and subsequently changes it.
export function memberAlias(device: DeviceNames): string {
    return device.alias ?? (device.proposedName === undefined ? device.name : '');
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
