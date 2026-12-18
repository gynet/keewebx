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

export const createRevisions = `CREATE TABLE revisions (
    vaultId TEXT, revisionId TEXT, metadata TEXT NOT NULL, ciphertext BLOB NOT NULL,
    PRIMARY KEY(vaultId, revisionId)
) STRICT, WITHOUT ROWID`;

interface Column {
    name: string;
    type: string;
    pk: number;
    hidden: number;
}

// SQLite integrity_check accepts a table copied with CREATE TABLE AS SELECT
// even though it no longer has the key needed for idempotent revision writes.
export function hasRevisionKey(db: Database): boolean {
    const columns = db.query<Column, []>('PRAGMA main.table_xinfo(revisions)').all();
    const [vault, revision, metadata, payload] = columns;
    if (columns.length !== 4 || columns.some(column => column.hidden) ||
        vault.name !== 'vaultId' || vault.type !== 'TEXT' ||
        revision.name !== 'revisionId' || revision.type !== 'TEXT' ||
        metadata.name !== 'metadata' || metadata.type !== 'TEXT' ||
        payload.name !== 'ciphertext' || (payload.type !== 'BLOB' && payload.type !== '')) {
        throw new StorageError('integrity');
    }
    if (columns.every(column => column.pk === 0)) return false;
    if (vault.pk !== 1 || revision.pk !== 2 || metadata.pk || payload.pk || payload.type !== 'BLOB') {
        throw new StorageError('integrity');
    }
    // A second unique key (for example on vaultId) can replace an older
    // revision when a new child is appended, even if the primary key is intact.
    if (db.query(`SELECT 1 FROM pragma_index_list('revisions')
        WHERE [unique] = 1 AND origin <> 'pk' LIMIT 1`).get()) throw new StorageError('integrity');
    return true;
}

/** Only called on an unpublished copy inside the rebuild transaction. */
export function restoreRevisionKey(db: Database) {
    if (hasRevisionKey(db)) return;
    // Do not discard or redirect any additional schema objects during the rename.
    if (db.query(`SELECT 1 FROM sqlite_schema WHERE type <> 'table' OR name NOT IN ('store', 'revisions', 'receipts')
        LIMIT 1`).get()) throw new StorageError('integrity');
    db.exec('ALTER TABLE revisions RENAME TO unindexed_revisions');
    db.exec(createRevisions);
    // A plain insert must reject every duplicate, including identical copies.
    db.exec(`INSERT INTO revisions (vaultId, revisionId, metadata, ciphertext)
        SELECT vaultId, revisionId, metadata, ciphertext FROM unindexed_revisions`);
    db.exec('DROP TABLE unindexed_revisions');
}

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

export function readMetadata(db: Database, vaultId: string, revisionId: string) {
    return db.query<MetadataRow, [string, string]>(`
        SELECT ${revisionIdColumn}, ${metadataColumn}
        FROM revisions WHERE vaultId=? AND revisionId=?`).get(vaultId, revisionId);
}

export function listMetadata(db: Database, vaultId: string) {
    return db.query<MetadataRow, [string]>(`
        SELECT ${revisionIdColumn}, ${metadataColumn}
        FROM revisions WHERE vaultId=? ORDER BY revisions.revisionId`).all(vaultId);
}

const vaultIdColumn = 'CASE WHEN octet_length(vaultId) = 64 THEN vaultId END AS vaultId';

export function vaultKeys(db: Database) {
    return db.query<{ vaultId: string | null }, []>(`SELECT DISTINCT ${vaultIdColumn} FROM revisions`).all();
}

export function revisionKeys(db: Database, vaultId?: string) {
    const query = db.query<{ vaultId: string | null; revisionId: string | null }, [] | [string]>(`
        SELECT ${vaultIdColumn}, ${revisionIdColumn} FROM revisions ${vaultId === undefined ? '' : 'WHERE vaultId=?'}`);
    return vaultId === undefined ? query.all() : query.all(vaultId);
}
