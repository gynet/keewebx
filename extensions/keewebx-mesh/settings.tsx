import { vaultDisplayName } from 'app/vault-location';
import { download } from './download';
import { useContext, useEffect, useState } from 'preact/hooks';
import { Pairing } from './pairing';
import { NetworkDiagnostics } from './network-diagnostics';
import { ConflictHistory } from './conflict-history';
import { LocalVersionHistory } from './local-version-history';
import { HistoryCatalog } from './history-catalog';
import { ConnectionStatus, TurnSettings } from './turn-settings';
import { useLinkedFileName } from 'app/database-details';
import { linkedFilePermission, linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { ReceiveVault } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { allowed, canManageDevices, canPairDevice, clean, eligible, recoveryGuard } from './host';
import { runtime } from './runtime';
import { defaultNetwork, parseServices, serviceFields } from './services';
import { devices, Device, state } from './store';
import { Icon } from 'ui-kit/mark';
import { Members, ThisDevice } from './members';
import { DeviceCatalog, useListings, VaultOffers, VaultSharing, type Listings } from './shared-vaults';
import { selfName } from './device-name';
import { deviceName, DeviceReceipt, NodeBackups, useStorageTargets, useVaultReport } from './vault-status';
import { PauseVaultSync } from './vault-sync-method';
import type { StorageTarget } from './revisions/destinations';
import './settings.css';
import './pairing.css';

type Props = { model: AppModel; file: FileModel };

function StorageStatus({ model, file, report }: Props & { report: ReturnType<typeof useVaultReport> }) {
    return <>
        {report.queued !== undefined && <small role="status">
            {t('Queued uploads · {}', String(report.queued))}
        </small>}
        {report.storage && <small role="status">
            {t('Storage receipts for this version · {} of {}', String(report.storage.confirmed), String(report.storage.total))}
        </small>}
        {report.hasStorage && <PauseVaultSync model={model} file={file} />}
    </>;
}

function LinkedQueue({ model, file }: Props) {
    const report = useVaultReport(model, file);
    return <>
        <StorageStatus model={model} file={file} report={report} />
        {report.error && <p role="alert">{report.error}</p>}
    </>;
}

function SyncVault({ model, file, list, offline, register, listings, canShare }: Props & {
    listings: Listings; canShare: ReturnType<typeof useStorageTargets>['canShare'];
    list: Device[]; offline: boolean; register: ReturnType<typeof useStorageTargets>['register'];
}) {
    const sync = runtime(model);
    const [error, setError] = useState(false);
    const [updating, setUpdating] = useState(false);
    const report = useVaultReport(model, file, register);
    const { selected, synced, confirmed, ready, sharing } = report;
    const label = vaultDisplayName(model, file);
    const targets = list.flatMap(device => {
        const target = sharing?.targets?.get(device.key);
        return target ? [{ device, target }] : [];
    });
    async function changeTarget(device: Device, target: StorageTarget) {
        if (updating) return;
        if (target.selected && !confirm(t('Stop sending new versions of {} to {}?', label, deviceName(device)) + '\n\n' +
            t('This cancels pending uploads and clears local receipts for this destination. Saved copies and history are kept.'))) return;
        setUpdating(true);
        setError(false);
        try { await sync.changeStorageTarget(file, device, target); }
        catch { setError(true); }
        finally { setUpdating(false); }
    }
    async function downloadPrevious() {
        try {
            const access = getSessionAccess(model), epoch = access.epoch;
            const current = recoveryGuard(model, file, () => access.assertOpen(epoch));
            const record = await state(file.id);
            current();
            if (!record.previous) throw Error('missing previous copy');
            download(label + '-previous.kdbx', record.previous);
        } catch { setError(true); }
    }
    const links = sharing && list.map(device => {
        const peer = report.peers.find(p => p.key === device.key);
        const checked = !!peer && selected.includes(peer);
        if (device.kind === 'headless' && !checked) return null;
        if (sharing.targets?.has(device.key) && !checked) return null;
        if (report.received && sharing.source !== device.key && !checked) return null;
        const linked = checked && sharing.linked.has(device.key);
        const status = peer && report.states.get(peer);
        const Row = linked || status === 'failed' ? 'div' : 'label';
        return <Row class="cardlist__row" key={device.key}>
            <span>{deviceName(device)}
                {peer && <DeviceReceipt model={model} file={file} peer={peer} status={status}
                    lastVersion={report.lastVersion.get(peer)} confirmed={confirmed.includes(peer)} ready={ready} />}
                {linked && sync.config.enabled && <small class="muted">{t('To stop sharing, clear this device under Manage sharing.')}</small>}
            </span>
            {!linked && <input type="checkbox" aria-label={t('Sync {} with {}', label, deviceName(device))}
                disabled={!checked && (offline || !clean(model, file) || !sync.config.enabled)}
                checked={checked} onChange={event => {
                    const enabled = event.currentTarget.checked;
                    event.currentTarget.checked = checked;
                    setError(false);
                    void sync.share(file, device, enabled).catch(() => setError(true));
                }} />}
        </Row>;
    }).filter(Boolean);
    const source = report.received && list.find(device => device.key === sharing?.source);
    const owner = report.received ? (source ? deviceName(source) : t('Unknown owner')) :
        selfName() + ' (' + t('This device') + ')';
    const here = listings.some(({ view }) => view?.available.some(offer => view.matches.get(offer.id) === file));
    return <section class="device-sync__vault" aria-label={label}
        data-share={report.direction ? report.received ? 'in' : 'out' : undefined}>
        <h3><Icon name={report.direction ? 'exchange-alt' : 'browser'} size={18} />{label}</h3>
        <small class="vault-owner">{t('Original owner · {}', owner)}</small>
        {here && <small class="muted">{t('Already here. Manage sync below.')}</small>}
        {report.description && !report.received && <small class="muted">{report.description}</small>}
        {report.current && sharing && !selected.length && !report.nodes.length && report.queued === undefined &&
            <small class="muted">{t('Browser storage · Mesh off')}</small>}
        {sharing && selected.length > 0 &&
            <small role="status">{t('{} selected · {} synced before · {} confirmed this version', String(selected.length), String(synced), String(confirmed.length))}</small>}
        <StorageStatus model={model} file={file} report={report} />
        <NodeBackups nodes={report.nodes} />
        {report.current && selected.length > 0 && <small class="muted">
            {t('Saved locally · Awaiting confirmation on {} · Review needed on {}',
                String(report.awaiting), String(report.reviewCount))}
        </small>}
        {report.current && report.review && <small class="muted">
            {report.branchCount === undefined ? t('Unmerged version count unavailable') :
                t('Distinct unmerged versions · {}', String(report.branchCount))}
        </small>}
        {!ready && !report.missing && <p>{t('Save changes in browser storage before syncing.')}</p>}
        {sync.config.enabled && <VaultSharing model={model} file={file} listings={listings}
            canShare={canShare} offline={offline} />}
        {links && links.length > 0 && <details class="vault-links" open={selected.length > 0}>
            <summary>{t('Link existing copies')}</summary>
            <small class="muted">{t('For copies added separately, turn on sync on both devices.')}</small>
            {links}
        </details>}
        {targets.length > 0 && <div class="device-sync__destinations" role="group" aria-label={t('Storage destinations')}>
            <strong>{t('Storage destinations')}</strong>
            <small class="muted">{t('Send new versions when you save. These devices do not send edits back.')}</small>
            {targets.map(({ device, target }) => <label class="cardlist__row" key={device.key}>
                <span>{deviceName(device)}</span>
                <input type="checkbox" aria-label={t('Send new versions of {} to {}', label, deviceName(device))}
                    disabled={updating || (!target.selected && (!report.current || !sync.config.enabled || !clean(model, file)))}
                    checked={!!target.selected} onChange={event => {
                        event.currentTarget.checked = !!target.selected;
                        void changeTarget(device, target);
                    }} />
            </label>)}
        </div>}
        {report.previous && <button type="button" class="link" onClick={() => void downloadPrevious()}>
            {t('Download previous encrypted copy')}
        </button>}
        {!report.missing && !file.created && <LocalVersionHistory model={model} file={file} />}
        {!report.missing && <ConflictHistory model={model} file={file} revision={sync.receiptVersion(file)} />}
        {(report.error || error) && <p role="alert">{report.error || t('Could not update sync data. Check browser storage and try again.')}</p>}
    </section>;
}

function ExistingStorage({ model, file, onManageLocalFile }: Props & { onManageLocalFile(): void }) {
    const name = useLinkedFileName(file);
    const label = vaultDisplayName(model, file);
    return <section class="device-sync__vault">
        <h3><Icon name={file.storage === 'webdav' ? 'cloud' : file.storage ? 'file-lock' : 'browser'} size={18} />{label}</h3>
        {file.storage === 'webdav' ? <p>{t('Sync method · WebDAV')}</p> : <>
            <p>{t('Linked local file')} · {name || t('Selected local KDBX file')}</p>
            {file.syncError === linkedFilePermission && <p role="status">{t('Allow file access')}</p>}
            <small class="muted">{t('Unlink this file to use Mesh. Your browser copy and the file on disk are kept.')}</small>
            <button type="button" class="link" onClick={onManageLocalFile}>{t('Manage linked file')}</button>
            <LinkedQueue model={model} file={file} />
        </>}
    </section>;
}

export function MeshSettings({ model, onManageLocalFile }: { model: AppModel; onManageLocalFile(): void }) {
    const sync = runtime(model);
    const receive = useContext(ReceiveVault);
    const canPair = canPairDevice(model);
    const canManage = canManageDevices(model);
    const [paired, setPaired] = useState<Device>();
    const [version, repaint] = useState(0);
    const [known, setList] = useState<Device[]>([]);
    const { register, canShare, selectedVaults } = useStorageTargets();
    const [offline, setOffline] = useState(navigator.onLine === false);
    useEffect(() => {
        const update = () => setOffline(navigator.onLine === false);
        window.addEventListener('online', update);
        window.addEventListener('offline', update);
        return () => {
            window.removeEventListener('online', update);
            window.removeEventListener('offline', update);
        };
    }, []);
    // Without an unlocked vault, expose only this screen's newly approved
    // device. Never populate the list from older pairings in a locked profile.
    const list = canManage ? known : paired && canPair ? [paired] : [];
    const { listings, publish, connected } = useListings(list);
    const [expanded, expand] = useState<boolean>();
    const browse = expanded ?? (list.length === 1 || !!paired);
    const latestPair = paired && list.find(device => device.key === paired.key);
    useEffect(() => {
        let active = true;
        if (canManage) void devices().then(value => {
            if (!active) return;
            setList(value);
            setPaired(previous => previous && value.some(d => d.key === previous.key) ? previous : undefined);
        }).catch(() => setError(true));
        return () => { active = false; };
    }, [model, version, canManage]);
    const [error, setError] = useState(false);
    const { enabled, network } = sync.config;
    const grant = sync.turn;
    const stopTurn = () => sync.directOnly();
    const [networkOpen, setNetworkOpen] = useState(false);
    const [draft, setDraft] = useState<ReturnType<typeof serviceFields>>();
    const fields = draft ?? serviceFields(network);
    useEffect(() => sync.subscribe(() => repaint(n => n + 1)), [sync]);
    function configure(on: boolean, apply = on) {
        try {
            // Enabling always uses the visible addresses. Pausing must work even with an invalid draft.
            sync.configure(on, apply ? parseServices(fields) : network);
            if (apply) setDraft(undefined);
            setError(false);
        } catch { setError(true); repaint(n => n + 1); }
    }
    const pairing = canPair && enabled && !draft && <Pairing additional={list.length > 0} model={model} onPaired={setPaired} />;
    const files = model.files.filter(file => file.active && !file.demo &&
        (eligible(model, file) || file.storage === 'webdav' || file.storage === linkedFileStorage));
    return <div class="device-sync">
        <div class="device-sync__network-header">
            <label class="device-sync__toggle">
                <span><Icon name="user-lock" size={20} />{t('Enable device sync')}</span>
                <span class="muted" aria-hidden="true">{t(enabled ? 'On' : 'Off')}</span>
                <input type="checkbox" checked={enabled} disabled={!enabled && !allowed(model)}
                    onChange={e => {
                        configure(e.currentTarget.checked);
                        e.currentTarget.checked = sync.config.enabled;
                    }} />
            </label>
            {!enabled && !list.length && <p class="muted">{t('Devices connect directly by default. Scan a QR code or import an invitation, then choose which vaults to sync.')}</p>}
        </div>
        {enabled && canPair && <ThisDevice model={model} />}
        {sync.temporaryPause && <p role="alert">{t('Sync is paused only in this tab. Browser storage is blocked, so sync may resume on reload.')}</p>}
        {!enabled && list.length > 0 && <small class="muted">{t('Sync is paused. Your pairings are saved.')}</small>}
        {enabled && <ConnectionStatus grant={grant} stop={stopTurn} />}
        {pairing}
        {latestPair && enabled &&
            <p class="device-sync__paired" role="status"><Icon name="check" size={18} />{t('Paired with {}', deviceName(latestPair))}</p>}
        {draft && enabled && <small role="status">{t('Save your changes to use these settings for sync.')}</small>}
        {error && <p role="alert">{t('Check the server addresses and browser storage.')}</p>}
        {canPair && list.length > 0 && <Members model={model} list={list} files={files} catalogs={connected}
            offline={offline} selectedVaults={selectedVaults}
            manage={canManage} failed={() => setError(true)}
            removed={device => setPaired(previous => previous?.key === device.key ? undefined : previous)} />}
        {enabled && canPair && receive && list.map(device =>
            <DeviceCatalog key={device.key} model={model} device={device} offline={offline} receive={receive}
                browse={browse && (expanded === true || list.length === 1 || device.key === paired?.key)}
                publish={publish} />)}
        {enabled && canManage && !draft && <HistoryCatalog model={model} devices={list} offline={offline} />}
        {list.length > 0 && files.some(file => !file.storage) &&
            <div class="device-sync__heading">
                <h3>{t('Vaults')}</h3>
            </div>}
        {canPair && !canManage && <small class="muted">{t('Unlock a vault to share it or manage previously paired devices.')}</small>}
        {!files.length && !canPair && <p>{t('Pairing is unavailable in this session.')}</p>}
        {enabled && receive && canPair && <VaultOffers model={model} listings={listings} browse={browse} toggle={expand} />}
        {files.map(file => file.storage ? <ExistingStorage key={file.id} model={model} file={file} onManageLocalFile={onManageLocalFile} /> :
            <SyncVault key={file.id} model={model} file={file} list={list} offline={offline} register={register}
                canShare={canShare} listings={listings} />)}
        <details key="network" class="device-sync__network" onToggle={e => setNetworkOpen(e.currentTarget.open)}>
            <summary>{t('Advanced settings')}<Icon name="chevron" /></summary>
            <p><strong>{t('Discovery relays and STUN servers never receive your vault or master password.')}</strong></p>
            <small class="muted">{t('Nostr relays exchange encrypted connection details. STUN helps devices connect directly. Both can see your IP address and connection times. A directly connected device may also see your IP address.')}</small>
            {networkOpen && enabled && canPair && !draft && <TurnSettings grant={grant} session={getSessionAccess(model)}
                allow={input => sync.allowTurn(input)} stop={stopTurn} />}
            <p>{t('Devices need at least one Nostr relay in common. Leave STUN blank for local networks. A direct connection may not work on every network.')}</p>
            <label>{t('Device discovery relays (wss://)')}<textarea rows={3} value={fields.relays}
                onInput={e => setDraft({ ...fields, relays: e.currentTarget.value })} /></label>
            <label>{t('STUN servers (stun:)')}<textarea rows={2} value={fields.stun}
                onInput={e => setDraft({ ...fields, stun: e.currentTarget.value })} /></label>
            <div class="device-sync__actions">
                <button type="button" class="pill" disabled={!draft} onClick={() => configure(enabled, true)}>
                    {t('Save connection settings')}
                </button>
                <button type="button" class="link" onClick={() => {
                    setDraft(serviceFields(defaultNetwork()));
                    setError(false);
                }}>{t('Restore defaults')}</button>
            </div>
        </details>
        <NetworkDiagnostics turnAllowed={!!grant} />
    </div>;
}
