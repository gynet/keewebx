import { check } from '@keewebx/crypto';

export type Action = 'announce' | 'send' | 'receive' | 'apply';
export type Guard = (action: Action) => void;

// A tuple keeps vault and device identifiers distinct even if they contain separators.
function membership(vault: string, peer: string): string {
    return JSON.stringify([vault, peer]);
}

/** Each guard belongs to one device in one unlocked vault. */
export class Permissions {
    private readonly grants = new Map<string, ReadonlySet<Action>>();

    grant(vault: string, peer: string, actions: readonly Action[]): Guard {
        const key = membership(vault, peer);
        const allowed = new Set(actions);
        this.grants.set(key, allowed);
        // Replacing a grant invalidates outstanding work, even with identical permissions.
        return action => check(this.grants.get(key) === allowed && allowed.has(action), 'access denied');
    }

    revoke(vault: string, peer: string) {
        this.grants.delete(membership(vault, peer));
    }

    suspend() {
        this.grants.clear();
    }
}

export * from './membership';
export * from './enrollment';
export * from './enrollment-exchange';
export * from './revocation';
export * from './introduction';
export { maxRosterBytes, proveNetworkMember, type NetworkMember, type NetworkPin, type NetworkRoster, type SignedRoster } from './network-roster';
export { shareKey, type NetworkState, type ShareEvent, type ShareKey, type SharedVault, type StoppedShare } from './network-catalog';
export * from './network';
export { exchangeCatalog } from './network-catalog-exchange';
export * from './network-store';
export { maxRosterChanges, type RosterCheckpoint, type RosterUpdate } from './network-history';
export { maxCheckpoints, type RecoveryRequest, type RecoveryReply } from './network-recovery';
export * from './network-admission';
export * from './network-admission-exchange';
export { memberSecret } from './network-discovery';
