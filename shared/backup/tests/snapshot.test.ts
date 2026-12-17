import { expect, test } from 'bun:test';
import {
    backupByteLimit, backupHistoryLimit, canAppendBackup, createBackupSnapshot,
    newestBackupsFirst, verifyBackupSnapshot, type BackupVersion
} from '../src';

// A fixed persisted record and a SHA-256 vector independent of the writer.
const payload = () => Uint8Array.of(0, 15, 128, 255).buffer;
const stored: BackupVersion = {
    id: 'e5d8b18d-0253-4f57-a10a-44d82f98f334',
    vaultId: 'personal',
    savedAt: 1700000000000,
    byteLength: 4,
    digest: '5da1ae74eb2400b270d8bab969d55331dd661fcdee7275f201ec351113ed7bc7'
};

test('each capture records only the existing metadata fields and pins the bytes before hashing', async () => {
    const source = payload();
    const start = Date.now();
    const writing = createBackupSnapshot(stored.vaultId, source);
    new Uint8Array(source).fill(0);
    const first = await writing;
    const second = await createBackupSnapshot(stored.vaultId, payload());
    if (!first || !second) throw new Error('Small snapshots should fit');
    expect(first.version).toStrictEqual({ ...stored, id: first.version.id, savedAt: first.version.savedAt });
    expect(first.version.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.version.savedAt).toBeGreaterThanOrEqual(start);
    expect(first.version.savedAt).toBeLessThanOrEqual(Date.now());
    expect(first.bytes).toEqual(payload());
    expect(second.version.id).not.toBe(first.version.id);
    expect(second.version.digest).toBe(first.version.digest);
});

test('a previously saved record verifies without exposing a later mutation of the supplied buffer', async () => {
    const source = payload();
    const reading = verifyBackupSnapshot(stored, source);
    new Uint8Array(source)[1] ^= 1;
    expect(await reading).toEqual(payload());
    expect(await verifyBackupSnapshot(stored, source)).toBeUndefined();
});

test('missing, mistyped, truncated and mismatched payloads never pass verification', async () => {
    for (const invalid of [undefined, null, new Uint8Array(payload()), payload().slice(1), new ArrayBuffer(5)]) {
        expect(await verifyBackupSnapshot(stored, invalid)).toBeUndefined();
    }
    for (const digest of ['0'.repeat(64), stored.digest.toUpperCase(), stored.digest.slice(1)]) {
        expect(await verifyBackupSnapshot({ ...stored, digest }, payload())).toBeUndefined();
    }
});

test('the twentieth version fits and a twenty-first cannot displace an existing vault', () => {
    expect(backupHistoryLimit).toBe(20);
    const versions = Array.from({ length: 20 }, (_, i) => ({ ...stored, id: String(i), vaultId: String(i % 2) }));
    expect(canAppendBackup(versions.slice(0, 19), 1)).toBe(true);
    expect(canAppendBackup(versions, 1)).toBe(false);
    expect(versions).toHaveLength(20);
});

test('the inclusive 64 MiB budget covers the whole history and rejects oversized snapshots', async () => {
    const limit = 64 * 1024 * 1024;
    expect(backupByteLimit).toBe(limit);
    const existing = [stored, { ...stored, id: 'other', vaultId: 'work', byteLength: limit - 5 }];
    expect(canAppendBackup([], limit)).toBe(true);
    expect(canAppendBackup(existing, 1)).toBe(true);
    expect(canAppendBackup(existing, 2)).toBe(false);
    const oversized = new ArrayBuffer(limit + 1);
    expect(await createBackupSnapshot(stored.vaultId, oversized)).toBeUndefined();
    // The digest matches 64 MiB + 1 zero bytes, so only the read size limit can reject this.
    const digest = '91990977345985aaf03af1358f4f989d7eaf985b58529efb72f613c588f6599a';
    expect(await verifyBackupSnapshot({ ...stored, byteLength: oversized.byteLength, digest }, oversized)).toBeUndefined();
});

test('invalid sizes cannot lower or bypass the quota', () => {
    for (const size of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
        expect(canAppendBackup([], size)).toBe(false);
        expect(canAppendBackup([{ ...stored, byteLength: size }], 1)).toBe(false);
    }
});

test('history is newest first, preserving input order for ties and leaving the source untouched', () => {
    const newer = { ...stored, id: 'second', savedAt: stored.savedAt + 1 };
    const tied = { ...newer, id: 'third' };
    const input = Object.freeze([stored, newer, tied]);
    expect(newestBackupsFirst(input)).toEqual([newer, tied, stored]);
});
