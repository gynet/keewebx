import { sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Database } from 'bun:sqlite';
import { isDigest, nonce } from '@keewebx/crypto';
import {
    verifyRevision, verifyRevisionSnapshot, type RevisionSnapshot, type RevisionStore, type VaultRevision
} from '@keewebx/sync/revision';
import {
    planCompletion, planRepair, revisionIndex, summarizeHistory, vaultGraph, vaultHistory, vaultIds,
    type CompletedHistory, type HistoryRepairPlan, type HistoryReport, type RevisionIndex, type VaultHistory
} from './history';
import { StorageError, storageError } from './errors';
import { openDirectory, prepareDirectory, publishExport, storeRoots, type StoreLocation } from './files';
import {
    connect, createRevisions, hasRevisionKey, listMetadata, maxCiphertextBytes, maxMetadataBytes,
    readMetadata, readRecord, restoreRevisionKey, revisionKeys, type MetadataRow
} from './sqlite';

export interface HeadlessStore extends RevisionStore {
    close(): void;
}

export interface IntegrityReport {
    readonly revisions: number;
    readonly bytes: number;
}

interface Key { vaultId: string; revisionId: string }

export function initStore(directory: StoreLocation): void {
    try {
        const id = nonce();
        const target = prepareDirectory(directory);
        const db = connect(target.database, false);
        try {
            db.transaction(() => {
                db.exec(`
                    CREATE TABLE store (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
                    ${createRevisions};
                    PRAGMA user_version=1;
                `);
                db.query('INSERT INTO store VALUES (?)').run(id);
            }).immediate();
        } finally { db.close(); }
        target.publish(id);
    } catch (error) { throw storageError(error); }
}

function open(directory: StoreLocation, mode: 'readonly' | 'write' | 'rebuild') {
    const { database, storeId, assertCurrent } = openDirectory(directory);
    const db = connect(database, mode !== 'write');
    try {
        const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get();
        if (version?.user_version !== 1) throw new StorageError('integrity');
        const stores = db.query<{ matches: number }, [string]>('SELECT id = ? AS matches FROM store LIMIT 2').all(storeId);
        if (stores.length !== 1 || stores[0].matches !== 1) throw new StorageError('invalid-config');
        if (!hasRevisionKey(db) && mode !== 'rebuild') throw new StorageError('integrity');
        assertCurrent();
        return { db, assertCurrent };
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

function adapter({ db, assertCurrent }: ReturnType<typeof open>, beforeCommit?: () => void): HeadlessStore {
    let closed = false;
    function current() {
        if (closed) throw new StorageError('closed');
        // A guard runs after INSERT. This connection can see the pending row until commit or rollback.
        if (db.inTransaction) throw new StorageError('busy');
        assertCurrent();
        return db;
    }

    // The SQLite write lock covers both fields. Never await between acquiring it and commit.
    const insert = db.transaction(({ revision, bytes }: RevisionSnapshot, guard: () => void) => {
        const encoded = JSON.stringify(revision);
        if (bytes.byteLength > maxCiphertextBytes || Buffer.byteLength(encoded) > maxMetadataBytes) {
            throw new StorageError('invalid-snapshot');
        }
        db.query(`INSERT OR ABORT INTO revisions (vaultId, revisionId, metadata, ciphertext) VALUES (?,?,?,?)
            ON CONFLICT(vaultId, revisionId) DO NOTHING`).run(
            revision.vaultId, revision.revisionId, encoded, new Uint8Array(bytes)
        );
        authorizeCommit(guard);
        beforeCommit?.();
        assertCurrent();
    });

    return {
        async putIfAbsent(input, guard) {
            try {
                current();
                let verified: RevisionSnapshot;
                try { verified = await verifyRevisionSnapshot(input.revision.vaultId, input); }
                catch { throw new StorageError('invalid-snapshot'); }
                const { vaultId, revisionId } = verified.revision;
                current();
                insert.immediate(verified, guard);
                // A conflict may point to corrupt data. Verify the durable winner even on a retry.
                if (!await read(current(), vaultId, revisionId)) throw new StorageError('integrity');
                current();
            } catch (error) { throw storageError(error); }
        },

        async read(vaultId, revisionId) {
            try {
                const snapshot = await read(current(), vaultId, revisionId);
                current();
                return snapshot;
            } catch (error) { throw storageError(error); }
        },

        async list(vaultId) {
            if (!isDigest(vaultId)) throw new StorageError('invalid-id');
            try {
                const rows = listMetadata(current(), vaultId);
                const revisions: VaultRevision[] = [];
                for (const row of rows) revisions.push(await verifyMetadata(vaultId, row));
                current();
                return revisions;
            } catch (error) { throw storageError(error); }
        },

        close() {
            if (closed) return;
            if (db.inTransaction) throw new StorageError('busy');
            try { db.close(); closed = true; }
            catch (error) { throw storageError(error); }
        }
    };
}

export function openStore(directory: StoreLocation): HeadlessStore {
    let connection: ReturnType<typeof open> | undefined;
    try {
        connection = open(directory, 'write');
        return adapter(connection);
    } catch (error) {
        connection?.db.close();
        throw storageError(error);
    }
}

export interface StoreStatus {
    readonly vaults: number;
    readonly revisions: number;
    readonly bytes: number;
}

// One read snapshot, without loading payloads or claiming that they have been verified.
function counts(db: Database): StoreStatus {
    const result = db.query<StoreStatus, []>(`
        SELECT count(DISTINCT vaultId) AS vaults, count(*) AS revisions,
               coalesce(sum(octet_length(ciphertext)), 0) AS bytes
        FROM revisions`).get();
    if (!result || !Number.isSafeInteger(result.bytes)) throw new StorageError('integrity');
    return result;
}

export function storeStatus(directory: StoreLocation): StoreStatus {
    try {
        const { db, assertCurrent } = open(directory, 'readonly');
        try {
            const status = counts(db);
            assertCurrent();
            return status;
        } finally { db.close(); }
    } catch (error) { throw storageError(error); }
}

function dataVersion(db: Database): number {
    const result = db.query<{ data_version: number }, []>('PRAGMA data_version').get();
    if (!result) throw new StorageError('io');
    return result.data_version;
}

// Avoid holding a long-lived transaction across asynchronous checks.
// SQLite data_version changes only for commits by other connections.
function stableReader({ db, assertCurrent }: ReturnType<typeof open>) {
    const version = dataVersion(db);
    return () => {
        assertCurrent();
        if (dataVersion(db) !== version) throw new StorageError('busy');
    };
}

async function scanStore<T>(directory: StoreLocation,
    scan: (db: Database, check: () => void) => Promise<T>, mode: 'readonly' | 'recover' = 'readonly'): Promise<T> {
    try {
        // Recovery needs a writable open for SQLite to roll back an interrupted transaction.
        const connection = open(directory, mode === 'readonly' ? 'readonly' : 'write');
        try {
            const check = stableReader(connection);
            const report = await scan(connection.db, check).catch(error => {
                // Rows can change between listing keys and reading bodies.
                // Diagnose damage only if the failed read was stable.
                if (error instanceof StorageError && error.code === 'integrity') check();
                throw error;
            });
            check();
            return report;
        } finally { connection.db.close(); }
    } catch (error) { throw storageError(error); }
}

export function storeHistory(directory: StoreLocation): Promise<HistoryReport> {
    return scanStore(directory, summarizeHistory);
}

export function storeVaultIds(directory: StoreLocation): Promise<readonly string[]> {
    return scanStore(directory, async db => vaultIds(db));
}

export async function storeRevisionIndex(directory: StoreLocation, vaultId: string): Promise<RevisionIndex> {
    if (!isDigest(vaultId)) throw new StorageError('invalid-id');
    return scanStore(directory, db => revisionIndex(db, vaultId));
}

export async function storeVaultHistory(directory: StoreLocation, vaultId: string): Promise<VaultHistory> {
    if (!isDigest(vaultId)) throw new StorageError('invalid-id');
    return scanStore(directory, db => vaultHistory(db, vaultId));
}

/** A named snapshot can stand alone. Automatic selection requires one complete branch. */
export async function exportRevision(directory: StoreLocation, vaultId: string, file: string, revisionId?: string) {
    if (!isDigest(vaultId) || (revisionId !== undefined && !isDigest(revisionId))) {
        throw new StorageError('invalid-id');
    }
    const bytes = await scanStore(directory, async (db, check) => {
        let selected = revisionId;
        if (selected === undefined) {
            const { heads, missing, pending } = await vaultHistory(db, vaultId);
            check();
            if (missing.length || pending.length) throw new StorageError('incomplete');
            if (heads.length > 1) throw new StorageError('ambiguous');
            if (!heads.length) throw new StorageError('missing');
            selected = heads[0];
        }
        const snapshot = await read(db, vaultId, selected);
        if (!snapshot) {
            check();
            throw new StorageError('missing');
        }
        return new Uint8Array(snapshot.bytes);
    });
    // Finish the stable read and release SQLite before creating any output.
    try { publishExport(directory, file, bytes); }
    catch (error) { throw storageError(error); }
    return bytes.byteLength;
}

type CopyScope = 'ancestors' | 'all-branches';

async function planCopy(source: Database, vaultId: string, target: Awaited<ReturnType<typeof vaultGraph>>,
    scope: CopyScope): Promise<HistoryRepairPlan> {
    if (scope === 'all-branches') {
        const records = await vaultGraph(source, vaultId);
        return planCompletion(target, records.revisions);
    }
    // Start at every gap in the target, including gaps behind pending
    // revisions. An unreadable sibling in the backup cannot block repair.
    const local = new Set(target.revisions.map(row => row.revisionId));
    const needed = new Set(target.missing);
    const ancestors: VaultRevision[] = [];
    for (const id of needed) {
        const row = readMetadata(source, vaultId, id);
        if (!row) continue;
        const record = await verifyMetadata(vaultId, row);
        ancestors.push(record);
        for (const parent of record.parents) {
            if (!local.has(parent)) needed.add(parent);
        }
    }
    return planRepair(target, ancestors);
}

export async function previewHistory(directory: StoreLocation, backup: StoreLocation,
    vaultId: string, scope: CopyScope): Promise<HistoryRepairPlan> {
    if (!isDigest(vaultId)) throw new StorageError('invalid-id');
    return scanStore(directory, async db => {
        const target = await vaultGraph(db, vaultId);
        if (scope === 'ancestors' && !target.missing.length) return { required: [], unavailable: [] };
        return scanStore(backup, source => planCopy(source, vaultId, target, scope));
    });
}

export function planHistoryRepair(directory: StoreLocation, backup: StoreLocation, vaultId: string) {
    return previewHistory(directory, backup, vaultId, 'ancestors');
}

export function planVaultCompletion(directory: StoreLocation, source: StoreLocation, vaultId: string) {
    return previewHistory(directory, source, vaultId, 'all-branches');
}

// Always plan again on the connection that will write. Each committed
// ancestor remains durable if another writer interrupts the remaining work.
export async function copyHistory(directory: StoreLocation, backup: StoreLocation, vaultId: string,
    guard: () => void, scope: CopyScope): Promise<CompletedHistory> {
    if (!isDigest(vaultId)) throw new StorageError('invalid-id');
    try {
        const connection = open(directory, 'write');
        try {
            const checkTarget = stableReader(connection);
            const target = await vaultGraph(connection.db, vaultId);
            checkTarget();
            // Both operations report existing heads, even on a zero-copy
            // retry. Check one payload at a time before the first insert.
            for (const { revisionId } of target.revisions) {
                if (!await read(connection.db, vaultId, revisionId)) throw new StorageError('integrity');
                checkTarget();
            }
            if (scope === 'ancestors' && !target.missing.length) {
                const { heads, pending, missing } = target;
                return { heads, pending, missing, copied: [] };
            }
            const copied = await scanStore(backup, async (source, checkSource) => {
                const writer = adapter(connection, () => {
                    checkSource();
                    checkTarget();
                });
                const plan = await planCopy(source, vaultId, target, scope);
                checkSource();
                checkTarget();
                if (plan.unavailable.length) throw new StorageError('missing');
                for (const id of plan.required) {
                    const snapshot = await read(source, vaultId, id);
                    if (!snapshot) throw new StorageError('missing');
                    checkSource();
                    checkTarget();
                    await writer.putIfAbsent(snapshot, guard);
                }
                return plan.required;
            });
            const result = await vaultHistory(connection.db, vaultId);
            checkTarget();
            if (result.missing.length) throw new StorageError('integrity');
            return { ...result, copied };
        } finally { connection.db.close(); }
    } catch (error) { throw storageError(error); }
}

/** Fill ancestor gaps only. Never import an independent branch implicitly. */
export async function repairVaultHistory(directory: StoreLocation, backup: StoreLocation,
    vaultId: string, guard: () => void): Promise<VaultHistory> {
    const { heads, pending, missing } = await copyHistory(directory, backup, vaultId, guard, 'ancestors');
    return { heads, pending, missing };
}

/** Bring over every missing revision for the selected vault, preserving all heads. */
export function completeVaultHistory(directory: StoreLocation, source: StoreLocation,
    vaultId: string, guard: () => void): Promise<CompletedHistory> {
    return copyHistory(directory, source, vaultId, guard, 'all-branches');
}

/** Observe commits on one read-only connection without keeping a transaction open between polls. */
export async function* watchStore(directory: StoreLocation, signal: AbortSignal): AsyncGenerator<StoreStatus> {
    if (signal.aborted) return;
    try {
        const { db, assertCurrent } = open(directory, 'readonly');
        try {
            let seen: number | undefined;
            while (!signal.aborted) {
                assertCurrent();
                // Read the version first so a commit racing the count is picked up on the next poll.
                const current = dataVersion(db);
                if (current !== seen) {
                    seen = current;
                    const status = counts(db);
                    assertCurrent();
                    yield status;
                }
                await delay(1000, undefined, { signal });
            }
        } finally { db.close(); }
    } catch (error) {
        if (signal.aborted && error instanceof Error && error.name === 'AbortError') return;
        throw storageError(error);
    }
}

async function inspect(db: Database): Promise<IntegrityReport> {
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
}

/** Check one stable set of committed revisions, one ciphertext at a time. */
export function checkStore(directory: StoreLocation): Promise<IntegrityReport> {
    return scanStore(directory, inspect);
}

/** Let SQLite resolve any pending rollback on open, then check the committed data. */
export function recoverStore(directory: StoreLocation): Promise<IntegrityReport> {
    return scanStore(directory, inspect, 'recover');
}

/** Rebuild the SQLite tables and indexes at a new location, leaving the original untouched. */
export async function rebuildStore(source: StoreLocation, destination: StoreLocation): Promise<IntegrityReport> {
    try {
        const sources = Object.values(storeRoots(source));
        const targets = Object.values(storeRoots(destination));
        if (targets.some(target => sources.some(root => target.startsWith(root + sep)))) {
            throw new StorageError('unsafe-path');
        }
        const { db, assertCurrent } = open(source, 'rebuild');
        try {
            const target = prepareDirectory(destination);
            // SQLite takes a consistent snapshot. Concurrent commits after that snapshot
            // remain in the original store and are not part of this maintenance operation.
            db.query('VACUUM INTO ?').run(target.database);
            target.assertCurrent();
            const id = nonce();
            const rebuilt = connect(target.database, false);
            let report: IntegrityReport;
            try {
                rebuilt.transaction(() => {
                    restoreRevisionKey(rebuilt);
                    const result = rebuilt.query('UPDATE store SET id=?').run(id);
                    if (result.changes !== 1) throw new StorageError('integrity');
                }).immediate();
                // Another connection must not change the staged rows while the
                // asynchronous readback is checking an earlier set of keys.
                const version = dataVersion(rebuilt);
                report = await inspect(rebuilt);
                if (dataVersion(rebuilt) !== version) throw new StorageError('store-changed');
            } finally { rebuilt.close(); }
            assertCurrent();
            target.publish(id);
            return report;
        } finally { db.close(); }
    } catch (error) { throw storageError(error); }
}
