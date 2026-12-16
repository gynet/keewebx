// Run after building modules/db. Exercise the bundled writer with an independent reader.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue, VarDictionary } from '../modules/db';
import { argon2 } from '../modules/db/test/test-support/argon2';
import { checkRejectedField, checkXml, prepareSchema } from './kdbx-schema';

const cli = process.env.KEEPASSXC_CLI || 'keepassxc-cli';
const fixtures = join(import.meta.dir, '../modules/db/resources');
const cases = [
    { name: 'external/keepassxc/Format400', password: 't' },
    { name: 'external/keepassxc/NewDatabaseBrowser', password: 'a' },
    { name: 'KDBX4.1', password: 'test' },
    { name: 'New vault', password: 'test', create: true },
    { name: 'Argon2', password: 'demo', key: 'demo.key' },
    { name: 'Argon2id', password: 'demo', key: 'demo.key' },
    { name: 'Argon2ChaCha', password: 'demo', key: 'demo.key' }
];

const dir = mkdtempSync(join(tmpdir(), 'keewebx-interop-'));
try {
    const schema = process.argv.includes('--schema') ? prepareSchema(dir) : undefined;
    CryptoEngine.setArgon2Impl(argon2);
    for (const { name, password, key, create } of cases) {
        const keyFile = key && join(fixtures, key);
        const credentials = async () => new Credentials(
            ProtectedValue.fromString(password),
            keyFile ? await Bun.file(keyFile).arrayBuffer() : undefined
        );
        const db = create
            ? Kdbx.create(await credentials(), name)
            : await Kdbx.load(await Bun.file(join(fixtures, name + '.kdbx')).arrayBuffer(), await credentials());
        const root = db.getDefaultGroup();
        const entry = root.allEntries().next().value ?? db.createEntry(root);
        entry.pushHistory();
        entry.fields.set('Title', 'Edited by KeeWebX');
        entry.times.update();

        // Older writers sometimes omitted these flags or left them empty.
        const group = db.createGroup(root, 'Inherited settings');
        group.enableSearching = undefined;
        group.enableAutoType = undefined;
        // A sparse database may lack numeric fields on the vault, group, entries and history.
        group.icon = undefined;
        group.times.usageCount = undefined;
        const nested = db.createEntry(group);
        nested.fields.set('Title', 'New nested entry');
        nested.times.usageCount = undefined;
        nested.pushHistory();
        nested.times.update();
        if (name === 'KDBX4.1') {
            group.tags = ['fixture'];
            group.previousParentGroup = root.uuid;
            const data = new Map([['test', { value: 'data', lastModified: new Date() }]]);
            group.customData = data;
            nested.customData = data;
            db.meta.customData.set('test', data.get('test')!);
            nested.qualityCheck = false;
            nested.fgColor = '#FFA000';
            db.meta.mntncHistoryDays = undefined;
            db.meta.keyChangeRec = undefined;
            db.meta.keyChangeForce = undefined;
            db.meta.historyMaxItems = undefined;
            db.meta.historyMaxSize = undefined;
        }

        const legacyArgon2 = name === 'Argon2' || name === 'Argon2id';
        if (legacyArgon2) {
            db.header.kdfParameters!.set('V', VarDictionary.ValueType.UInt32, 0x10);
        }
        const target = join(dir, 'edited.kdbx');
        await Bun.write(target, await db.save());
        if (legacyArgon2) assert.equal(db.header.kdfParameters!.get('V'), 0x13);
        const readListing = () => execFileSync(cli, [
            'ls', '-q', '-R', ...(keyFile ? ['-k', keyFile] : []), target
        ], { input: password + '\n', encoding: 'utf8', timeout: 30_000 });
        const first = readListing();
        assert(first.includes('Edited by KeeWebX'), name);
        assert(first.includes('New nested entry'), name);

        // Reopen from disk with fresh credentials and overwrite the same path.
        // A stale but otherwise valid file must not count as a successful write.
        const reopen = async (revision: number) => {
            const saved = await Kdbx.load(await Bun.file(target).arrayBuffer(), await credentials(), {
                preserveXml: !!schema
            });
            if (schema) {
                checkXml(schema, saved.xml!, name + ' revision ' + revision);
                saved.xml = undefined;
            }
            return saved;
        };
        const reopened = await reopen(1);
        const edited = reopened.getGroup(group.uuid)!.entries[0];
        if (name === 'KDBX4.1') {
            assert(reopened.meta.customData.get('test')?.lastModified instanceof Date);
            assert.deepEqual(edited.customData?.get('test'), { value: 'data' });
            assert.deepEqual(edited.parentGroup!.customData?.get('test'), { value: 'data' });
        }
        edited.pushHistory();
        edited.fields.set('Title', 'Second revision');
        edited.times.update();
        await Bun.write(target, await reopened.save());
        const second = readListing();
        assert(second.includes('Edited by KeeWebX'), name);
        assert(second.includes('Second revision'), name);
        assert(!second.includes('New nested entry'), name);
        if (schema) await reopen(2);
        console.log('KeePassXC verified', name);

        if (schema && create) {
            // Start each case with the same known-good file. Reencrypt after
            // injecting the old bug so the KDBX authentication checks still pass.
            const control = await Bun.file(target).arrayBuffer();
            for (const [tag, expected] of [['EnableSearching', 'null'], ['UsageCount', '0']]) {
                const legacy = await Kdbx.load(control.slice(0), await credentials());
                const build = legacy.buildXml.bind(legacy);
                legacy.buildXml = ctx => {
                    build(ctx);
                    const fields = legacy.xml!.getElementsByTagName(tag);
                    const field = fields[fields.length - 1];
                    assert.equal(field.textContent, expected, tag);
                    field.textContent = '';
                };
                const broken = await Kdbx.load(await legacy.save(), await credentials(), { preserveXml: true });
                checkRejectedField(schema, broken.xml!, tag);
                broken.xml = undefined;
                await Bun.write(target, await broken.save());
                const repaired = await reopen(3);
                const child = repaired.getGroup(group.uuid)!;
                assert.equal(child.enableSearching, null);
                assert.equal(child.entries[0].history[0].times.usageCount, 0);
                assert(readListing().includes('Second revision'), tag);
                console.log('KeePassXC verified repaired', tag);
            }
        }
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}
