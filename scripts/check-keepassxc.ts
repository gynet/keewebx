// Run after building modules/db. Exercise the bundled writer with an independent reader.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../modules/db';
import { argon2 } from '../modules/db/test/test-support/argon2';

const cli = process.env.KEEPASSXC_CLI || 'keepassxc-cli';
const fixtures = join(import.meta.dir, '../modules/db/resources');
const cases = [
    { name: 'external/keepassxc/Format400', password: 't' },
    { name: 'external/keepassxc/NewDatabaseBrowser', password: 'a' },
    { name: 'KDBX4.1', password: 'test' },
    { name: 'Argon2', password: 'demo', key: 'demo.key' },
    { name: 'Argon2id', password: 'demo', key: 'demo.key' },
    { name: 'Argon2ChaCha', password: 'demo', key: 'demo.key' }
];

const dir = mkdtempSync(join(tmpdir(), 'keewebx-interop-'));
try {
    CryptoEngine.setArgon2Impl(argon2);
    for (const { name, password, key } of cases) {
        const keyFile = key && join(fixtures, key);
        const credentials = new Credentials(ProtectedValue.fromString(password),
            keyFile ? await Bun.file(keyFile).arrayBuffer() : undefined);
        const bytes = await Bun.file(join(fixtures, name + '.kdbx')).arrayBuffer();
        const db = await Kdbx.load(bytes, credentials);
        const root = db.getDefaultGroup();
        const entry = root.allEntries().next().value ?? db.createEntry(root);
        entry.pushHistory();
        entry.fields.set('Title', 'Edited by KeeWebX');
        entry.times.update();

        // Older writers sometimes omitted these flags or left them empty.
        const group = db.createGroup(root, 'Inherited settings');
        group.enableSearching = undefined;
        group.enableAutoType = undefined;
        db.createEntry(group).fields.set('Title', 'New nested entry');

        const target = join(dir, 'edited.kdbx');
        await Bun.write(target, await db.save());
        const listing = execFileSync(cli, ['ls', '-q', '-R', ...(keyFile ? ['-k', keyFile] : []), target], {
            input: password + '\n', encoding: 'utf8', timeout: 30_000
        });
        assert(listing.includes('Edited by KeeWebX'), name);
        assert(listing.includes('New nested entry'), name);
        console.log('KeePassXC verified', name);
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}
