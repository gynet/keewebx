import type { Database } from 'bun:sqlite';
import { StorageError } from './errors';
import { maxCiphertextBytes } from './sqlite';

export interface StorageReceipt {
    readonly vaultId: string;
    readonly revisionId: string;
    readonly bytes: number;
    /** Local wall clock in milliseconds. Format 1 did not record arrival times. */
    readonly recordedAt: number | null;
}

const createReceipts = `CREATE TABLE receipts (
    vaultId TEXT, revisionId TEXT, bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND ${maxCiphertextBytes}),
    recordedAt INTEGER CHECK(recordedAt BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY(vaultId, revisionId)
) STRICT, WITHOUT ROWID`;

// Read the schema and version in one snapshot. Validate the writable columns
// and key, independent of whitespace and quoting in the original DDL.
export function storageFormat(db: Database): 1 | 2 {
    const format = db.query<{ version: number; valid: number | null }, []>(`
        SELECT user_version AS version, (
            SELECT type='table' AND wr=1 AND strict=1 AND ncol=4 AND (
                SELECT count(*) FROM pragma_table_xinfo('receipts') WHERE hidden=0 AND
                    (name, type, pk, [notnull]) IN (
                        ('vaultId', 'TEXT', 1, 1), ('revisionId', 'TEXT', 2, 1),
                        ('bytes', 'INTEGER', 0, 1), ('recordedAt', 'INTEGER', 0, 0)
                    )
            )=4 FROM pragma_table_list WHERE schema='main' AND name='receipts'
        ) AS valid FROM pragma_user_version`).get();
    if (format?.version === 1 && format.valid === null) return 1;
    if (format?.version === 2 && format.valid === 1) return 2;
    throw new StorageError('integrity');
}

// Called inside the same transaction as initialization, the first write to
// a legacy store, or rebuilding a copy. Never invent a historical arrival time.
export function createReceiptIndex(db: Database) {
    db.exec(createReceipts);
    db.exec(`INSERT INTO receipts (vaultId, revisionId, bytes, recordedAt)
        SELECT vaultId, revisionId, octet_length(ciphertext), NULL FROM revisions`);
    db.exec('PRAGMA user_version=2');
}

export function recordReceipt(db: Database, vaultId: string, revisionId: string, bytes: number) {
    const inserted = db.query(`INSERT OR ABORT INTO receipts (vaultId, revisionId, bytes, recordedAt)
        VALUES (?, ?, ?, ?)`).run(vaultId, revisionId, bytes, Date.now());
    if (inserted.changes !== 1) throw new StorageError('integrity');
}

export function readReceipt(db: Database, vaultId: string, revisionId: string, bytes: number): StorageReceipt {
    const row = db.query<Pick<StorageReceipt, 'bytes' | 'recordedAt'>, [string, string]>(`
        SELECT bytes, recordedAt FROM receipts WHERE vaultId=? AND revisionId=?`).get(vaultId, revisionId);
    if (!row || row.bytes !== bytes ||
        (row.recordedAt !== null && (!Number.isSafeInteger(row.recordedAt) || row.recordedAt < 0))) {
        throw new StorageError('integrity');
    }
    return { vaultId, revisionId, bytes, recordedAt: row.recordedAt };
}

// Check both directions, including receipts left behind after a deleted revision.
export function checkReceipts(db: Database, vaultId?: string) {
    if (storageFormat(db) === 1) return;
    const scope = vaultId === undefined ? '' : 'WHERE vaultId=?1';
    const mismatch = db.query(`
        WITH versions AS (SELECT vaultId, revisionId, octet_length(ciphertext) AS size FROM revisions ${scope}),
             recorded AS (SELECT vaultId, revisionId, bytes FROM receipts ${scope})
        SELECT 1 FROM versions FULL OUTER JOIN recorded USING (vaultId, revisionId)
        WHERE recorded.bytes IS NOT versions.size LIMIT 1`);
    if (vaultId === undefined ? mismatch.get() : mismatch.get(vaultId)) {
        throw new StorageError('integrity');
    }
}
