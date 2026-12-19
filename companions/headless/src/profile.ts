import { deserialize, serialize } from 'bun:jsc';
import { readdirSync } from 'node:fs';
import { check, generateIdentity, hash, identity, isDigest } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { profileFiles } from './files';

// Use the runtime's structured clone, just as the browser persists the
// device object. A profile is local state, not a portable vault backup.
export async function openProfile(directory: string, create = false) {
    const files = profileFiles(directory, create);
    let record = files.open();
    if (!record && create) {
        const keys = await generateIdentity();
        check(readdirSync(directory).length === 0, 'profile not empty');
        files.create(serialize(keys, { binaryType: 'nodebuffer' }));
        record = files.open();
    }
    check(record, 'profile unavailable');
    const local = await identity(deserialize(record.bytes));
    const { ensureCurrent, add, read } = record;
    const peerId = (key: string) => hash(new TextEncoder().encode(key).buffer);
    ensureCurrent();
    return {
        local, ensureCurrent,
        async save(peer: Pair, current: () => boolean) {
            const id = await peerId(peer.key);
            const bytes = serialize({ version: 1, owner: local.publicKey, peer }, { binaryType: 'nodebuffer' });
            check(current(), 'pairing stopped');
            add(id, bytes);
        },
        async devices() {
            ensureCurrent();
            const devices: Pair[] = [];
            for (const file of readdirSync(directory).sort()) {
                if (!file.endsWith('.peer')) continue;
                const id = file.slice(0, -5);
                const value = deserialize(read(id));
                const peer: Pair = value?.peer;
                check(value?.version === 1 && value.owner === local.publicKey &&
                    typeof peer?.key === 'string' && isDigest(peer.secret) && await peerId(peer.key) === id,
                    'unexpected device record');
                devices.push(peer);
            }
            ensureCurrent();
            return devices;
        }
    };
}
