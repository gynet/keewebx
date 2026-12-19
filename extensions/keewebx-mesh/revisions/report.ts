import { check, hash, isDigest } from '@keewebx/crypto';
import { verifyRevision, verifyStoredReceipt, type RevisionReceipt, type VaultRevision } from '@keewebx/sync/revision';
import { storageReceipts, vaultStateKey } from '../records';
import type { VaultState } from '../store';
import { queueRows } from './queue-rows';
import { snapshotRecords } from './snapshots';
import { fileTransaction, type Operation } from './transaction';

export interface StorageProgress {
    confirmed: number;
    total: number;
    contentHash: string;
}

interface SavedReport {
    record: VaultState;
    bytes?: ArrayBuffer;
    queued?: number;
    storage?: StorageProgress;
}

// Unsaved edits have no current-version receipts. Check that the primary
// still exists while reading the selection, without scanning its queue.
export function unsavedReport(db: IDBDatabase, fileId: string) {
    return fileTransaction<SavedReport>(db, fileId, 'readonly', () => {}, ({ store, read, finish }) => {
        read(store.get(vaultStateKey(fileId)), (record: VaultState = { peers: [] }) => finish({ record }));
    });
}

type Destinations = Map<string, { grantId: string; queued: number }>;
type SelectDestination = (peer: string) => boolean;

// Count only rows that still belong to their configured destination. Both
// the status view and recovery must use the same persisted selection.
function readQueue<T>(db: IDBDatabase, fileId: string, vaultId: string, purpose: 'report' | { resume: SelectDestination },
    complete: (operation: Operation<T>, record: VaultState, destinations: Destinations) => void) {
    const { records, target, readRow } = queueRows(fileId, vaultId);
    return fileTransaction<T>(db, fileId, 'readonly', () => {}, operation => {
        const { store, read } = operation;
        read(store.get(vaultStateKey(fileId)), (record: VaultState = { peers: [] }) => {
            const grants = record.storageGrants?.filter(g => g.scope === vaultId) ?? [];
            const destinations: Destinations = new Map();
            if (!grants.length) return complete(operation, record, destinations);
            let remaining = grants.length;
            const done = () => {
                if (--remaining === 0) complete(operation, record, destinations);
            };
            for (const { key, grantId } of grants) {
                target(vaultId, key);
                check(isDigest(grantId) && !destinations.has(key), 'ambiguous queue destination');
                const destination = { grantId, queued: 0 };
                destinations.set(key, destination);
                // Check the whole selection for ambiguity, but skip queue
                // cursors for destinations outside this recovery pass.
                if (purpose !== 'report' && !purpose.resume(key)) {
                    done();
                    continue;
                }
                read(store.openCursor(records.range(key)), cursor => {
                    if (!cursor) return done();
                    try {
                        if (readRow(cursor).grantId === grantId) destination.queued++;
                    } catch (error) {
                        // Never publish a partial count. Recovery can still
                        // resume independent destinations from the same read.
                        if (purpose === 'report') throw error;
                        destinations.delete(key);
                        return done();
                    }
                    cursor.continue();
                });
            }
        });
    });
}

// No need to load the current file or any historical payload to schedule work.
export function pendingDestinations(db: IDBDatabase, fileId: string, vaultId: string,
    resume: SelectDestination = () => true) {
    return readQueue<string[]>(db, fileId, vaultId, { resume }, ({ finish }, _record, destinations) => {
        finish([...destinations].filter(([, row]) => row.queued > 0).map(([key]) => key));
    });
}

function summarizeQueue(record: VaultState, destinations: Destinations): SavedReport {
    // No storage destination is different from an empty outbox.
    const queued = destinations.size ?
        [...destinations.values()].reduce((sum, row) => sum + row.queued, 0) : undefined;
    return { record, queued };
}

// A linked file can retain tasks for older browser saves. Its disk version
// cannot be described by the browser's stored receipts.
export function queueReport(db: IDBDatabase, fileId: string, vaultId: string) {
    return readQueue<SavedReport>(db, fileId, vaultId, 'report', ({ finish }, record, destinations) => {
        finish(summarizeQueue(record, destinations));
    });
}

interface CapturedReport {
    report: SavedReport;
    history?: {
        bytes: ArrayBuffer;
        revision: VaultRevision;
        total: number;
        receipts: { key: string; receipt: RevisionReceipt }[];
    };
}

// The metadata cursor runs after all requests for this revision, so their
// results belong to the same read transaction as the queue and file.
function readHistory({ store, read, finish }: Operation<CapturedReport>, fileId: string, vaultId: string,
    report: SavedReport, destinations: Destinations, head: string, bytes: ArrayBuffer) {
    check(isDigest(head), 'invalid local revision');
    const snapshots = snapshotRecords(fileId, vaultId);
    const proofs = storageReceipts(fileId, vaultId);
    const rows = queueRows(fileId, vaultId).records;
    const candidates = [...destinations].map(([key, { grantId, queued }]) => ({
        key, grantId, proof: store.get(proofs.key(key, head)),
        pending: queued ? store.get(rows.key(key, head)) : undefined
    }));
    read(store.openCursor(snapshots.metadata(head)), cursor => {
        check(cursor, 'missing local revision');
        const revision = snapshots.stored(cursor);
        const receipts = candidates.flatMap(({ key, grantId, proof, pending }) =>
            proof.result?.grantId === grantId && pending?.result?.grantId !== grantId
                ? [{ key, receipt: proof.result }] : []);
        finish({ report, history: { bytes, revision, total: destinations.size, receipts } });
    });
}

// Read only the local head and receipts for that revision, never historical payloads.
function captureReport(db: IDBDatabase, fileId: string, vaultId: string) {
    return readQueue<CapturedReport>(db, fileId, vaultId, 'report', (operation, record, destinations) => {
        const { store, read, finish } = operation;
        const report = summarizeQueue(record, destinations);
        // A node can acknowledge the first copy before any editor has
        // established a common version, or without an editor link at all.
        const needsBytes = !!record.copyGrants?.length || record.peers.some(p => !p.paused && !p.removed && p.head);
        function capture(head?: string) {
            if (!needsBytes && head === undefined) return finish({ report });
            read(store.get(fileId), bytes => {
                check(bytes instanceof ArrayBuffer && bytes.byteLength, 'not saved');
                if (needsBytes) report.bytes = bytes;
                if (head === undefined) return finish({ report });
                readHistory(operation, fileId, vaultId, report, destinations, head, bytes);
            });
        }
        if (!destinations.size) return capture();
        read(store.get(snapshotRecords(fileId, vaultId).records.key('local-head')), capture);
    });
}

export async function savedReport(db: IDBDatabase, fileId: string, vaultId: string): Promise<SavedReport> {
    const { report, history } = await captureReport(db, fileId, vaultId);
    if (!history) return report;
    const { bytes, revision, receipts, total } = history;
    const saved = await verifyRevision(vaultId, revision);
    // A paused edit or a file replacement can leave an older history head.
    if (await hash(bytes) !== saved.contentHash) return report;
    for (const { key, receipt } of receipts) await verifyStoredReceipt(key, saved, receipt);
    report.storage = { confirmed: receipts.length, total, contentHash: saved.contentHash };
    return report;
}
