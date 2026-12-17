import { Database } from 'bun:sqlite';
import { StorageError } from './errors';

export function connect(path: string, readonly: boolean) {
    const db = new Database(path, { readonly, readwrite: !readonly, create: false, strict: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000;');
        // Reject older system SQLite builds before a write could commit and then fail readback.
        db.exec("SELECT octet_length('')");
        if (!readonly) {
            // EXTRA syncs the directory after unlinking the rollback journal. In WAL it is equivalent to FULL.
            db.exec('PRAGMA synchronous=EXTRA');
            const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode;
            const level = db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()?.synchronous;
            if ((mode !== 'delete' && mode !== 'wal') || level !== 3) throw new StorageError('io');
        }
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

// Format 1 stores up to 64 parent digests in < 5 KiB of JSON and a 32 MiB sync payload.
export const maxMetadataBytes = 8 * 1024;
export const maxCiphertextBytes = 32 * 1024 * 1024;

// Keep malformed rows visible as NULL so a corrupt record can never look absent.
// octet_length reads the byte count from SQLite's record header, including embedded NULs.
const metadataColumn = `CASE WHEN octet_length(metadata) BETWEEN 1 AND ${maxMetadataBytes} THEN metadata END AS metadata`;
const revisionIdColumn = 'CASE WHEN octet_length(revisionId) = 64 THEN revisionId END AS revisionId';

export interface MetadataRow {
    revisionId: string | null;
    metadata: string | null;
}

interface RecordRow {
    metadata: string | null;
    ciphertext: Uint8Array | null;
}

export function readRecord(db: Database, vaultId: string, revisionId: string) {
    return db.query<RecordRow, [string, string]>(`
        SELECT ${metadataColumn},
            CASE WHEN octet_length(ciphertext) BETWEEN 1 AND ${maxCiphertextBytes} THEN ciphertext END AS ciphertext
        FROM revisions WHERE vaultId=? AND revisionId=?`).get(vaultId, revisionId);
}

export function listMetadata(db: Database, vaultId: string) {
    return db.query<MetadataRow, [string]>(`
        SELECT ${revisionIdColumn}, ${metadataColumn}
        FROM revisions WHERE vaultId=? ORDER BY revisions.revisionId`).all(vaultId);
}

export function revisionKeys(db: Database) {
    return db.query<{ vaultId: string | null; revisionId: string | null }, []>(`
        SELECT CASE WHEN octet_length(vaultId) = 64 THEN vaultId END AS vaultId, ${revisionIdColumn} FROM revisions`).all();
}
