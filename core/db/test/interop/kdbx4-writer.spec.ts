import { createHash, createHmac } from 'node:crypto';
import { argon2d, argon2id } from '@noble/hashes/argon2.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
    BinaryStream,
    Consts,
    Credentials,
    CryptoEngine,
    Kdbx,
    KdbxContext,
    KdbxHeader,
    ProtectedValue,
    XmlUtils
} from '../../lib';
import { argon2 } from '../test-support/argon2';

const password = 'Test-中文-🔒';
const credentials = () => new Credentials(ProtectedValue.fromString(password));
const sha256 = (input: string | Uint8Array) => createHash('sha256').update(input).digest();

// Use the serialized parameters and a second Argon2 implementation to check
// the password-only construction in https://keepass.info/help/kb/kdbx_4.html.
function checkHeader(bytes: ArrayBuffer, variant: 'Argon2d' | 'Argon2id'): void {
    const stream = new BinaryStream(bytes);
    const header = KdbxHeader.read(stream, new KdbxContext({ kdbx: new Kdbx() }));
    const raw = new Uint8Array(bytes, 0, stream.pos);
    expect(Buffer.from(stream.readBytes(32))).toEqual(sha256(raw));

    const params = header.kdfParameters!;
    expect(Buffer.from(params.get('$UUID') as ArrayBuffer).toString('base64')).toBe(
        Consts.KdfId[variant]
    );
    expect(params.get('V')).toBe(0x13);
    const derive = variant === 'Argon2d' ? argon2d : argon2id;
    const transformed = derive(
        sha256(sha256(password)),
        new Uint8Array(params.get('S') as ArrayBuffer),
        {
            m: Number(params.get('M')) / 1024,
            t: Number(params.get('I')),
            p: Number(params.get('P')),
            dkLen: 32,
            version: 0x13
        }
    );
    const baseKey = createHash('sha512')
        .update(new Uint8Array(header.masterSeed!))
        .update(transformed)
        .update(Uint8Array.of(1))
        .digest();
    // The header uses the reserved block index 2^64 - 1.
    const key = createHash('sha512').update(Buffer.alloc(8, 0xff)).update(baseKey).digest();
    const mac = createHmac('sha256', key).update(raw).digest();
    expect(Buffer.from(stream.readBytes(32))).toEqual(mac);
}

// Inspect the decrypted XML itself. A tolerant reader can silently supply
// defaults for empty elements which a strict reader cannot parse.
function checkXml(xml: Document): void {
    const values = (tag: string) =>
        Array.from(xml.getElementsByTagName(tag), (node) => node.textContent);
    expect(values('MasterKeyChanged')).toHaveLength(0);
    expect(values('MaintenanceHistoryDays')).toEqual(['365']);
    expect(values('MasterKeyChangeRec')).toEqual(['-1']);
    expect(values('MasterKeyChangeForce')).toEqual(['-1']);
    expect(values('HistoryMaxItems')).toEqual(['0']);
    expect(values('HistoryMaxSize')).toEqual(['-1']);

    const groups = Array.from(xml.getElementsByTagName('Group'));
    const flags = groups.map((group) => {
        const value = (tag: string) => group.getElementsByTagName(tag)[0].textContent;
        return [value('Name'), value('EnableSearching'), value('EnableAutoType')];
    });
    expect(flags).toContainEqual(['Root', 'True', 'False']);
    expect(flags).toContainEqual(['Inherited', 'null', 'null']);
    expect(flags).toContainEqual(['Explicit', 'False', 'True']);
    expect(values('EnableSearching')).toHaveLength(groups.length);
    expect(values('EnableAutoType')).toHaveLength(groups.length);
    const entries = values('Entry').length;
    expect(entries).toBe(2); // Current entry and its history.
    expect(values('IconID')).toHaveLength(groups.length + entries);
    expect(values('UsageCount')).toHaveLength(groups.length + entries);
    expect(values('DataTransferObfuscation')).toEqual(['0', '0']);
    for (const tag of ['IconID', 'UsageCount']) {
        for (const value of values(tag)) {
            expect(value).toMatch(/^\d+$/);
        }
    }
    const history = xml.getElementsByTagName('History')[0];
    expect(history.getElementsByTagName('UsageCount')[0].textContent).toBe('0');
}

describe('KDBX 4 encrypted writer', () => {
    beforeAll(() => CryptoEngine.setArgon2Impl(argon2));
    afterAll(() => CryptoEngine.setArgon2Impl(undefined as any));

    test('4.1 writes entries before child groups without mixing protected values', async () => {
        const db = Kdbx.create(credentials(), 'Root');
        db.header.versionMinor = 1;
        db.meta.keyChanged = new Date('2024-01-02T03:04:05Z');
        const root = db.getDefaultGroup();
        const parent = db.createGroup(root, 'Mixed');
        parent.previousParentGroup = root.uuid;
        parent.tags = ['test'];
        parent.customData = new Map([['test', { value: 'sample' }]]);
        const child = db.createGroup(parent, 'Nested');
        for (const group of [parent, child]) {
            const entry = db.createEntry(group);
            entry.qualityCheck = false;
            entry.fields.set('Password', ProtectedValue.fromString('secret-' + group.name));
        }

        const saved = await Kdbx.load(await db.save(), credentials(), { preserveXml: true });
        expect(saved.meta.keyChanged).toEqual(db.meta.keyChanged);
        const entry = saved.xml!.getElementsByTagName('Entry')[0];
        const group = entry.parentNode!;
        expect(XmlUtils.getChildNode(group, 'Name')!.textContent).toBe('Mixed');
        const orderedFields = (node: Node, names: string[]) =>
            Array.from(node.childNodes, (n) => n.nodeName).filter((name) => names.includes(name));
        const groupFields = [
            'Times',
            'PreviousParentGroup',
            'Tags',
            'CustomData',
            'Entry',
            'Group'
        ];
        expect(orderedFields(group, groupFields)).toEqual(groupFields);
        const entryFields = ['QualityCheck', 'Tags', 'Times'];
        expect(orderedFields(entry, entryFields)).toEqual(entryFields);
        for (const original of [parent, child]) {
            const field = saved.getGroup(original.uuid)!.entries[0].fields.get('Password');
            expect((field as ProtectedValue).getText()).toBe('secret-' + original.name);
        }
    });

    for (const [minor, variant] of [
        [0, 'Argon2d'],
        [1, 'Argon2id']
    ] as const) {
        test(
            '4.' + minor + ' ' + variant + ' survives repeated edits and fresh opens',
            async () => {
                let db = Kdbx.create(credentials(), 'Root');
                db.header.versionMinor = minor;
                db.setKdf(Consts.KdfId[variant]);
                db.meta.mntncHistoryDays = undefined;
                db.meta.keyChangeRec = undefined;
                db.meta.keyChangeForce = undefined;
                db.meta.historyMaxItems = 0;
                db.meta.historyMaxSize = -1;

                const root = db.getDefaultGroup();
                root.enableSearching = true;
                root.enableAutoType = false;
                const child = db.createGroup(root, 'Inherited');
                child.enableSearching = undefined;
                child.enableAutoType = undefined;
                child.icon = undefined;
                child.times.usageCount = undefined;
                const nested = db.createGroup(child, 'Explicit');
                nested.enableSearching = false;
                nested.enableAutoType = true;

                const entry = db.createEntry(nested);
                entry.fields.set('Title', 'First');
                entry.fields.set('Password', ProtectedValue.fromString('synthetic'));
                entry.times.usageCount = undefined;
                entry.pushHistory();
                entry.times.usageCount = 7;

                for (let i = 1; i <= 3; i++) {
                    const title = 'Revision ' + i;
                    db.getGroup(nested.uuid)!.entries[0].fields.set('Title', title);
                    const bytes = await db.save();
                    checkHeader(bytes, variant);
                    db = await Kdbx.load(bytes, credentials(), { preserveXml: true });
                    expect(db.header.versionMinor).toBe(minor);
                    checkXml(db.xml!);
                    const saved = db.getGroup(nested.uuid)!.entries[0];
                    expect(saved.fields.get('Title')).toBe(title);
                    expect(saved.times.usageCount).toBe(7);
                    expect(saved.history[0].fields.get('Title')).toBe('First');
                    expect((saved.fields.get('Password') as ProtectedValue).getText()).toBe(
                        'synthetic'
                    );
                }
            }
        );
    }
});
