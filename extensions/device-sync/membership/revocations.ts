import { check } from '@keewebx/crypto';
import { verifyRevocation, type Revocation, type VerifiedMembership } from '@keewebx/mesh';
import { fileRecords } from 'storage/file-records';
import { revokeUploads, vaultStateKey } from '../records';
import { fileTransaction, type Guard } from '../revisions/transaction';
import type { VaultState } from '../store';

export function revocationRecords(fileId: string) {
    const membership = fileRecords(fileId, 'membership');
    return {
        head: membership.key('head'),
        withdrawn: membership.key('withdrawn'),
        pending: (peer: string) => membership.key('outbound', peer)
    };
}

function same(a: Revocation, b: Revocation) {
    return a.vaultId === b.vaultId && a.ownerKey === b.ownerKey && a.deviceId === b.deviceId &&
        a.epoch === b.epoch && a.signature === b.signature;
}

/** One notice per removed peer. Issuing a new grant cancels any undelivered
 * older notice in the same transaction that advances the owner's roster.
 */
export function revocationStore(db: IDBDatabase, fileId: string, vaultId: string, ownerKey: string, current: Guard,
    load: () => Promise<VerifiedMembership | undefined>, invalidate: () => void) {
    const keys = revocationRecords(fileId);
    const stateKey = vaultStateKey(fileId);
    function readNotice(key: string[]) {
        return fileTransaction<Revocation | undefined>(db, fileId, 'readonly', current,
            ({ store, read, finish }) => read(store.get(key), finish));
    }

    async function withdrawn(localKey: string) {
        const saved = await readNotice(keys.withdrawn);
        if (!saved) return;
        const verified = await verifyRevocation(vaultId, ownerKey, localKey, saved);
        current();
        return verified;
    }

    async function pending(peer: string) {
        const saved = await readNotice(keys.pending(peer));
        if (!saved) return;
        const verified = await verifyRevocation(vaultId, ownerKey, peer, saved);
        const roster = await load();
        check(roster && roster.checkpoint.epoch >= verified.epoch &&
            !roster.list.members.some(member => member.deviceId === peer), 'stale revocation');
        await present(verified);
        return verified;
    }

    async function present(notice: Revocation) {
        const saved = await readNotice(keys.pending(notice.deviceId));
        check(saved && same(saved, notice), 'stale revocation');
    }

    // Only acknowledge the exact notice sent on this authenticated channel.
    function acknowledge(notice: Revocation) {
        const expected = Object.freeze({ ...notice });
        const key = keys.pending(expected.deviceId);
        return fileTransaction<boolean>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
            read<Revocation | undefined>(store.get(key), saved => {
                if (!saved || !same(saved, expected)) return finish(false);
                store.delete(key);
                finish(true);
            });
        });
    }

    // Removing the active head also stops open tabs at their next policy or
    // admission check. Retain the encrypted snapshots and the user's file.
    async function apply(localKey: string, input: Revocation) {
        const notice = await verifyRevocation(vaultId, ownerKey, localKey, input);
        const previous = await load();
        if (previous) {
            check(previous.checkpoint.epoch < notice.epoch &&
                previous.list.members.some(member => member.deviceId === localKey), 'stale revocation');
            await fileTransaction<void>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
                read(store.get(keys.head), head => {
                    check(head?.checkpoint?.digest === previous.checkpoint.digest, 'stale membership');
                    read<VaultState | undefined>(store.get(stateKey), state => {
                        if (state?.storageGrants?.some(grant => grant.scope === vaultId)) {
                            revokeUploads(store, fileId, state, undefined, vaultId);
                            store.put(state, stateKey);
                        }
                        store.delete(keys.head);
                        store.put(notice, keys.withdrawn);
                        finish();
                    });
                });
            });
        } else {
            // A second removal can arrive after a short-lived regrant that
            // this device never installed. Advance only a known withdrawal.
            const old = await withdrawn(localKey);
            check(old && (same(old, notice) || old.epoch < notice.epoch), 'stale revocation');
            if (old.epoch < notice.epoch) {
                await fileTransaction<void>(db, fileId, 'readwrite', current, ({ store, read, finish }) => {
                    const head = store.get(keys.head);
                    read<Revocation | undefined>(store.get(keys.withdrawn), saved => {
                        check(!head.result && saved && same(saved, old), 'stale membership');
                        store.put(notice, keys.withdrawn);
                        finish();
                    });
                });
            }
        }
        invalidate();
        const saved = await withdrawn(localKey);
        check(saved && same(saved, notice), 'stale revocation');
        return saved;
    }

    return { pending, present, acknowledge, withdrawn, apply };
}
