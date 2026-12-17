import type { Database } from 'bun:sqlite';
import { isDigest, nonce } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from '@keewebx/sync/revision';
import { StorageError, storageError } from './errors';
import { createDirectory, openDirectory } from './files';
import {
    connect, listMetadata, maxCiphertextBytes, maxMetadataBytes, readRecord, revisionKeys, type MetadataRow
} from './sqlite';

export interface HeadlessStore extends RevisionStore {
    close(): void;
}

export interface IntegrityReport {
    readonly revisions: number;
    readonly bytes: number;
}

interface Key { vaultId: string; revisionId: string }

export function initStore(directory: string): void {
    try {
        const id = nonce();
        createDirectory(directory, id, path => {
            const db = connect(path, false);
            try {
                db.transaction(() => {
                    db.exec(`
                        CREATE TABLE store (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
                        CREATE TABLE revisions (
                            vaultId TEXT, revisionId TEXT, metadata TEXT NOT NULL, ciphertext BLOB NOT NULL,
                            PRIMARY KEY(vaultId, revisionId)
                        ) STRICT, WITHOUT ROWID;
                        PRAGMA user_version=1;
                    `);
                    db.query('INSERT INTO store VALUES (?)').run(id);
                }).immediate();
            } finally { db.close(); }
        });
    } catch (error) { throw storageError(error); }
}

function open(directory: string, readonly: boolean) {
    const { database, storeId } = openDirectory(directory);
    const db = connect(database, readonly);
    try {
        const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get();
        if (version?.user_version !== 1) throw new StorageError('integrity');
        const stores = db.query<{ matches: number }, [string]>('SELECT id = ? AS matches FROM store LIMIT 2').all(storeId);
        if (stores.length !== 1 || stores[0].matches !== 1) throw new StorageError('invalid-config');
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

function validateKey({ vaultId, revisionId }: Key) {
    if (!isDigest(vaultId) || !isDigest(revisionId)) throw new StorageError('invalid-id');
}

async function verifyMetadata(vaultId: string, row: MetadataRow): Promise<VaultRevision> {
    if (row.metadata === null || row.revisionId === null) throw new StorageError('integrity');
    try {
        const revision = await verifyRevision(vaultId, JSON.parse(row.metadata));
        if (revision.revisionId !== row.revisionId) throw new StorageError('integrity');
        return revision;
    } catch { throw new StorageError('integrity'); }
}

async function read(db: Database, vaultId: string, revisionId: string): Promise<RevisionSnapshot | undefined> {
    validateKey({ vaultId, revisionId });
    const row = readRecord(db, vaultId, revisionId);
    if (!row) return;
    if (row.metadata === null || row.ciphertext === null) throw new StorageError('integrity');
    try {
        const snapshot = await verifyRevisionSnapshot(vaultId, {
            revision: JSON.parse(row.metadata), bytes: Uint8Array.from(row.ciphertext).buffer
        });
        if (snapshot.revision.revisionId !== revisionId) throw new StorageError('integrity');
        return snapshot;
    } catch { throw new StorageError('integrity'); }
}

function authorizeCommit(guard: () => void) {
    let result: unknown;
    try { result = guard(); } catch { throw new StorageError('access-denied'); }
    // TypeScript permits async functions in a void callback slot. A pending
    // decision must abort the transaction synchronously, even if it later rejects.
    if (result instanceof Promise) void result.catch(() => undefined);
    if (result !== undefined) throw new StorageError('access-denied');
}

function adapter(db: Database): HeadlessStore {
    let closed = false;
    function current() {
        if (closed) throw new StorageError('closed');
        // A guard runs after INSERT. This connection can see the pending row until commit or rollback.
        if (db.inTransaction) throw new StorageError('busy');
        return db;
    }

    // The SQLite write lock covers both fields. Never await between acquiring it and commit.
    const insert = db.transaction(({ revision, bytes }: RevisionSnapshot, guard: () => void) => {
        const encoded = JSON.stringify(revision);
        if (bytes.byteLength > maxCiphertextBytes || Buffer.byteLength(encoded) > maxMetadataBytes) {
            throw new StorageError('invalid-snapshot');
        }
        db.query(`INSERT INTO revisions (vaultId, revisionId, metadata, ciphertext) VALUES (?,?,?,?)
            ON CONFLICT(vaultId, revisionId) DO NOTHING`).run(
            revision.vaultId, revision.revisionId, encoded, new Uint8Array(bytes)
        );
        authorizeCommit(guard);
    });

    return {
        async putIfAbsent(input, guard) {
            current();
            let verified: RevisionSnapshot;
            try { verified = await verifyRevisionSnapshot(input.revision.vaultId, input); }
            catch { throw new StorageError('invalid-snapshot'); }
            const { vaultId, revisionId } = verified.revision;
            try {
                current();
                insert.immediate(verified, guard);
                // A conflict may point to corrupt data. Verify the durable winner even on a retry.
                if (!await read(current(), vaultId, revisionId)) throw new StorageError('integrity');
            } catch (error) { throw storageError(error); }
        },

        async read(vaultId, revisionId) {
            try { return await read(current(), vaultId, revisionId); }
            catch (error) { throw storageError(error); }
        },

        async list(vaultId) {
            if (!isDigest(vaultId)) throw new StorageError('invalid-id');
            try {
                const rows = listMetadata(current(), vaultId);
                const revisions: VaultRevision[] = [];
                for (const row of rows) revisions.push(await verifyMetadata(vaultId, row));
                return revisions;
            } catch (error) { throw storageError(error); }
        },

        close() {
            if (closed) return;
            try { current().close(); closed = true; }
            catch (error) { throw storageError(error); }
        }
    };
}

export function openStore(directory: string): HeadlessStore {
    let db: Database | undefined;
    try {
        db = open(directory, false);
        return adapter(db);
    } catch (error) {
        db?.close();
        throw storageError(error);
    }
}

/** Check the set of committed keys present at the start, one ciphertext at a time. */
export async function checkStore(directory: string): Promise<IntegrityReport> {
    try {
        const db = open(directory, true);
        try {
            const result = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check(1)').get();
            if (result?.integrity_check !== 'ok') throw new StorageError('integrity');
            const keys = revisionKeys(db);
            let bytes = 0;
            for (const { vaultId, revisionId } of keys) {
                if (vaultId === null || revisionId === null) throw new StorageError('integrity');
                const snapshot = await read(db, vaultId, revisionId);
                if (!snapshot) throw new StorageError('integrity');
                bytes += snapshot.bytes.byteLength;
            }
            return { revisions: keys.length, bytes };
        } finally { db.close(); }
    } catch (error) { throw storageError(error); }
}
