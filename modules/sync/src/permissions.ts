import { check } from '@keewebx/crypto';

export type Action = 'announce' | 'send' | 'receive' | 'apply';
export type Guard = (action: Action) => void;

/** A grant is local to one unlocked vault and one device key. No transitive trust. */
export class Permissions {
    private grants = new Map<string, Set<Action>>();

    grant(vault: string, peer: string, actions: Action[]) {
        const key = JSON.stringify([vault, peer]);
        const allowed = new Set(actions);
        this.grants.set(key, allowed);
        return (action: Action) => check(this.grants.get(key) === allowed && allowed.has(action), 'access denied');
    }

    revoke(vault: string, peer: string) { this.grants.delete(JSON.stringify([vault, peer])); }
    suspend() { this.grants.clear(); }
}
