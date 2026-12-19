import { vaultRoot } from 'app/vault-sync-host';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { useCallback, useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { vaultDisplayName } from 'app/vault-location';
import { hash } from '@keewebx/crypto';
import { Icon } from 'ui-kit/mark';
import { t } from 'app/i18n';
import { PauseVaultSync } from './vault-sync-method';
import { hasPendingDrafts } from 'app/pending-drafts';
import { hasSavedVersion, eligible, ownsVault, recoveryGuard } from './host';
import { memberName, type Presence } from './member-state';
import { backupState, confirmationDate, progressFor, type ConnectionState, type Receipt } from './progress';
import { runtime } from './runtime';
import { cacheDb, devices, state, type VaultState } from './store';
import { scope } from './enrollment';
import { hasPublishedHistory } from './network/publication';
import { queueReport, savedReport, unsavedReport, type StorageProgress } from './revisions/report';
import { watchReport } from './revisions/report-changes';
import { storageTargets, type StorageTarget } from './revisions/destinations';
import { MissingFileError } from './revisions/transaction';
import { offerId, ownerTag } from '@keewebx/sync/catalog';

interface Report {
    file: FileModel;
    fileId: string;
    database: FileModel['db'];
    editSeq: number;
    syncDate: Date | null;
    revision: string;
    peers: Receipt[];
    queued?: number;
    storage?: StorageProgress;
    hasStorage?: boolean;
    linked: boolean;
    ready: boolean;
    reportVersion: number;
    head: string;
    previous: boolean;
    sharing?: {
        source?: string;
        names: string[];
        linked: Set<string>;
        backups: Map<string, string>;
        targets?: Map<string, StorageTarget>;
    };
    error?: 'missing' | 'unavailable';
}

export function deviceName(device: Pick<Receipt, 'name' | 'key'>) {
    return device.name || t('Device {}', device.key.slice(-6));
}

export type ShareMode = 'copy' | 'sync';

export function shareMode(record: VaultState, key: string, id: string): ShareMode | undefined {
    const grant = record.copyGrants?.find(g => g.key === key && g.id === id);
    if (!grant) return;
    // Earlier grants allowed copying only, even if the devices also synced manually.
    return grant.sync === true ? 'sync' : 'copy';
}

export function MeshNotice({ model }: { model: AppModel }) {
    const [notice, setNotice] = useState('');
    useEffect(() => {
        let timer: number | undefined;
        const clear = () => { clearTimeout(timer); setNotice(''); };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(clear);
        const disconnect = runtime(model).onDisconnect((device, id) => {
            const name = deviceName(device);
            const file = id && model.files.get(id);
            clearTimeout(timer);
            setNotice(!id ? t('{} ended the pairing. Your vaults are unchanged.', name) :
                file && eligible(model, file) ? t('{} stopped syncing {}. Your copy is unchanged.', name, vaultDisplayName(model, file)) :
                t('{} stopped syncing a vault. Your copy is unchanged.', name));
            timer = window.setTimeout(clear, 12000);
        });
        return () => { unsubscribe(); disconnect(); clearTimeout(timer); };
    }, [model]);
    return notice ? <div class="device-sync-notice">
        <span role="status">{notice}</span>
        <button type="button" class="link" onClick={() => setNotice('')}>{t('Dismiss')}</button>
    </div> : null;
}

async function hasStorageSelection(file: FileModel, record: VaultState) {
    if (!record.storageGrants?.length) return false;
    const vaultId = await scope(file);
    return record.storageGrants.some(grant => grant.scope === vaultId);
}

type TargetMap = ReadonlyMap<string, StorageTarget>;

// Share the settings report with the per-device catalogs. An absent report
// means the vault is still loading, not that every device can edit it.
export function useStorageTargets() {
    const [targets, setTargets] = useState(() => new Map<FileModel, TargetMap>());
    const register = useCallback((file: FileModel, choices: TargetMap) => {
        setTargets(previous => new Map(previous).set(file, choices));
        return () => setTargets(previous => {
            const next = new Map(previous);
            next.delete(file);
            return next;
        });
    }, []);
    function selectedVaults(key: string) {
        let count = 0;
        for (const choices of targets.values()) if (choices.get(key)?.selected) count++;
        return count;
    }
    return { register, selectedVaults, canShare: (file: FileModel, key: string) => targets.get(file)?.has(key) === false };
}

// Catalog publication is independent of live sync. Avoid reopening the
// catalog on every save, queue update, or device status change.
function usePublishedHistory(model: AppModel, file: FileModel) {
    const { id: fileId, db: database } = file;
    const available = eligible(model, file) && ownsVault(model, file) && !file.created;
    const membership = runtime(model).membershipVersion;
    const [published, setPublished] = useState<FileModel['db']>();
    const [version, refresh] = useState(0);
    useEffect(() => {
        setPublished(undefined);
        if (!available) return;
        const controller = new AbortController();
        let stop: (() => void) | undefined;
        async function inspect() {
            const current = recoveryGuard(model, file, () => controller.signal.throwIfAborted());
            const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
            current();
            stop = watchReport(db, fileId, () => refresh(n => n + 1), 'publication');
            if (await hasPublishedHistory(db, { fileId, vaultId, current })) {
                current();
                setPublished(database);
            }
        }
        // An unavailable catalog must not suppress ordinary sharing status.
        void inspect().catch(() => {});
        return () => { controller.abort(); stop?.(); };
    }, [model, file, fileId, database, available, membership, version]);
    return available && published === database;
}

// Both surfaces subscribe to runtime changes through their parent. Only read
// IndexedDB when this vault's saved version, grants or receipts change.
export function useVaultReport(model: AppModel, file: FileModel, register?: ReturnType<typeof useStorageTargets>['register']) {
    const sync = runtime(model);
    // Opening an untouched editor holds incoming writes but does not create a revision.
    const ready = hasSavedVersion(model, file) && !hasPendingDrafts(file.id);
    const linked = file.storage === linkedFileStorage;
    const revision = sync.receiptVersion(file);
    const nameVersion = sync.deviceNameVersion;
    const { id: fileId, db: database, editSeq, syncDate, created } = file;
    const received = model.fileInfos.get(fileId)?.shareSource;
    const root = vaultRoot(file);
    const [report, setReport] = useState<Report>();
    const [reportVersion, refreshReport] = useState(0);
    useEffect(() => {
        let active = true;
        let stop: (() => void) | undefined;
        const stamp = { file, fileId, database, editSeq, syncDate, revision, linked, ready, reportVersion };
        async function read(): ReturnType<typeof savedReport> {
            const db = await cacheDb();
            if (active) stop = watchReport(db, fileId, () => refreshReport(n => n + 1));
            if (linked) return queueReport(db, fileId, await scope(file));
            if (!ready) return created ? { record: await state(fileId) } : unsavedReport(db, fileId);
            return savedReport(db, fileId, await scope(file));
        }
        void read().then(async ({ record, bytes, queued, storage: receipts }) => {
            if (!active) return;
            if (linked) {
                setReport({ ...stamp, peers: [], head: '', previous: false, queued, hasStorage: queued !== undefined });
                return;
            }
            // Stopping a configured destination must remain possible when
            // unsaved changes prevent a current-version report.
            const hasStorage = ready ? queued !== undefined : await hasStorageSelection(file, record);
            const paired = received || record.copyGrants?.length || record.peers.length ? await devices() : [];
            const peers = record.peers.map(peer => {
                const { key, head, confirmed, paused, removed, pending, pendingHead } = peer;
                return { name: memberName(peer, paired), key, head, confirmed, paused, removed, pendingHead, pending: !!pending };
            });
            const saved = receipts?.contentHash ?? (bytes && await hash(bytes));
            const sharing: Report['sharing'] = { names: [], linked: new Set(), backups: new Map() };
            if (register && !received && !created) {
                sharing.targets = await storageTargets(await cacheDb(), fileId, await scope(file), record, () => {
                    if (!active || file.db !== database || file.id !== fileId) throw Error('vault changed');
                });
            }
            if (received || record.copyGrants?.length) {
                for (const device of paired) {
                    if (received) {
                        if (received.owner !== await ownerTag(device, received.id) ||
                            received.id !== await offerId(device, root)) continue;
                        sharing.source = device.key;
                    } else {
                        const id = await offerId(device, root);
                        const mode = shareMode(record, device.key, id);
                        if (!mode) continue;
                        if (device.kind === 'headless') sharing.backups.set(device.key, deviceName(device));
                        if (mode === 'sync') sharing.linked.add(device.key);
                    }
                    sharing.names.push(deviceName(device));
                }
            }
            // Another tab can replace the saved file while this editor still
            // holds the previous one. Dates and queue counts remain useful,
            // but neither kind of receipt can describe the open version.
            if (!active) return;
            const matches = saved !== undefined && saved === await sync.openedContentHash(file);
            const head = matches && bytes ? saved : '';
            const storage = matches ? receipts : undefined;
            if (active) setReport({ ...stamp, peers, head, queued, storage, hasStorage, sharing, previous: !!record.previous });
        }).catch(async error => {
            if (!active) return;
            if (error instanceof MissingFileError) {
                setReport({ ...stamp, peers: [], head: '', previous: false, error: 'missing' });
                return;
            }
            // A damaged queue must not hide the controls for stopping it.
            // Read the selection independently, without inferring any counts.
            const fallback: Report = { ...stamp, peers: [], head: '', previous: false, error: 'unavailable' };
            try {
                const record = await state(fileId);
                fallback.hasStorage = await hasStorageSelection(file, record);
                fallback.previous = !!record.previous;
            } catch { /* An unreadable selection leaves only the error visible. */ }
            if (active) setReport(fallback);
        });
        return () => { active = false; stop?.(); };
    }, [sync, file, fileId, database, editSeq, syncDate, created, linked, ready, revision, nameVersion, received, root, reportVersion, register]);
    const record = report?.file === file && report.fileId === fileId && report.database === database ? report : undefined;
    const targets = record?.sharing?.targets;
    useLayoutEffect(() => targets && register?.(file, targets), [file, targets, register]);
    const latest = record?.ready === ready && record.linked === linked && record.editSeq === editSeq &&
        record.syncDate === syncDate && record.revision === revision && record.reportVersion === reportVersion;
    const valid = latest && !record.error;
    const current = ready && valid;
    const hasStorage = latest && record.hasStorage;
    const queued = (ready || linked) && valid ? record.queued : undefined;
    const storage = current ? record.storage : undefined;
    const peers = record?.peers ?? [];
    const progress = progressFor(peers, current ? record.head : '',
        peer => sync.config.enabled ? sync.status(file, peer) : undefined, record?.sharing);
    const nodes = Array.from(record?.sharing?.backups ?? [], ([key, name]) => ({
        key, name, status: nodePresence(model, key),
        backup: backupState(ready, current, current && sync.headless.confirmed(key, file, record.head))
    }));
    const names = record?.sharing?.names.join(', ');
    const published = usePublishedHistory(model, file);
    const direction = received ? t('Received') : names ? t('Shared') : published ? t('History shared') : '';
    const description = names ? received ? t('Received from {}', names) : t('Shared with {}', names) : direction;
    return {
        ...progress, peers, nodes, ready, current, queued, storage, hasStorage, direction, description, received,
        sharing: record?.sharing, previous: record?.previous, missing: record?.error === 'missing',
        error: record?.error === 'missing' ? t('The browser copy is missing. Save a separate copy before closing this vault.') :
            record?.error ? t('Could not update sync data. Check browser storage and try again.') : undefined
    };
}

export function nodePresence(model: AppModel, key: string): Presence {
    const sync = runtime(model);
    if (!sync.config.enabled) return 'paused';
    if (navigator.onLine === false) return 'offline';
    return sync.headless.status(key);
}

export function statusLabel(status: Presence) {
    switch (status) {
        case 'online': return t('Online');
        case 'connecting': return t('Connecting…');
        case 'offline': return t('This browser is offline');
        case 'paused': return t('Sync paused');
        case 'disconnected': return t('Not connected');
    }
}

export function NodeBackups({ nodes }: { nodes: ReturnType<typeof useVaultReport>['nodes'] }) {
    return <>{nodes.map(({ key, name, status, backup }) =>
        <div key={key} class="vault-headless" role="status" data-presence={status} data-backup={backup}>
            <Icon name="server" size={14} />
            <strong>{name}</strong>
            <span>{statusLabel(status)}</span>
            <small>{backup === 'unsaved' ? t('Unsaved changes') :
                backup === 'confirmed' ? t('Backup confirmed for this version') : t('Backup not confirmed')}</small>
        </div>)}</>;
}

export function DeviceReceipt({ model, file, peer, status, confirmed, ready, lastVersion }: {
    model: AppModel; file: FileModel; peer: Receipt; status: ConnectionState | undefined;
    confirmed: boolean; ready: boolean; lastVersion?: 'same' | 'different';
}) {
    const sync = runtime(model);
    const message = peer.removed ? t('Sync stopped on the other device') : peer.paused ? t('Paused') : status === 'review' ? t('Review changes in the vault') :
        !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
        confirmed ? t('Current version confirmed') :
        status === 'failed' ? t('Connection interrupted') :
        status === 'syncing' ? t('Syncing…') : t('Waiting for the other device');
    const date = confirmationDate(peer.confirmed);
    const last = date && t('Last confirmed {}', date.toLocaleString());
    return <>
        <small class="muted">{message}</small>
        {!confirmed && lastVersion && <small class="muted">
            {lastVersion === 'same' ? t('Last confirmation matches this saved version') :
                t('Last confirmation was for a different version')}
        </small>}
        {status === 'failed' && ready && !peer.pending && !peer.removed && !peer.paused && <button type="button" class="link"
            onClick={() => sync.retryFailed(file, peer)}>{t('Retry connection')}</button>}
        {date && <time class="muted" title={last} aria-label={last} dateTime={date.toISOString()}>
            {date.toDateString() === new Date().toDateString()
                ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
        </time>}
    </>;
}

function VaultStatus({ model, file }: { model: AppModel; file: FileModel }) {
    // A remote update replaces file.db and briefly removes the disclosure
    // while the new report loads. Keep the user's choice with this vault.
    const [expanded, setExpanded] = useState(false);
    const { selected, confirmed, states, lastVersion, review, queued, hasStorage, storage, ready, error, waiting,
        direction, description, received, nodes } = useVaultReport(model, file);
    if (error) return <small role="status">{error}</small>;
    const badge = direction ? <span class="vault-share" data-direction={received ? 'in' : 'out'} title={description}>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 13 13 3M4 3h9v9" />
        </svg>
        {direction}
    </span> : null;
    // An empty outbox alone says nothing about delivery of the open version.
    const receipts = storage && t('Storage receipts for this version · {} of {}',
        String(storage.confirmed), String(storage.total));
    const destination = hasStorage && <small class="vault-storage" role="status" title={queued ? receipts : undefined}>
        {queued ? t('Queued uploads · {}', String(queued)) : receipts ?? t('Storage destination selected')}
    </small>;
    const overview = <>{badge}{destination}<NodeBackups nodes={nodes} /></>;
    if (!selected.length) return overview;
    const status = review ? 'review' : confirmed.length === selected.length ? 'confirmed' : 'waiting';
    return <>{overview}<details class="vault-p2p" data-status={status}
        open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>
            <Icon name={review ? 'exclamation-triangle' : 'sync-alt'} size={15} />
            <span role="status">{review ? t('Mesh · Review changes') :
                waiting ? t('Mesh · Waiting for device') : t('Mesh · {} of {} confirmed', String(confirmed.length), String(selected.length))}</span>
        </summary>
        <div>
            {selected.map(peer => <div key={peer.key}>
                <Icon name={states.get(peer) === 'review' ? 'exclamation-triangle' : confirmed.includes(peer) ? 'check' : 'clock'} size={14} />
                <strong>{deviceName(peer)}</strong>
                <DeviceReceipt model={model} file={file} peer={peer} status={states.get(peer)}
                    lastVersion={lastVersion.get(peer)} confirmed={confirmed.includes(peer)} ready={ready} />
            </div>)}
            <PauseVaultSync model={model} file={file} />
        </div>
    </details></>;
}

export function VaultDeviceStatus({ model, file }: { model: AppModel; file: FileModel }) {
    return eligible(model, file) ? <VaultStatus key={file.id} model={model} file={file} /> : null;
}
