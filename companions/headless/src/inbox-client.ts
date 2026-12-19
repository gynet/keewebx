import { spawn } from 'node:child_process';
import type { RevisionSnapshot, VaultRevision } from '@keewebx/sync/revision';
import type { StoreLocation } from './files';

type Reply = { type: 'ready' | 'missing' | 'stored' } |
    { type: 'snapshot'; revision: VaultRevision; bytes: string };

export interface InboxClient {
    read(revisionId: string): Promise<RevisionSnapshot | undefined>;
    put(snapshot: RevisionSnapshot): Promise<void>;
    close(): Promise<void>;
    /** Resolves on process exit, even when no request is waiting. */
    readonly exited: Promise<Error | undefined>;
}

const timeout = 10000;

/** Pass a script path to run it with Bun, or an executable to start it directly.
 * Only one request may be in flight. Check interrupted writes on a fresh worker. */
export async function openInbox(cli: string | { executable: string }, location: StoreLocation,
    vaultId: string): Promise<InboxClient> {
    const paths = typeof location === 'string' ? [location] : [location.state, '--data-dir', location.data];
    const [command, ...args] = typeof cli === 'string'
        ? [process.versions.bun ? process.execPath : 'bun', '--no-install', cli]
        : [cli.executable];
    const child = spawn(command, [...args, 'inbox', ...paths, '--vault', vaultId],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json' });
    const exited = Promise.withResolvers<Error | undefined>();
    let pending: ReturnType<typeof Promise.withResolvers<Reply>> | undefined;
    let closing: Promise<void> | undefined;
    let failure: Error | undefined;

    // The protocol has no request IDs. Retire the process on a timeout so
    // a late reply can never be mistaken for a subsequent confirmation.
    function fail(message: string) {
        if (failure) return failure;
        failure = Error(message);
        pending?.reject(failure);
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return failure;
    }

    child.on('error', () => {
        fail('Inbox process error');
        if (!child.pid) exited.resolve(failure); // No exit event after a failed spawn.
    });
    child.on('message', (reply: Reply) => {
        if (!pending || !reply?.type) return fail('Unexpected inbox message');
        pending.resolve(reply);
        pending = undefined;
    });
    child.once('disconnect', () => {
        if (!closing || pending) fail('Inbox disconnected unexpectedly');
    });
    // Node may omit "close" after an explicit IPC disconnect.
    child.once('exit', code => {
        if (!closing || pending || code !== 0) fail('Inbox exited unexpectedly');
        exited.resolve(failure);
    });

    async function request(message?: object) {
        if (failure) throw failure;
        if (closing || pending) throw Error('Inbox is closed or busy');
        const job = pending = Promise.withResolvers<Reply>();
        const timer = setTimeout(() => fail('Inbox response timeout'), timeout);
        try {
            if (message) {
                try { child.send(message, error => { if (error) fail('Inbox send failed'); }); }
                catch { fail('Inbox send failed'); }
            }
            return await job.promise;
        } finally {
            clearTimeout(timer);
            pending = undefined;
        }
    }

    async function shutdown() {
        // Finish the accepted request before disconnecting. Its own timer
        // bounds the wait, and failure is reported by both request and close.
        await pending?.promise.catch(() => {});
        const deadline = Promise.withResolvers<never>();
        const timer = setTimeout(() => deadline.reject(fail('Inbox shutdown timeout')), timeout);
        try {
            if (!failure && child.connected) child.disconnect();
            const error = await Promise.race([exited.promise, deadline.promise]);
            if (error) throw error;
        } finally { clearTimeout(timer); }
    }

    try {
        if ((await request()).type !== 'ready') throw fail('Inbox did not start');
    } catch (error) {
        await shutdown().catch(() => {});
        throw error;
    }
    return {
        exited: exited.promise,
        async read(revisionId) {
            const reply = await request({ type: 'read', revisionId });
            if (reply.type === 'missing') return;
            if (reply.type !== 'snapshot' || reply.revision?.vaultId !== vaultId ||
                reply.revision.revisionId !== revisionId || typeof reply.bytes !== 'string') {
                throw fail('Unexpected inbox snapshot');
            }
            const bytes = Buffer.from(reply.bytes, 'base64');
            if (!bytes.length || bytes.toString('base64') !== reply.bytes) throw fail('Invalid inbox payload');
            return { revision: reply.revision, bytes: Uint8Array.from(bytes).buffer };
        },
        async put({ revision, bytes }) {
            if (revision.vaultId !== vaultId) throw Error('Unexpected inbox vault');
            const reply = await request({ type: 'put', revision, bytes: Buffer.from(bytes).toString('base64') });
            if (reply.type !== 'stored') throw fail('Missing inbox confirmation');
        },
        close: () => closing ??= shutdown()
    };
}
