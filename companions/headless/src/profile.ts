import { deserialize, serialize } from 'bun:jsc';
import { readdirSync } from 'node:fs';
import { check, generateIdentity, hash, identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { profileFiles } from './files';

// Use the runtime's structured clone, just as the browser persists the
// device object. A profile is local state, not a portable vault backup.
export async function openProfile(directory: string) {
    const files = profileFiles(directory);
    let record = files.open();
    if (!record) {
        const keys = await generateIdentity();
        check(readdirSync(directory).length === 0, 'profile not empty');
        files.create(serialize(keys, { binaryType: 'nodebuffer' }));
        record = files.open();
    }
    check(record, 'profile unavailable');
    const local = await identity(deserialize(record.bytes));
    const { ensureCurrent, add } = record;
    ensureCurrent();
    return {
        local, ensureCurrent,
        async save(peer: Pair, current: () => boolean) {
            const id = await hash(new TextEncoder().encode(peer.key).buffer);
            const bytes = serialize({ version: 1, owner: local.publicKey, peer }, { binaryType: 'nodebuffer' });
            check(current(), 'pairing stopped');
            add(id, bytes);
        }
    };
}
