import { check, isDigest, nonce, type Identity } from '@keewebx/crypto';
import {
    approveEnrollment, beginEnrollment, removeMember, vaultMembership, type Revocation,
    type Enrollment, type MembershipAction, type MembershipCheckpoint, type SignedMembership, type VerifiedMembership
} from '@keewebx/mesh';
import { membershipRecords } from './records';
import { revocationStore } from './revocations';
import { clearUploads, vaultStateKey, type StorageGrant } from '../records';
import { fileTransaction, type Guard, type Operation } from '../revisions/transaction';
import { notifyReportCommit } from '../revisions/report-changes';
import type { VaultState } from '../store';

interface Head {
    checkpoint: MembershipCheckpoint;
    list: SignedMembership;
}

export interface StorageDestination extends StorageGrant {
    readonly ownerKey: string;
    readonly membershipDigest: string;
}

function same(a: MembershipCheckpoint, b: MembershipCheckpoint) {
    return a.vaultId === b.vaultId && a.ownerKey === b.ownerKey && a.epoch === b.epoch && a.digest === b.digest;
}

// A list can remove permission, never choose a destination on this device.
// Preserve outstanding work only across uninterrupted, explicit grants.
function rotate(store: IDBObjectStore, fileId: string, state: VaultState, previous: MembershipCheckpoint | null,
    next: VerifiedMembership) {
    if (!state.storageGrants) return;
    const { vaultId, ownerKey, digest } = next.checkpoint;
    const roles = new Map(next.list.members.map(member => [member.deviceId, member.capabilities]));
    state.storageGrants = state.storageGrants.filter(grant => {
        if (grant.scope !== vaultId) return true;
        if (previous && grant.membershipDigest === previous.digest && roles.get(ownerKey)?.includes('submit') &&
            roles.get(grant.key)?.includes('storage-only')) {
            grant.membershipDigest = digest;
            return true;
        }
        clearUploads(store, fileId, grant);
        return false;
    });
    if (!state.storageGrants.length) delete state.storageGrants;
    store.put(state, vaultStateKey(fileId));
}

/** The caller pins the local file, opaque vault ID and owner independently of
 * incoming data. The local checkpoint prevents rollback by remote peers or
 * stale tabs. It cannot detect restoring all browser data from an old backup.
 */
export function browserMembership(db: IDBDatabase, fileId: string, vaultId: string, ownerKey: string, current: Guard) {
    // One local file cannot be silently rebound to a different network.
    const records = membershipRecords(fileId);
    const headKey = records.head;
    const stateKey = vaultStateKey(fileId);
    let active: string | undefined;
    function observe(verified: VerifiedMembership): VerifiedMembership {
        const digest = verified.checkpoint.digest;
        active = digest;
        return Object.freeze({
            ...verified,
            guard(peer: string) {
                const guard = verified.guard(peer);
                return (action: MembershipAction) => {
                    current();
                    check(active === digest, 'stale membership');
                    guard(action);
                };
            }
        });
    }
    const head = () => fileTransaction<Head | undefined>(db, fileId, 'readonly', current,
        ({ store, read, finish }) => read(store.get(headKey), finish));

    async function load() {
        const saved = await head();
        if (!saved) {
            active = undefined;
            return;
        }
        const signed = await vaultMembership(vaultId, ownerKey, saved.checkpoint).accept(saved.list);
        const latest = await head();
        check(latest && same(saved.checkpoint, signed.checkpoint) && same(latest.checkpoint, saved.checkpoint),
            'stale membership');
        return observe(signed);
    }

    const revocations = revocationStore(db, fileId, vaultId, ownerKey, current, load, () => { active = undefined; });

    async function save(previous: MembershipCheckpoint | null, verified: VerifiedMembership,
        change?: { removed: Revocation } | { joining: string }) {
        const { checkpoint, list } = verified;
        const committed = await fileTransaction<MembershipCheckpoint>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
            const withdrawn = store.get(records.withdrawn);
            read<Head | undefined>(store.get(headKey), saved => {
                const blocked: Revocation | undefined = withdrawn.result;
                if (blocked) {
                    check(!saved && change && 'joining' in change && blocked.deviceId === change.joining &&
                        blocked.ownerKey === ownerKey && blocked.vaultId === vaultId &&
                        checkpoint.epoch > blocked.epoch, 'membership revoked');
                    store.delete(records.withdrawn);
                }
                if (saved && same(saved.checkpoint, checkpoint)) {
                    // An equal list does not prove this particular removal
                    // was queued. Only the winning transaction may report it.
                    check(!change || !('removed' in change), 'stale membership');
                    return finish(checkpoint);
                }
                check(previous ? saved && same(previous, saved.checkpoint) : saved === undefined, 'stale membership');
                read<VaultState | undefined>(store.get(stateKey), state => {
                    // An intervening epoch could have removed and re-added a
                    // destination. Only an unbroken chain may inherit consent.
                    const continuous = previous && checkpoint.epoch === previous.epoch + 1;
                    if (state) rotate(store, fileId, state, continuous ? previous : null, verified);
                    store.delete(records.introductions.range());
                    if (change && 'removed' in change) {
                        store.put(change.removed, records.pending(change.removed.deviceId));
                    }
                    const known = new Set(saved?.list.members.map(member => member.deviceId));
                    for (const member of list.members) {
                        if (!known.has(member.deviceId)) store.delete(records.pending(member.deviceId));
                    }
                    store.put({ checkpoint, list }, headKey);
                    notifyReportCommit(store, fileId);
                    finish(checkpoint);
                });
            });
        });
        active = committed.digest;
        return committed;
    }

    // The owner starts at genesis. Replicas bootstrap via a fresh enrollment
    // and can subsequently accept only updates linked to their local head.
    async function commit(expected: MembershipCheckpoint | null, input: SignedMembership) {
        current();
        const previous = expected && Object.freeze({ ...expected });
        const verified = await vaultMembership(vaultId, ownerKey, previous).accept(input);
        return save(previous, verified);
    }

    async function revoke(owner: Identity, peer: string, expected: MembershipCheckpoint) {
        const pinned = Object.freeze({ ...expected });
        const membership = await load();
        check(membership && same(pinned, membership.checkpoint), 'stale membership');
        const { next, notice } = await removeMember(owner, membership, peer);
        return save(pinned, next, { removed: notice });
    }

    // An explicit re-enrollment over the pinned owner's channel can
    // recover after missed epochs. A cached list or a third peer cannot.
    function join(localKey: string, expected?: MembershipCheckpoint) {
        const previous = expected && Object.freeze({ ...expected });
        const challenge = beginEnrollment(vaultId, ownerKey, localKey, current);
        return {
            request: challenge.request,
            async accept(reply: Enrollment) {
                const verified = await challenge.accept(reply);
                if (previous) {
                    const { checkpoint, list } = verified;
                    check(same(previous, checkpoint) || checkpoint.epoch > previous.epoch, 'stale membership');
                    if (checkpoint.epoch === previous.epoch + 1) {
                        check(list.previousDigest === previous.digest, 'membership chain');
                    }
                }
                const committed = await save(previous ?? null, verified, { joining: localKey });
                // A retry can find the same checkpoint already on disk. Verify
                // the signed list too before acknowledging durable membership.
                const stored = await load();
                check(stored && same(stored.checkpoint, committed), 'stale membership');
                return stored.checkpoint;
            }
        };
    }

    // The authenticated channel supplies the recipient. Do not release an
    // answer if another tab changed the owner's list while signing it.
    async function approve(owner: Identity, recipient: string, request: string, expected: MembershipCheckpoint) {
        const pinned = Object.freeze({ ...expected });
        const membership = await load();
        check(membership && same(pinned, membership.checkpoint), 'stale membership');
        const reply = await approveEnrollment(owner, membership, recipient, request, current);
        const latest = await head();
        check(latest && same(pinned, latest.checkpoint), 'stale membership');
        return reply;
    }

    // Only an explicit action on the owner's device can enable uploads.
    // Reopening an existing selection is read-only and never creates a grant.
    async function destination(localKey: string, peer: string, expected?: MembershipCheckpoint) {
        const consent = expected && Object.freeze({ ...expected });
        check(localKey === ownerKey && peer !== localKey, 'access denied');
        const verified = await load();
        check(verified, 'missing membership');
        if (consent) check(same(consent, verified.checkpoint), 'stale membership');
        verified.guard(ownerKey)('submit');
        verified.guard(peer)('storage-only');
        const membershipDigest = verified.checkpoint.digest;
        return fileTransaction<StorageDestination | undefined>(db, fileId, consent ? 'readwrite' : 'readonly', current,
            ({ store, read, finish }) => {
                const saved = store.get(headKey);
                read<VaultState | undefined>(store.get(stateKey), (state = { peers: [] }) => {
                    check(saved.result && same(saved.result.checkpoint, verified.checkpoint), 'stale membership');
                    const grants = state.storageGrants ?? [];
                    const matches = grants.filter(g => g.scope === vaultId && g.key === peer);
                    check(matches.length <= 1, 'ambiguous grant');
                    const existing = matches[0];
                    if (!existing && !consent) return finish(undefined);
                    check(!existing || (existing.membershipDigest === membershipDigest && isDigest(existing.grantId)), 'stale grant');
                    const grantId = existing ? existing.grantId : nonce();
                    const grant = { key: peer, scope: vaultId, grantId, membershipDigest };
                    if (!existing) {
                        state.storageGrants = [...grants, grant];
                        store.put(state, stateKey);
                        notifyReportCommit(store, fileId);
                    }
                    finish(Object.freeze({ ...grant, ownerKey }));
                });
            });
    }

    return {
        load, commit, join, approve, revoke, revocations,
        // Recheck the persisted digest before discovery and after signing a
        // response. A paused tab may have missed a newer membership list.
        policy(digest: string) {
            check(isDigest(digest), 'membership digest');
            return {
                digest,
                async current() {
                    const saved = await head();
                    check(saved && saved.checkpoint.ownerKey === ownerKey && saved.checkpoint.vaultId === vaultId &&
                        saved.checkpoint.digest === digest, 'stale membership');
                }
            };
        },
        // A prior successful handshake does not authorize a later write.
        // Read the checkpoint inside the same transaction as the file data.
        admission({ checkpoint }: VerifiedMembership) {
            return ({ store, read }: Pick<Operation<unknown>, 'store' | 'read'>, proceed: () => void) => {
                read<Head | undefined>(store.get(headKey), saved => {
                    check(saved && same(saved.checkpoint, checkpoint), 'stale membership');
                    proceed();
                });
            };
        },
        selected: (localKey: string, peer: string) => destination(localKey, peer),
        async select(localKey: string, peer: string, expected: MembershipCheckpoint) {
            const result = await destination(localKey, peer, expected);
            check(result, 'missing grant');
            return result;
        },
        async deselect({ key, scope, grantId, membershipDigest, ownerKey: owner }: StorageDestination) {
            check(owner === ownerKey && scope === vaultId && isDigest(grantId) && isDigest(membershipDigest),
                'wrong destination');
            return fileTransaction<boolean>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
                read<VaultState | undefined>(store.get(stateKey), state => {
                    const grant = state?.storageGrants?.find(g => g.key === key && g.scope === scope);
                    if (!state || !grant || grant.grantId !== grantId || grant.membershipDigest !== membershipDigest) {
                        return finish(false);
                    }
                    clearUploads(store, fileId, grant);
                    state.storageGrants = state.storageGrants?.filter(g => g !== grant);
                    if (!state.storageGrants?.length) delete state.storageGrants;
                    store.put(state, stateKey);
                    notifyReportCommit(store, fileId);
                    finish(true);
                });
            });
        }
    };
}
