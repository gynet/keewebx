import { ByteUtils, Credentials, Kdbx, ProtectedValue, XmlNames } from 'kdbxweb';

export class SaveVerificationError extends Error {
    readonly code = 'SaveVerificationFailed';
    constructor() { super('Save verification failed. Keep this vault open and retry saving.'); }
}

/** Called after credential changes settle, before serialization starts. No rehashing. */
export function captureSaveCredentials(credentials: Credentials): Credentials {
    const allowed = new Set(['ready', 'passwordHash', 'keyFileHash', '_challengeResponse']);
    if (Object.getPrototypeOf(credentials) !== Credentials.prototype ||
        Reflect.ownKeys(credentials).some((key) => typeof key !== 'string' || !allowed.has(key) ||
            !('value' in Object.getOwnPropertyDescriptor(credentials, key)!))) throw new SaveVerificationError();
    const copy = Object.create(Credentials.prototype) as Credentials;
    const hash = (value?: ProtectedValue) => {
        if (!value) return undefined;
        if (Object.getPrototypeOf(value) !== ProtectedValue.prototype) throw new SaveVerificationError();
        return new ProtectedValue(ByteUtils.arrayToBuffer(value.value.slice()), ByteUtils.arrayToBuffer(value.salt.slice()));
    };
    try {
        copy.passwordHash = hash(credentials.passwordHash);
        copy.keyFileHash = hash(credentials.keyFileHash);
    } catch (error) {
        releaseSaveCredentials(copy);
        throw error;
    }
    // Preserve Classic's callback without retaining its mutable credential object.
    Object.defineProperty(copy, '_challengeResponse', {
        value: Object.getOwnPropertyDescriptor(credentials, '_challengeResponse')?.value, writable: true
    });
    Object.defineProperty(copy, 'ready', { value: Promise.resolve(copy) });
    return copy;
}

export function releaseSaveCredentials(credentials: Credentials): void {
    for (const value of [credentials.passwordHash, credentials.keyFileHash]) {
        if (value) { ByteUtils.zeroBuffer(value.value); ByteUtils.zeroBuffer(value.salt); }
    }
}

const { Elem } = XmlNames;
const integerFields = new Set<string>([
    Elem.DbMntncHistoryDays, Elem.DbKeyChangeRec, Elem.DbKeyChangeForce,
    Elem.HistoryMaxItems, Elem.HistoryMaxSize, Elem.Icon, Elem.UsageCount, Elem.AutoTypeObfuscation
]);

// Inspect the serialized fields before relying on the model's permissive defaults.
// KeePassXC reads these elements as signed 32-bit decimal integers, including in history.
function verifyIntegers(xml: Document): void {
    const elements = xml.getElementsByTagName('*');
    for (let i = 0; i < elements.length; i++) {
        const node = elements[i];
        if (!integerFields.has(node.tagName)) continue;
        const text = node.textContent ?? '';
        if (!/^-?\d+$/.test(text) || Number(text) < -2147483648 || Number(text) > 2147483647) {
            throw new SaveVerificationError();
        }
    }
}

/** Reopen the exact serialized bytes with their detached factors before any durable write. */
export async function verifySavedData(data: ArrayBuffer, credentials: Credentials): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        const reopened = await Promise.race([
            Kdbx.load(data, credentials, { preserveXml: true }),
            new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => reject(new SaveVerificationError()), 30_000);
            })
        ]);
        const xml = reopened.xml;
        reopened.xml = undefined;
        if (!xml) throw new SaveVerificationError();
        verifyIntegers(xml);
        // Loading is permissive so older files can be repaired. Our own output
        // must have explicit true, false or null flags on every group.
        for (const root of reopened.groups) {
            for (const group of root.allGroups()) {
                if (group.enableSearching === undefined || group.enableAutoType === undefined) {
                    throw new SaveVerificationError();
                }
            }
        }
    }
    catch { throw new SaveVerificationError(); }
    finally { clearTimeout(timeout); }
}
