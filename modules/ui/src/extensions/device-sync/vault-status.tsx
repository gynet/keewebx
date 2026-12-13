import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { hash } from 'comp/device-sync/identity';
import { Icon } from 'ui-kit/mark';
import { t } from '../../i18n';
import { PauseVaultSync } from '../../vault-sync-method';
import { hasPendingDrafts } from '../../pending-drafts';
import { hasSavedVersion, eligible } from './host';
import { progressFor, type Receipt } from './progress';
import { runtime } from './runtime';
import { saved, state } from './store';

interface Report {
    file: FileModel;
    editSeq: number;
    syncDate: Date | null;
    revision: string;
    peers: Receipt[];
    head: string;
    previous: boolean;
    error?: boolean;
}

export function deviceName(device: Pick<Receipt, 'name' | 'key'>) {
    return device.name || t('Device {}', device.key.slice(-6));
}

// Both surfaces subscribe to runtime changes through their parent. Only read
// IndexedDB when this vault's saved version, grants or receipts change.
export function useVaultReport(model: AppModel, file: FileModel) {
    const sync = runtime(model);
    // Opening an untouched editor holds incoming writes but does not create a revision.
    const ready = hasSavedVersion(model, file) && !hasPendingDrafts(file.id);
    const revision = sync.receiptVersion(file);
    const { editSeq, syncDate } = file;
    const [report, setReport] = useState<Report>();
    useEffect(() => {
        let active = true;
        const stamp = { file, editSeq, syncDate, revision };
        void state(file.id).then(async record => {
            if (!active) return;
            const peers = record.peers.map(({ name, key, head, confirmed, paused, pending }) =>
                ({ name, key, head, confirmed, paused, pending: !!pending }));
            const head = ready && peers.some(p => !p.paused && p.head) ? await saved(file.id).then(hash) : '';
            if (active) setReport({ ...stamp, peers, head, previous: !!record.previous });
        }).catch(() => {
            if (active) setReport({ ...stamp, peers: [], head: '', previous: false, error: true });
        });
        return () => { active = false; };
    }, [file, editSeq, syncDate, ready, revision]);
    const record = report?.file === file ? report : undefined;
    const current = ready && record && record.editSeq === editSeq && record.syncDate === syncDate &&
        record.revision === revision;
    const peers = record?.peers ?? [];
    const progress = progressFor(peers, current ? record.head : '');
    return { ...progress, peers, ready, previous: record?.previous, error: record?.error };
}

export function DeviceReceipt({ model, file, peer, confirmed, ready }: {
    model: AppModel; file: FileModel; peer: Receipt; confirmed: boolean; ready: boolean;
}) {
    const sync = runtime(model);
    const status = sync.status(file, peer);
    const message = peer.paused ? t('Paused') : peer.pending ? t('Review changes in the vault') :
        !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
        confirmed ? t('Current version confirmed') : status === 'failed' ? t('Could not sync. Retrying…') :
        status === 'syncing' ? t('Syncing…') : t('Waiting for the other device');
    const date = peer.confirmed ? new Date(peer.confirmed) : undefined;
    const last = date && t('Last confirmed {}', date.toLocaleString());
    return <>
        <small class="muted">{message}</small>
        {date && Number.isFinite(date.getTime()) && <time class="muted" title={last} aria-label={last} dateTime={date.toISOString()}>
            {date.toDateString() === new Date().toDateString()
                ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
        </time>}
    </>;
}

function VaultStatus({ model, file }: { model: AppModel; file: FileModel }) {
    const { selected, confirmed, review, ready, error } = useVaultReport(model, file);
    if (error) return <small role="status">{t('Could not update sync data. Check browser storage and try again.')}</small>;
    if (!selected.length) return null;
    const status = review ? 'review' : confirmed.length === selected.length ? 'confirmed' : 'waiting';
    return <details class="vault-p2p" data-status={status}>
        <summary>
            <Icon name={review ? 'exclamation-triangle' : 'sync-alt'} size={15} />
            <span role="status">{review ? t('P2P · Review changes') : t('P2P · {} of {} confirmed', String(confirmed.length), String(selected.length))}</span>
        </summary>
        <div>
            {selected.map(peer => <div key={peer.key}>
                <Icon name={peer.pending ? 'exclamation-triangle' : confirmed.includes(peer) ? 'check' : 'clock'} size={14} />
                <strong>{deviceName(peer)}</strong>
                <DeviceReceipt model={model} file={file} peer={peer} confirmed={confirmed.includes(peer)} ready={ready} />
            </div>)}
            <PauseVaultSync model={model} file={file} />
        </div>
    </details>;
}

export function VaultDeviceStatus({ model, file }: { model: AppModel; file: FileModel }) {
    return eligible(model, file) ? <VaultStatus model={model} file={file} /> : null;
}
