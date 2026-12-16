import { vaultRoot } from '../../../vault-sync-host';
import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { vaultDisplayName } from '../../../vault-location';
import { hash } from '@keewebx/crypto';
import { Icon } from 'ui-kit/mark';
import { t } from '../../../i18n';
import { PauseVaultSync } from './vault-sync-method';
import { hasPendingDrafts } from '../../../pending-drafts';
import { hasSavedVersion, eligible } from './host';
import { progressFor, type Receipt } from './progress';
import { runtime } from './runtime';
import { devices, saved, state, type VaultState } from './store';
import { offerId, ownerTag } from '@keewebx/sync/catalog';

interface Report {
    file: FileModel;
    editSeq: number;
    syncDate: Date | null;
    revision: string;
    peers: Receipt[];
    head: string;
    previous: boolean;
    sharing?: { source?: string; names: string[]; linked: Set<string> };
    error?: boolean;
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

export function DeviceSyncNotice({ model }: { model: AppModel }) {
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

// Both surfaces subscribe to runtime changes through their parent. Only read
// IndexedDB when this vault's saved version, grants or receipts change.
export function useVaultReport(model: AppModel, file: FileModel) {
    const sync = runtime(model);
    // Opening an untouched editor holds incoming writes but does not create a revision.
    const ready = hasSavedVersion(model, file) && !hasPendingDrafts(file.id);
    const revision = sync.receiptVersion(file);
    const { editSeq, syncDate } = file;
    const received = model.fileInfos.get(file.id)?.shareSource;
    const root = vaultRoot(file);
    const [report, setReport] = useState<Report>();
    useEffect(() => {
        let active = true;
        const stamp = { file, editSeq, syncDate, revision };
        void state(file.id).then(async record => {
            if (!active) return;
            const peers = record.peers.map(({ name, key, head, confirmed, paused, removed, pending }) =>
                ({ name, key, head, confirmed, paused, removed, pending: !!pending }));
            const head = ready && peers.some(p => !p.paused && p.head) ? await saved(file.id).then(hash) : '';
            const sharing: Report['sharing'] = { names: [], linked: new Set() };
            if (received || record.copyGrants?.length) {
                for (const device of await devices()) {
                    if (received) {
                        if (received.owner !== await ownerTag(device, received.id)) continue;
                        sharing.source = device.key;
                    } else {
                        const id = await offerId(device, root);
                        const mode = shareMode(record, device.key, id);
                        if (!mode) continue;
                        if (mode === 'sync') sharing.linked.add(device.key);
                    }
                    sharing.names.push(deviceName(device));
                }
            }
            if (active) setReport({ ...stamp, peers, head, sharing, previous: !!record.previous });
        }).catch(() => {
            if (active) setReport({ ...stamp, peers: [], head: '', previous: false, error: true });
        });
        return () => { active = false; };
    }, [file, editSeq, syncDate, ready, revision, received, root]);
    const record = report?.file === file ? report : undefined;
    const current = ready && record && record.editSeq === editSeq && record.syncDate === syncDate &&
        record.revision === revision;
    const peers = record?.peers ?? [];
    const progress = progressFor(peers, current ? record.head : '', peer => sync.status(file, peer));
    const names = record?.sharing?.names.join(', ');
    const direction = received ? t('Received') : names ? t('Shared') : '';
    const description = names ? received ? t('Received from {}', names) : t('Shared with {}', names) : direction;
    return { ...progress, peers, ready, direction, description, received, sharing: record?.sharing, previous: record?.previous, error: record?.error };
}

export function DeviceReceipt({ model, file, peer, confirmed, ready }: {
    model: AppModel; file: FileModel; peer: Receipt; confirmed: boolean; ready: boolean;
}) {
    const sync = runtime(model);
    const status = sync.status(file, peer);
    const message = peer.removed ? t('Sync stopped on the other device') : peer.paused ? t('Paused') : peer.pending ? t('Review changes in the vault') :
        !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
        confirmed ? t('Current version confirmed') :
        status === 'failed' ? t('Connection interrupted') :
        status === 'syncing' ? t('Syncing…') : t('Waiting for the other device');
    const date = peer.confirmed ? new Date(peer.confirmed) : undefined;
    const last = date && t('Last confirmed {}', date.toLocaleString());
    return <>
        <small class="muted">{message}</small>
        {status === 'failed' && ready && !peer.pending && <button type="button" class="link"
            onClick={() => sync.retryFailed(file, peer)}>{t('Retry connection')}</button>}
        {date && Number.isFinite(date.getTime()) && <time class="muted" title={last} aria-label={last} dateTime={date.toISOString()}>
            {date.toDateString() === new Date().toDateString()
                ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
        </time>}
    </>;
}

function VaultStatus({ model, file }: { model: AppModel; file: FileModel }) {
    const { selected, confirmed, review, ready, error, waiting, direction, description, received } = useVaultReport(model, file);
    if (error) return <small role="status">{t('Could not update sync data. Check browser storage and try again.')}</small>;
    const badge = direction ? <span class="vault-share" data-direction={received ? 'in' : 'out'} title={description}>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 13 13 3M4 3h9v9" />
        </svg>
        {direction}
    </span> : null;
    if (!selected.length) return badge;
    const status = review ? 'review' : confirmed.length === selected.length ? 'confirmed' : 'waiting';
    return <>{badge}<details class="vault-p2p" data-status={status}>
        <summary>
            <Icon name={review ? 'exclamation-triangle' : 'sync-alt'} size={15} />
            <span role="status">{review ? t('P2P · Review changes') :
                waiting ? t('P2P · Waiting for device') : t('P2P · {} of {} confirmed', String(confirmed.length), String(selected.length))}</span>
        </summary>
        <div>
            {selected.map(peer => <div key={peer.key}>
                <Icon name={peer.pending ? 'exclamation-triangle' : confirmed.includes(peer) ? 'check' : 'clock'} size={14} />
                <strong>{deviceName(peer)}</strong>
                <DeviceReceipt model={model} file={file} peer={peer} confirmed={confirmed.includes(peer)} ready={ready} />
            </div>)}
            <PauseVaultSync model={model} file={file} />
        </div>
    </details></>;
}

export function VaultDeviceStatus({ model, file }: { model: AppModel; file: FileModel }) {
    return eligible(model, file) ? <VaultStatus model={model} file={file} /> : null;
}
