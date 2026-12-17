import { Kdbx, XmlNames, XmlUtils, type Credentials } from 'kdbxweb';

const { Elem } = XmlNames;
const integerFields = new Set<string>([
    Elem.DbMntncHistoryDays, Elem.DbKeyChangeRec, Elem.DbKeyChangeForce,
    Elem.HistoryMaxItems, Elem.HistoryMaxSize, Elem.Icon, Elem.UsageCount, Elem.AutoTypeObfuscation
]);
const booleanFields = new Set<string>([
    Elem.Expires, Elem.IsExpanded, Elem.AutoTypeEnabled, Elem.QualityCheck, Elem.RecycleBinEnabled,
    Elem.ProtTitle, Elem.ProtPassword, Elem.ProtNotes, Elem.ProtUrl, Elem.ProtUserName, Elem.DbKeyChangeForceOnce
]);
const optionalFields = new Set<string>([
    Elem.CreationTime, Elem.LastModTime, Elem.LastAccessTime, Elem.ExpiryTime, Elem.LocationChanged,
    Elem.DbKeyChanged, Elem.DbNameChanged, Elem.DbDescChanged, Elem.DbDefaultUserChanged, Elem.SettingsChanged,
    Elem.RecycleBinChanged, Elem.RecycleBinUuid, Elem.EntryTemplatesGroup, Elem.EntryTemplatesGroupChanged,
    Elem.LastSelectedGroup, Elem.LastTopVisibleGroup, Elem.LastTopVisibleEntry, Elem.PreviousParentGroup
]);
const groupOrder = new Map<string, number>([
    Elem.Uuid, Elem.Name, Elem.Notes, Elem.Icon, Elem.CustomIconID, Elem.Times,
    Elem.IsExpanded, Elem.GroupDefaultAutoTypeSeq, Elem.EnableAutoType, Elem.EnableSearching,
    Elem.LastTopVisibleEntry, Elem.PreviousParentGroup, Elem.Tags, Elem.CustomData, Elem.Entry, Elem.Group
].map((field, index) => [field, index]));

function outOfOrder(group: Element): boolean {
    let position = -1;
    for (let child = group.firstChild; child; child = child.nextSibling) {
        const next = groupOrder.get(child.nodeName);
        if (next === undefined) continue;
        if (next < position) return true;
        position = next;
    }
    return false;
}

// The full KeePass XSD runs in CI. Use the existing authenticated DOM here, and
// never retain nodes, field values or client-provided labels after inspection.
export function compatibilityIssues(xml: Document, mode: 'open' | 'save' = 'open'): string[] {
    const issues = new Set<string>();
    function inspect(node: Element) {
        const tag = node.tagName;
        if (integerFields.has(tag)) {
            const text = node.textContent?.trim() ?? '';
            const value = Number(text);
            // KeePassXC reads these as signed 32-bit values. Never truncate a
            // schema-valid larger value or promise to fix it on the next save.
            if (!/^[+-]?\d+$/.test(text) || !XmlUtils.validInteger(tag, value) ||
                (mode === 'save' && value > 2147483647)) issues.add(tag);
        } else if (tag === Elem.EnableSearching || tag === Elem.EnableAutoType) {
            if (!/^(True|true|False|false|Null|null)$/.test(node.textContent ?? '')) issues.add(tag);
        } else if (optionalFields.has(tag)) {
            if (!node.firstChild) issues.add(tag);
        } else if (booleanFields.has(tag)) {
            if (node.textContent !== 'True' && node.textContent !== 'False') issues.add(tag);
        } else if (tag === Elem.CustomIconID) {
            if (!node.firstChild || node.textContent === 'AAAAAAAAAAAAAAAAAAAAAA==') issues.add(tag);
        } else if (tag === Elem.DbColor || tag === Elem.FgColor || tag === Elem.BgColor) {
            const color = node.textContent;
            if (color && /^#[0-9a-f]{6}$/i.test(color) && color !== color.toUpperCase()) issues.add(tag);
        }
        if (tag === Elem.QualityCheck) {
            for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
                if (prev.nodeName === Elem.Tags) { issues.add(tag); break; }
            }
        }
    }
    // Skip leaf payloads (especially strings and attachments). Each subtree
    // visited here contains only structural fields, never entry values.
    function scan(parent: Node) {
        for (let child = parent.firstChild; child; child = child.nextSibling) {
            if (child.nodeType !== 1) continue;
            switch (child.nodeName) {
                case Elem.Entry:
                case Elem.History:
                case Elem.Times:
                case Elem.Root:
                case Elem.Meta:
                case Elem.AutoType:
                case Elem.MemoryProt:
                    scan(child);
                    break;
                case Elem.Group:
                    if (outOfOrder(child as Element)) issues.add(Elem.Group);
                    scan(child);
                    break;
                case Elem.CustomData:
                    if (parent.nodeName !== Elem.Meta && (child as Element).getElementsByTagName(Elem.LastModTime).length) {
                        issues.add(Elem.CustomData);
                    }
                    break;
                case Elem.String:
                case Elem.Binary:
                    break;
                default:
                    inspect(child as Element);
            }
        }
    }
    scan(xml.documentElement);
    return [...issues];
}

const pending = new WeakMap<Kdbx, readonly string[]>();

export async function loadVaultData(data: ArrayBuffer | string, credentials: Credentials): Promise<Kdbx> {
    const db = typeof data === 'string'
        ? await Kdbx.loadXml(data, credentials, { preserveXml: true })
        : await Kdbx.load(data, credentials, { preserveXml: true });
    const xml = db.xml;
    db.xml = undefined;
    if (xml) {
        const issues = compatibilityIssues(xml);
        if (issues.length) pending.set(db, issues);
    }
    return db;
}

export const pendingFormatFixes = (db: Kdbx) => pending.get(db);
export const clearFormatFixes = (db: Kdbx) => pending.delete(db);
