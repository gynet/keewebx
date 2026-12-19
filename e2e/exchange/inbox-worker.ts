import { spawn } from 'node:child_process';
import type { Stored } from '../../extensions/keewebx-mesh/tests/revision-inbox-fixture';

type Reply = { type: 'ready' | 'missing' | 'stored' } |
    { type: 'snapshot'; revision: Stored['revision']; bytes: string };

// The receiver serializes store calls. A late reply must never be consumed
// by the next call, so a timeout ends the entire worker.
export async function openInbox(cli: string, directory: string, vaultId: string) {
    const child = spawn('bun', ['--no-install', cli, 'inbox', directory, '--vault', vaultId],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json' });
    let pending: { resolve(reply: Reply): void; reject(error: Error): void } | undefined;
    let failure: Error | undefined;
    let closing = false;
    function fail(message: string) {
        failure ??= Error(message);
        pending?.reject(failure);
        if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return failure;
    }

    child.on('error', () => fail('Inbox process error'));
    child.on('message', (reply: Reply) => {
        if (!pending || !reply?.type) return fail('Unexpected inbox message');
        pending.resolve(reply);
        pending = undefined;
    });
    child.once('disconnect', () => {
        if (!closing || pending) fail('Inbox disconnected unexpectedly');
    });
    // With no piped stdio, Node can omit "close" after an explicit IPC
    // disconnect. The process exit code is the shutdown acknowledgement.
    const exited = new Promise<void>(resolve => child.once('exit', code => {
        if (!closing || code !== 0) fail('Inbox exited unexpectedly');
        resolve();
    }));

    async function request(message?: object) {
        if (failure) throw failure;
        if (closing || pending) throw Error('Inbox is closed or busy');
        const timer = setTimeout(() => fail('Inbox response timeout'), 10000);
        try {
            return await new Promise<Reply>((resolve, reject) => {
                pending = { resolve, reject };
                if (message) child.send(message, error => { if (error) fail('Inbox send failed'); });
            });
        } finally {
            clearTimeout(timer);
            pending = undefined;
        }
    }

    if ((await request()).type !== 'ready') throw fail('Inbox did not start');
    return {
        async read(revisionId: string): Promise<Stored | null> {
            const reply = await request({ type: 'read', revisionId });
            if (reply.type === 'missing') return null;
            if (reply.type !== 'snapshot' || reply.revision?.vaultId !== vaultId ||
                reply.revision.revisionId !== revisionId || typeof reply.bytes !== 'string') {
                throw fail('Unexpected inbox snapshot');
            }
            const bytes = Buffer.from(reply.bytes, 'base64');
            if (!bytes.length || bytes.toString('base64') !== reply.bytes) throw fail('Invalid inbox payload');
            return { revision: reply.revision, bytes: [...bytes] };
        },
        async put({ revision, bytes }: Stored) {
            const reply = await request({ type: 'put', revision, bytes: Buffer.from(bytes).toString('base64') });
            if (reply.type !== 'stored') throw fail('Missing inbox confirmation');
        },
        async close() {
            closing = true;
            const timer = setTimeout(() => fail('Inbox shutdown timeout'), 10000);
            try {
                if (child.connected) child.disconnect();
                await exited;
                if (failure) throw failure;
            } finally { clearTimeout(timer); }
        }
    };
}
