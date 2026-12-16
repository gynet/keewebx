import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Credentials, CryptoEngine, Kdbx, KdbxUuid, ProtectedValue, XmlUtils } from '../../lib';
import { argon2 } from '../test-support/argon2';

const credentials = () => new Credentials(ProtectedValue.fromString('test'));
const zero = new KdbxUuid().id;
const stamp = '2024-02-03T04:05:06Z';

function values(xml: Document, tag: string) {
    return Array.from(xml.getElementsByTagName(tag), (element) => element.textContent);
}

describe('KDBX 4 sparse writer', () => {
    beforeAll(() => CryptoEngine.setArgon2Impl(argon2));
    afterAll(() => CryptoEngine.setArgon2Impl(undefined as any));

    for (const minor of [0, 1]) {
        test(
            '4.' + minor + ' omits missing dates, UUIDs and booleans without losing settings',
            async () => {
                const entryId = KdbxUuid.random().id;
                const source = `<KeePassFile><Meta>
                <DefaultUserNameChanged>${stamp}</DefaultUserNameChanged>
                <MasterKeyChangeForceOnce>True</MasterKeyChangeForceOnce>
                <RecycleBinEnabled>False</RecycleBinEnabled>
                <RecycleBinUUID>${zero}</RecycleBinUUID>
                <MemoryProtection><ProtectPassword>False</ProtectPassword><ProtectNotes>True</ProtectNotes></MemoryProtection>
            </Meta><Root><Group>
                <UUID>${KdbxUuid.random().id}</UUID><Times><Expires>null</Expires></Times>
                <Entry><UUID>${entryId}</UUID>
                    <Times><LastModificationTime>${stamp}</LastModificationTime><Expires>False</Expires></Times>
                    <AutoType><Enabled>False</Enabled><Association>
                        <Window>Example*</Window><KeystrokeSequence/>
                    </Association></AutoType>
                    <History><Entry><UUID>${entryId}</UUID><Times/></Entry></History>
                </Entry>
                <Group><UUID>${KdbxUuid.random().id}</UUID><IsExpanded>False</IsExpanded>
                    <LastTopVisibleEntry>${zero}</LastTopVisibleEntry>
                </Group>
            </Group></Root></KeePassFile>`;
                const db = await Kdbx.loadXml(source, credentials());
                db.header.versionMinor = minor;
                const saved = await Kdbx.load(await db.save(), credentials(), {
                    preserveXml: true
                });
                const exported = XmlUtils.parse(await db.saveXml());
                for (const xml of [saved.xml!, exported]) {
                    for (const tag of [
                        'DatabaseNameChanged',
                        'DatabaseDescriptionChanged',
                        'SettingsChanged',
                        'MasterKeyChanged',
                        'RecycleBinChanged',
                        'EntryTemplatesGroup',
                        'EntryTemplatesGroupChanged',
                        'LastSelectedGroup',
                        'LastTopVisibleGroup',
                        'ProtectTitle',
                        'ProtectUserName',
                        'ProtectURL',
                        'CreationTime',
                        'LastAccessTime',
                        'ExpiryTime',
                        'LocationChanged'
                    ]) {
                        expect(values(xml, tag)).toEqual([]);
                    }
                    for (const tag of [
                        'RecycleBinEnabled',
                        'IsExpanded',
                        'Expires',
                        'ProtectPassword'
                    ]) {
                        expect(values(xml, tag)).toEqual(['False']);
                    }
                    expect(values(xml, 'Enabled')).toEqual(['False', 'True']);
                    expect(values(xml, 'ProtectNotes')).toEqual(['True']);
                    expect(values(xml, 'MasterKeyChangeForceOnce')).toEqual(['True']);
                    expect(values(xml, 'RecycleBinUUID')).toEqual([zero]);
                    expect(values(xml, 'LastTopVisibleEntry')).toEqual([zero]);
                    expect(values(xml, 'DefaultUserNameChanged')).toHaveLength(1);
                    expect(values(xml, 'LastModificationTime')).toHaveLength(1);
                    expect(values(xml, 'Entry')).toHaveLength(2);
                }
                expect(values(exported, 'DefaultUserNameChanged')).toEqual([stamp]);
                expect(values(exported, 'LastModificationTime')).toEqual([stamp]);
                expect(saved.getDefaultGroup().entries[0].autoType.items).toEqual([
                    { window: 'Example*', keystrokeSequence: '' }
                ]);
            }
        );
    }

    test('writes canonical RGB colors and omits only the zero custom icon reference', async () => {
        const db = Kdbx.create(credentials(), 'Root');
        const root = db.getDefaultGroup();
        const entry = db.createEntry(root);
        root.customIcon = new KdbxUuid();
        entry.customIcon = new KdbxUuid();
        db.meta.color = '#00ffaA';
        entry.fgColor = '#a0B0c0';
        entry.bgColor = '#fedcba';
        entry.pushHistory();
        const icon = KdbxUuid.random();
        db.meta.customIcons.set(icon.id, { data: Uint8Array.of(1).buffer });
        entry.customIcon = icon;
        const saved = await Kdbx.load(await db.save(), credentials(), { preserveXml: true });
        expect(values(saved.xml!, 'Color')).toEqual(['#00FFAA']);
        expect(values(saved.xml!, 'ForegroundColor')).toEqual(['#A0B0C0', '#A0B0C0']);
        expect(values(saved.xml!, 'BackgroundColor')).toEqual(['#FEDCBA', '#FEDCBA']);
        expect(values(saved.xml!, 'CustomIconUUID')).toEqual([icon.id]);
        expect(db.meta.color).toBe('#00ffaA');
    });

    test('plain XML preserves arbitrary protected attachment bytes and empty attachments', async () => {
        const db = Kdbx.create(credentials(), 'Root');
        const entry = db.createEntry(db.getDefaultGroup());
        const bytes = Uint8Array.of(0, 255, 128, 13, 10);
        const data = ProtectedValue.fromBinary(bytes.slice().buffer);
        entry.binaries.set('data', await db.createBinary(data));
        entry.binaries.set('empty', await db.createBinary(ProtectedValue.fromString('')));
        entry.binaries.set('inline', data.clone());
        entry.binaries.set('inline-empty', ProtectedValue.fromString(''));
        const xml = await db.saveXml();
        const binaries = XmlUtils.parse(xml).getElementsByTagName('Binaries')[0];
        const defs = Array.from(binaries.getElementsByTagName('Binary'));
        expect(defs.map((node) => node.textContent)).toEqual(['AP+ADQo=', '']);
        expect(defs.every((node) => !node.hasAttribute('ProtectInMemory'))).toBe(true);
        const copy = await Kdbx.loadXml(xml, credentials());
        const attachments = copy.getDefaultGroup().entries[0].binaries;
        expect(attachments.get('data')).toMatchObject({ value: bytes.buffer });
        expect(attachments.get('empty')).toMatchObject({ value: new ArrayBuffer(0) });
        expect(attachments.get('inline')).toEqual(bytes.buffer);
        expect(attachments.get('inline-empty')).toEqual(new ArrayBuffer(0));
        expect(data.getBinary()).toEqual(bytes);
    });
});
