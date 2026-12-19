import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { openInbox } from '@keewebx/headless/inbox-client';
import { signRevision, type RevisionSnapshot } from '@keewebx/sync/revision';
import { storeReceipt, storeVaultHistory } from '../src';
import { invoke } from './cli-fixture';
import { kdbx } from './volume-kdbx.mjs';
import { paths } from './volume-trial';

const cli = join(import.meta.dir, '../src/cli.ts');

async function branches(vaultId: string) {
    const author = await identity(await generateIdentity());
    async function save(title: string, timestamp: number, parent?: RevisionSnapshot) {
        const bytes = await kdbx.save(title, parent?.bytes.slice(0));
        const parents = parent ? [parent.revision.revisionId] : [];
        const revision = await signRevision(author, { vaultId, timestamp, parents }, bytes);
        return { revision, bytes };
    }
    const base = await save('Original', 1);
    const left = await save('Left', 2, base);
    const right = await save('Right', 3, base);
    return { base, left, right };
}

test('an inbox restart and two CLI backups preserve the original KDBX tip and a later fork', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'inbox-kdbx-'));
    const { source, backups } = paths(root);
    const live = [source.state, '--data-dir', source.data];
    const vault = nonce();
    const select = ['--vault', vault];
    function run(...args: string[]) {
        expect(invoke(root, args)).toMatchObject({ status: 0, error: '' });
    }
    function restore(name: string) {
        const state = join(root, name + '-state'), data = join(root, name + '-data');
        run('rebuild', join(backups, name), state, '--output-data-dir', data);
        run('check', state, '--data-dir', data);
        return { state, data };
    }
    const original = () => [
        readFileSync(join(source.state, 'config.json')), readFileSync(join(source.data, 'revisions.sqlite'))
    ];
    try {
        mkdirSync(backups);
        run('init', ...live);
        const { base, left, right } = await branches(vault);
        const { id } = await kdbx.inspect(base.bytes.slice(0));
        const first = await openInbox(cli, source, vault);
        try {
            await first.put(base);
            await first.put(left);
        } finally { await first.close(); }
        const receipt = await storeReceipt(source, vault, left.revision.revisionId);
        run('backup', ...live, 'single', '--backup-dir', backups);

        // Simulate a sender replaying the last write after losing its confirmation.
        const second = await openInbox(cli, source, vault);
        try {
            expect(await second.read(left.revision.revisionId)).toEqual(left);
            await second.put(left);
            await second.put(right);
        } finally { await second.close(); }
        expect(await storeReceipt(source, vault, left.revision.revisionId)).toEqual(receipt);
        const before = original();
        run('backup', ...live, 'fork', '--backup-dir', backups);

        async function exported(file: string, snapshot: RevisionSnapshot, title: string) {
            const bytes = await Bun.file(file).arrayBuffer();
            expect(new Uint8Array(bytes)).toEqual(new Uint8Array(snapshot.bytes));
            expect(await kdbx.inspect(bytes)).toEqual({ id, title, history: ['Original'] });
        }
        const single = restore('single');
        const latest = join(root, 'latest.kdbx');
        run('export', single.state, latest, '--data-dir', single.data, ...select);
        await exported(latest, left, 'Left');
        expect(await storeReceipt(single, vault, left.revision.revisionId)).toEqual(receipt);

        const fork = restore('fork');
        expect(await storeVaultHistory(fork, vault)).toEqual({
            heads: [left.revision.revisionId, right.revision.revisionId].sort(), missing: [], pending: []
        });
        const options = ['--data-dir', fork.data, ...select];
        const ambiguous = join(root, 'ambiguous.kdbx');
        expect(invoke(root, ['export', fork.state, ambiguous, ...options])).toEqual({
            status: 1, out: '', error: 'Storage operation failed (ambiguous).\n'
        });
        expect(existsSync(ambiguous)).toBe(false);
        for (const [title, snapshot] of [['Left', left], ['Right', right]] as const) {
            const file = join(root, title + '.kdbx');
            const revision = snapshot.revision.revisionId;
            run('export', fork.state, file, ...options, '--revision', revision);
            await exported(file, snapshot, title);
            expect(await storeReceipt(fork, vault, revision)).toEqual(await storeReceipt(source, vault, revision));
        }
        expect(original()).toEqual(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
}, 20000);
