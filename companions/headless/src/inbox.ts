import { isDigest } from '@keewebx/crypto';
import type { VaultRevision } from '@keewebx/sync/revision';
import { StorageError } from './errors';
import type { StoreLocation } from './files';
import { maxCiphertextBytes } from './sqlite';
import { openReceiverStore, type HeadlessStore } from './store';

type Request = { type: 'read'; revisionId: string } | { type: 'put'; revision: VaultRevision; bytes: string };

function payload(value: string) {
    if (typeof value !== 'string' || !value || value.length > 4 * Math.ceil(maxCiphertextBytes / 3)) {
        throw new StorageError('invalid-snapshot');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > maxCiphertextBytes || bytes.toString('base64') !== value) {
        throw new StorageError('invalid-snapshot');
    }
    return Uint8Array.from(bytes).buffer;
}

async function handle(store: HeadlessStore, vault: string, request: Request, current: () => void) {
    if (request?.type === 'read' && isDigest(request.revisionId)) {
        const entry = await store.read(vault, request.revisionId);
        if (!entry) return { type: 'missing' };
        return { type: 'snapshot', revision: entry.revision, bytes: Buffer.from(entry.bytes).toString('base64') };
    }
    if (request?.type !== 'put' || request.revision?.vaultId !== vault) throw new StorageError('invalid-snapshot');
    // The receiver store validates the snapshot and reads the durable winner
    // back before returning, including after a retry of a committed write.
    await store.putIfAbsent({ revision: request.revision, bytes: payload(request.bytes) }, current);
    return { type: 'stored' };
}

// A parent application owns discovery and the peer session. This local worker
// holds a single store handle and accepts one request at a time on inherited IPC.
export async function runInbox(directory: StoreLocation, vault: string) {
    const send = process.send?.bind(process);
    if (!process.connected || !send) throw new StorageError('invalid-config');
    const store = openReceiverStore(directory);
    const done = Promise.withResolvers<void>();
    let stopped = false;
    let active: Promise<void> | undefined;
    function stop(error?: unknown) {
        if (stopped) return;
        stopped = true;
        if (error) done.reject(error);
        else done.resolve();
    }
    const shutdown = () => stop();
    const reply = (message: object) => {
        if (!stopped) send(message, error => { if (error) stop(error); });
    };
    function receive(request: Request) {
        if (stopped) return;
        if (active) return stop(new StorageError('busy'));
        active = handle(store, vault, request, () => {
            if (stopped) throw new StorageError('closed');
        }).then(result => {
            active = undefined;
            reply(result);
        }).catch(stop);
    }
    process.on('message', receive);
    process.on('disconnect', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    process.on('error', stop);
    try {
        reply({ type: 'ready' });
        await done.promise;
    } finally {
        process.off('message', receive);
        process.off('disconnect', shutdown);
        process.off('SIGTERM', shutdown);
        process.off('SIGINT', shutdown);
        process.off('error', stop);
        await active;
        store.close();
    }
}
