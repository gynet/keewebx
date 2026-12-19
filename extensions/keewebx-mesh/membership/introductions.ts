import { check, type Identity } from '@keewebx/crypto';
import {
    introduce, maxMembers, readerPair, verifyIntroduction, type Introduction, type VerifiedMembership
} from '@keewebx/mesh';
import { fileTransaction, listRecords, type Guard, type Operation } from '../revisions/transaction';
import { membershipRecords } from './records';
import { browserMembership } from './registry';

/** Like Syncthing's introducer, scope contacts to one shared resource.
 * Only the owner stores all introductions. A reader stores its own pairs.
 * Loading and changing a ticket both check the persisted roster in the same
 * transaction. Another tab can change that roster during signature checks.
 */
export function browserIntroductions(db: IDBDatabase, fileId: string, roster: VerifiedMembership, current: Guard) {
    const { vaultId, ownerKey } = roster.checkpoint;
    const records = membershipRecords(fileId).introductions;
    const registry = browserMembership(db, fileId, vaultId, ownerKey, current);
    const admit = registry.admission(roster);
    function transaction<T>(mode: 'readonly' | 'readwrite', work: (operation: Operation<T>) => void) {
        return fileTransaction<T>(db, fileId, mode, current, op => admit(op, () => work(op)));
    }

    async function find(a: string, b: string) {
        const key = records.key(...readerPair(roster, a, b));
        const saved = await transaction<Introduction | undefined>('readonly',
            ({ store, read, finish }) => read(store.get(key), finish));
        if (saved === undefined) return;
        const ticket = await verifyIntroduction(roster, a, b, saved);
        await registry.policy(ticket.digest).current();
        return ticket;
    }

    // Two simultaneous offers must use the same secret. Keep the first
    // committed ticket and verify the winner before either side can send.
    async function persist(ticket: Introduction) {
        const key = records.key(ticket.first, ticket.second);
        await transaction<void>('readwrite', ({ store, read, finish }) => {
            read(store.getKey(key), existing => {
                if (!existing) store.add(ticket, key);
                finish();
            });
        });
        const stored = await find(ticket.first, ticket.second);
        check(stored, 'missing introduction');
        return stored;
    }

    return {
        async issue(owner: Identity, a: string, b: string) {
            check(owner.publicKey === ownerKey, 'introduction owner');
            const existing = await find(a, b);
            if (existing) return existing;
            return persist(await introduce(owner, roster, a, b));
        },

        async install(local: string, peer: string, input: Introduction) {
            const ticket = await verifyIntroduction(roster, local, peer, input);
            const stored = await persist(ticket);
            check(stored.secret === ticket.secret, 'conflicting introduction');
        },

        async lookup(local: string, peer: string) {
            const ticket = await find(local, peer);
            check(ticket, 'missing introduction');
            return ticket;
        },

        async neighbors(local: string) {
            roster.guard(local)('read');
            check(local !== ownerKey, 'introduction target');
            let count = 0;
            const tickets = await transaction<Introduction[]>('readonly', op =>
                listRecords(op, records.range(), cursor => {
                    check(++count < maxMembers, 'introduction limit');
                    const ticket: Introduction = cursor.value;
                    const { first, second } = ticket;
                    check((local === first || local === second) &&
                        indexedDB.cmp(cursor.key, records.key(first, second)) === 0, 'introduction record');
                    return ticket;
                }));
            const peers = await Promise.all(tickets.map(async ticket => {
                const peer = local === ticket.first ? ticket.second : ticket.first;
                await verifyIntroduction(roster, local, peer, ticket);
                return peer;
            }));
            await registry.policy(roster.checkpoint.digest).current();
            return peers;
        }
    };
}
