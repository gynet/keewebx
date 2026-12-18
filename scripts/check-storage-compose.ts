// Build each CLI bundle before running. Only this integration test loads the
// KDBX engine. The containers receive the same opaque files as a normal store.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDeployment } from '../companions/headless/tests/compose';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../core/db/lib';
import { argon2 } from '../core/db/test/test-support/argon2';
import { generateIdentity, identity, nonce } from '../shared/crypto/src';
import { signRevision } from '../shared/sync/src/revision';

const cli = process.env.KEEPASSXC_CLI || 'keepassxc-cli';
const password = 'disposable fixture';
const credentials = () => new Credentials(ProtectedValue.fromString(password));
const titles = ['Base', 'Left', 'Right'] as const;
CryptoEngine.setArgon2Impl(argon2);

async function fixtures() {
    const vaultId = nonce();
    const author = await identity(await generateIdentity());
    async function snapshot(db: Kdbx, timestamp: number, parents: string[]) {
        const bytes = await db.save();
        const revision = await signRevision(author, { vaultId, timestamp, parents }, bytes);
        return { bytes, revision };
    }

    const original = Kdbx.create(credentials(), 'Local deployment fixture');
    original.header.versionMinor = 1;
    const entry = original.createEntry(original.getDefaultGroup());
    entry.fields.set('Title', titles[0]);
    const base = await snapshot(original, 1, []);
    async function branch(index: 1 | 2) {
        const db = await Kdbx.load(base.bytes.slice(0), credentials());
        const edited = db.getDefaultGroup().entries[0];
        edited.pushHistory();
        edited.fields.set('Title', titles[index]);
        edited.times.update();
        return snapshot(db, index + 1, [base.revision.revisionId]);
    }
    return { base, left: await branch(1), right: await branch(2), entryId: entry.uuid.id };
}

console.log('KeePassXC', execFileSync(cli, ['--version'], { encoding: 'utf8', timeout: 15_000 }).trim());
const { base, left, right, entryId } = await fixtures();
const exportsByStage = await verifyDeployment(base, left, right);
const directory = mkdtempSync(join(tmpdir(), 'storage-readback-'));
async function verifyCopies(stage: keyof typeof exportsByStage) {
    const copies = exportsByStage[stage];
    assert.equal(copies.length, stage === 'rollback' ? 2 : titles.length);
    for (const [index, bytes] of copies.entries()) {
        const title = titles[index];
        const file = join(directory, stage + '-' + title + '.kdbx');
        writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
        const reopened = await Kdbx.load(await Bun.file(file).arrayBuffer(), credentials());
        assert.equal(reopened.header.versionMajor, 4);
        assert.equal(reopened.header.versionMinor, 1);
        const { entries } = reopened.getDefaultGroup();
        assert.equal(entries.length, 1);
        assert.equal(entries[0].uuid.id, entryId);
        assert.equal(entries[0].fields.get('Title'), title);
        assert.deepEqual(entries[0].history.map(item => item.fields.get('Title')), index ? [titles[0]] : []);

        const listing = execFileSync(cli, ['ls', '-q', file], {
            input: password + '\n', encoding: 'utf8', timeout: 30_000
        });
        assert.deepEqual(listing.trim().split(/\r?\n/).filter(line => !line.endsWith('/')), [title]);
        console.log(stage, 'verified KDBX 4.1 history and matching KeeWebX and KeePassXC title', title);
    }
}
try {
    await verifyCopies('upgraded');
    await verifyCopies('rollback');
    await verifyCopies('restored');
} finally {
    rmSync(directory, { recursive: true, force: true });
}
