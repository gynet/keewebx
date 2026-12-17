import { check } from '@keewebx/crypto';
import type { Revocation } from '@keewebx/mesh';
import { runExchange } from '@keewebx/p2p';
import { address, pin, type MemberLink } from './link';
import { browserMembership } from './registry';

/** A notice can be retried on the next owner-to-device connection. Keep it
 * until this exact peer has signed the receipt and the exchange has drained.
 */
export async function deliverRemoval(db: IDBDatabase, fileId: string, vaultId: string, options: MemberLink) {
    const link = pin(options, 'revoke');
    const { identity: { publicKey: ownerKey }, peer: recipient } = link;
    const { revocations } = browserMembership(db, fileId, vaultId, ownerKey, link.check);
    const notice = await revocations.pending(recipient);
    if (!notice) return false;
    const channel = await address(link, { vaultId, ownerKey, recipient });
    const beforeDispatch = () => revocations.present(notice);
    await beforeDispatch();
    await runExchange({ ...channel, beforeDispatch }, endpoint => {
        const epoch = String(notice.epoch);
        let pending = true;
        return {
            ready: () => endpoint.send(['remove', epoch, notice.signature]),
            async message(fields, bytes) {
                check(pending && !bytes && fields.length === 2 && fields[0] === 'recorded' &&
                    fields[1] === epoch, 'revocation receipt');
                pending = false;
                await endpoint.end();
            }
        };
    });
    return revocations.acknowledge(notice);
}

/** Listen only for the independently pinned owner of this local vault.
 * The host retains the pair for retries even after the vault grant is gone.
 */
export async function receiveRemoval(db: IDBDatabase, fileId: string, vaultId: string, options: MemberLink) {
    const link = pin(options, 'revoke');
    const { identity: { publicKey: deviceId }, peer: ownerKey } = link;
    const channel = await address(link, { vaultId, ownerKey, recipient: deviceId });
    let saved: Revocation | undefined;
    await runExchange(channel, endpoint => {
        const { revocations } = browserMembership(db, fileId, vaultId, ownerKey, endpoint.check);
        return {
            async message(fields, bytes) {
                const [kind, version, signature] = fields;
                if (saved) {
                    check(kind === 'end' && fields.length === 1 && !bytes, 'revocation end');
                    return endpoint.finish();
                }
                const epoch = Number(version);
                check(!bytes && kind === 'remove' && fields.length === 3 && String(epoch) === version,
                    'revocation notice');
                saved = await revocations.apply(deviceId, { vaultId, ownerKey, deviceId, epoch, signature });
                await endpoint.send(['recorded', version], undefined, async () => {
                    const latest = await revocations.withdrawn(deviceId);
                    check(latest && latest.signature === signature, 'stale revocation');
                });
            }
        };
    });
    check(saved, 'missing revocation');
    return saved.epoch;
}
