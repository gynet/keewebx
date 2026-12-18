import { expect } from 'bun:test';
import { join } from 'node:path';
import { generateIdentity, identity } from '@keewebx/crypto';
import { signRevision, type RevisionSnapshot } from '@keewebx/sync/revision';
import { initStore, openStore, type StoreLocation } from '../src';

export function invoke(root: string, args: string[], preload?: string) {
    const cli = join(import.meta.dir, '../src/cli.ts');
    const options = preload ? ['--preload', join(import.meta.dir, preload)] : [];
    const child = Bun.spawnSync([process.execPath, '--no-install', ...options, cli, ...args], { cwd: root, timeout: 5000 });
    return { status: child.exitCode, out: child.stdout.toString(), error: child.stderr.toString() };
}

export async function snapshots() {
    const author = await identity(await generateIdentity());
    return async (vaultId: string, value: number, parents: string[] = [], size = 3) => {
        const payload = new Uint8Array(size);
        payload.set([7, 0, value]);
        const bytes = payload.buffer;
        const revision = await signRevision(author, { vaultId, timestamp: value, parents }, bytes);
        return { revision, bytes };
    };
}

export async function seed(location: StoreLocation, ...records: RevisionSnapshot[]) {
    initStore(location);
    const store = openStore(location);
    try {
        for (const record of records) await store.putIfAbsent(record, () => {});
    } finally { store.close(); }
}

export async function expectStored(location: StoreLocation, ...records: RevisionSnapshot[]) {
    const reopened = openStore(location);
    try {
        for (const record of records) {
            const { vaultId, revisionId } = record.revision;
            expect(await reopened.read(vaultId, revisionId)).toEqual(record);
        }
    } finally { reopened.close(); }
}
