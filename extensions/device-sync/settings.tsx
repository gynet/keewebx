import { vaultDisplayName } from 'app/vault-location';
import { download } from './download';
import { useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { invitationImage } from '@keewebx/p2p/qr';
import { type PairFailure, parseInvitation } from '@keewebx/p2p/pairing';
import { invitationFileAccept } from 'app/database-file-accept';
import { readCamera } from './camera';
import { NetworkDiagnostics } from './network-diagnostics';
import { ConflictHistory } from './conflict-history';
import { ConnectionStatus, TurnSettings } from './turn-settings';
import { readInvitation } from './invitation';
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
import { SharedVaults } from './shared-vaults';
import { deviceName, DeviceReceipt, useVaultReport } from './vault-status';
import './settings.css';

function pairingError(reason?: PairFailure, turnAllowed = false) {
    if (reason === 'expired') return t('This invitation is outside its 10-minute window. Check both device clocks and create a new code.');
    if (reason === 'relay') return t('Could not reach any discovery relay. Check your connection and the relay addresses on both devices, then create a new invitation.');
    if (reason === 'handshake') return t('The secure handshake failed. Create a new invitation and compare the codes again.');
    if (reason === 'interrupted') return t('Pairing was interrupted. Keep both pages visible and try again.');
    if (turnAllowed && reason === 'timeout') return t('No device answered. Check that both devices use a common discovery relay and the same TURN type and URL.');
    if (turnAllowed && reason === 'peer') return t('Device found, but the connection failed. Check the temporary TURN credentials and network settings on both devices.');
    if (reason === 'peer') return t('The devices found each other but could not connect directly. Try the same Wi-Fi network or open Advanced settings on both devices.');
    if (reason === 'timeout') return t('Pairing timed out. Keep both pages visible, check that both devices use a common relay and try a new invitation.');
    return t('Pairing failed. Check your connection settings and try a new invitation.');
}
function inviteError(error: unknown) {
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'camera') return t('Camera unavailable. Take a QR photo or choose the invitation file.');
    if (reason === 'qr') return t('No QR code found. Center the code, move closer and keep all four corners in the photo.');
    if (reason === 'size') return t('Choose a photo smaller than 18 MB or use the invitation file.');
    if (reason === 'expired') return pairingError(reason);
    if (reason === 'invitation' || error instanceof SyntaxError) return t('Use the pairing code or invitation file from Device Sync.');
    return t('Could not open the photo. Try a JPEG, PNG or the invitation file.');
}

type Props = { model: AppModel; file: FileModel };
function Pairing({ model, onPaired }: { model: AppModel; onPaired(device: Device): void }) {
    const sync = runtime(model);
    const [invite, setInvite] = useState('');
    const [code, setCode] = useState('');
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const [phase, setPhase] = useState<'discovery' | 'retry' | 'direct'>('discovery');
    const progress = phase === 'direct' ? t(sync.turn ? 'Device found. Connecting…' : 'Device found. Connecting directly…') :
        phase === 'retry' ? t('Retrying the connection… Keep both pages visible.') : '';
    const [accepted, setAccepted] = useState(false);
    const [error, setError] = useState('');
    const [reading, setReading] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [cameraUnavailable, setCameraUnavailable] = useState(false);
    const video = useRef<HTMLVideoElement>(null);
    const scan = useRef<AbortController>(undefined);
    const touch = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
    const pending = useRef<() => void>(undefined);
    const camera = useRef<HTMLInputElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const generation = useRef(0);
    const job = useRef<Awaited<ReturnType<typeof sync.request>>>(undefined);
    const image = useMemo(() => invitationImage(invite), [invite]);
    function cancel() {
        generation.current++;
        pending.current = undefined;
        scan.current?.abort();
        scan.current = undefined;
        setScanning(false);
        setReading(false);
        job.current?.stop();
        job.current = undefined;
        setInvite(''); setBusy(false); setCode(''); setAccepted(false); setPhase('discovery');
    }
    useEffect(() => {
        const visibility = () => {
            if (document.hidden) cancel();
            else pending.current?.();
        };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(cancel);
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('pagehide', cancel);
        return () => {
            unsubscribe();
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('pagehide', cancel);
            cancel();
        };
    }, [model, sync.config, sync.turn]);
    async function start(source?: File | 'camera') {
        cancel();
        setBusy(true); setError('');
        const attempt = generation.current;
        const current = () => attempt === generation.current;
        const failed = (reason?: PairFailure) => {
            if (!current()) return;
            cancel();
            setError(pairingError(reason, !!sync.turn));
        };
        let text: string | undefined;
        if (source) {
            try {
                if (source === 'camera') {
                    setScanning(true);
                    scan.current = new AbortController();
                    try {
                        text = await readCamera(video.current!, scan.current.signal);
                    } catch (reason) {
                        if (!current() || (reason instanceof Error && reason.message === 'qr')) throw reason;
                        setCameraUnavailable(true);
                        throw Error('camera');
                    }
                } else {
                    setReading(true);
                    text = await readInvitation(source, current);
                }
                if (!current()) return;
                parseInvitation(text);
                setScanning(false);
                setReading(false);
            } catch (error) {
                if (current()) { cancel(); setError(inviteError(error)); }
                return;
            }
        }
        try {
            const result = await sync.request(text, name, {
                current, failed,
                invite(text) { if (current()) setInvite(text); },
                retrying() { if (current()) setPhase('retry'); },
                negotiating() { if (current()) setPhase('direct'); },
                compare(code) { if (current()) setCode(code); },
                paired: device => {
                    if (current()) { cancel(); setName(''); onPaired(device); }
                }
            });
            if (!current()) result.stop();
            else job.current = result;
        } catch { failed(); }
    }
    function selected(input: HTMLInputElement) {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        // A native camera picker can return a file before the page is visible.
        // Only resume this selection. Hiding an active handshake still cancels it.
        if (document.hidden) pending.current = () => void start(file);
        else void start(file);
    }
    return <div class="device-sync__pair">
        {!busy && <>
            <small class="muted">{t('Pairing alone shares no vaults. Keep both pages visible and use only invitations from your own devices.')}</small>
            <label>{t('Other device name (optional)')}
                <input type="text" maxLength={50} value={name} onInput={e => setName(e.currentTarget.value)} />
            </label>
            <div class="device-sync__actions">
                <button type="button" class="pill pill--primary" onClick={() => void start()}>{t('Pair a device')}</button>
                {touch && (typeof navigator.mediaDevices?.getUserMedia === 'function' && !cameraUnavailable
                    ? <button type="button" class="pill" onClick={() => void start('camera')}>{t('Scan QR code')}</button>
                    : <button type="button" class="pill" onClick={() => camera.current?.click()}>{t('Take a QR photo')}</button>)}
                <button type="button" class="pill" onClick={() => picker.current?.click()}>{t('Choose QR photo or file')}</button>
                <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={e => selected(e.currentTarget)} />
                <input ref={picker} type="file" hidden accept={invitationFileAccept(navigator)} onChange={e => selected(e.currentTarget)} />
            </div>
        </>}
        <video ref={video} hidden={!scanning} muted playsInline disablePictureInPicture disableRemotePlayback />
        {busy && <>
            {scanning ? <p role="status">{t('Fit the entire code in the frame. Scanning stays on this device.')}</p> : reading ? <p role="status">{t('Reading invitation…')}</p> : code ? <>
                <p>{invite ? t('Check that both devices show the same code.') :
                    t('If the codes match, confirm on the other device.')}</p>
                <strong class="device-sync__code">{code.slice(0, 5)} {code.slice(5)}</strong>
                {invite && (accepted ? <p role="status">{t('Pairing…')}</p> :
                    <button type="button" class="pill pill--tinted" onClick={() => {
                        setAccepted(true); void job.current?.accept?.();
                    }}>{t('Codes match. Pair devices')}</button>)}
            </> : invite ? <>
                {progress && <p role="status">{progress}</p>}
                <p>{t('Open Device Sync on your other device and scan this code or use the invitation file. It expires in 10 minutes.')}</p>
                <img src={image} width="427" height="427" alt={t('Private pairing code')} />
                <button type="button" class="pill" onClick={() => download('invite.kwx-pair', invite)}>{t('Download invitation')}</button>
            </> : <p role="status">{progress || t('Connecting to the other device…')}</p>}
            <button type="button" class="pill" onClick={cancel}>{t('Cancel')}</button>
        </>}
        {error && <p role="alert">{error}</p>}
    </div>;
}

function SyncVault({ model, file, list }: Props & { list: Device[] }) {
    const sync = runtime(model);
    const [error, setError] = useState(false);
    const report = useVaultReport(model, file);
    const { selected, synced, confirmed, ready, sharing } = report;
    const label = vaultDisplayName(model, file);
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
    return <section class="device-sync__vault" aria-label={label}>
        <h3><Icon name="browser" size={18} />{label}</h3>
        {report.description && <small class="muted">{report.description}</small>}
        {sharing && (!selected.length ? <small class="muted">{t('Browser storage · P2P off')}</small> :
            <small role="status">{t('{} selected · {} synced before · {} confirmed this version', String(selected.length), String(synced), String(confirmed.length))}</small>)}
        {!ready && <p>{t('Save changes in browser storage before syncing.')}</p>}
        {sharing && list.map(device => {
            const peer = report.peers.find(p => p.key === device.key);
            const checked = !!peer && !peer.paused;
            if (report.received && sharing.source !== device.key && !checked) return null;
            const linked = checked && sharing.linked.has(device.key);
            const Row = linked || (peer && sync.status(file, peer) === 'failed') ? 'div' : 'label';
            return <Row class="cardlist__row" key={device.key}>
                <span>{deviceName(device)}
                    {peer && <DeviceReceipt model={model} file={file} peer={peer}
                        confirmed={confirmed.includes(peer)} ready={ready} />}
                    {linked && sync.config.enabled && <small class="muted">{t('To stop syncing, uncheck this vault under Shared vaults.')}</small>}
                </span>
                {!linked && <input type="checkbox" aria-label={t('Sync {} with {}', label, deviceName(device))}
                    disabled={!checked && (!clean(model, file) || !sync.config.enabled)}
                    checked={checked} onChange={event => {
                        const enabled = event.currentTarget.checked;
                        event.currentTarget.checked = checked;
                        setError(false);
                        void sync.share(file, device, enabled).catch(() => setError(true));
                    }} />}
            </Row>;
        })}
        {report.previous && <button type="button" class="link" onClick={() => void downloadPrevious()}>
            {t('Download previous encrypted copy')}
        </button>}
        <ConflictHistory model={model} file={file} revision={sync.receiptVersion(file)} />
        {(report.error || error) && <p role="alert">{t('Could not update sync data. Check browser storage and try again.')}</p>}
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
            <small class="muted">{t('Unlink to use P2P. Your browser copy and the file on disk are kept.')}</small>
            <button type="button" class="link" onClick={onManageLocalFile}>{t('Manage linked file')}</button>
        </>}
    </section>;
}

export function DeviceSyncSettings({ model, onManageLocalFile }: { model: AppModel; onManageLocalFile(): void }) {
    const sync = runtime(model);
    const receive = useContext(ReceiveVault);
    const canPair = canPairDevice(model);
    const canManage = canManageDevices(model);
    const [paired, setPaired] = useState<Device>();
    const [version, repaint] = useState(0);
    const [known, setList] = useState<Device[]>([]);
    // Without an unlocked vault, expose only this screen's newly approved
    // device. Never populate the list from older pairings in a locked profile.
    const list = canManage ? known : paired && canPair ? [paired] : [];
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
    const pairing = canPair && enabled && !draft && <Pairing model={model} onPaired={setPaired} />;
    const files = model.files.filter(file => file.active && !file.demo &&
        (eligible(model, file) || file.storage === 'webdav' || file.storage === linkedFileStorage));
    return <div class="device-sync">
        <p class="muted">{t('Devices connect directly by default and encrypt data in transit. You choose which vaults to sync.')}</p>
        <div class="cardlist">
            <label class="cardlist__row">
                <span>{t('Enable P2P sync')}</span>
                <input type="checkbox" checked={enabled} disabled={!enabled && !allowed(model)}
                    onChange={e => {
                        configure(e.currentTarget.checked);
                        e.currentTarget.checked = sync.config.enabled;
                    }} />
            </label>
        </div>
        {sync.temporaryPause && <p role="alert">{t('Sync is paused only in this tab. Browser storage is blocked, so sync may resume on reload.')}</p>}
        {!enabled && list.length > 0 && <small class="muted">{t('P2P sync is paused. Your pairings are saved.')}</small>}
        {enabled && <ConnectionStatus grant={grant} stop={stopTurn} />}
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
        {draft && enabled && <small role="status">{t('Save your changes to use these settings for sync.')}</small>}
        {error && <p role="alert">{t('Check the server addresses and browser storage.')}</p>}
        {canPair && list.length > 0 && <section class="device-sync__devices">
            <h3>{t('Paired devices')}{canManage && ' (' + list.length + ')'}</h3>
            {list.map(device => <div key={device.key} class="device-sync__peer">
                <div class="cardlist__row">
                    <strong><Icon name="user-lock" />{deviceName(device)}</strong>
                    {canManage && <button type="button" class="link" onClick={() => {
                        if (confirm(t('Unpair {}? Sharing and sync stop for all vaults. Both devices keep their copies.', deviceName(device)))) {
                            void sync.revoke(device).then(() => {
                                if (paired?.key === device.key) setPaired(undefined);
                            }).catch(() => setError(true));
                        }
                    }}>{t('Remove device')}</button>}
                </div>
                {receive && enabled && <SharedVaults model={model} device={device}
                    initialOpen={device.key === paired?.key || list.length === 1} receive={receive} />}
            </div>)}
        </section>}
        {pairing && (list.length ?
            <details key="pair" class="device-sync__more"><summary>{t('Pair another device')}<Icon name="chevron" /></summary>{pairing}</details> : pairing)}
        {list.length > 0 && files.some(file => !file.storage) &&
            <div class="device-sync__heading">
                <h3>{t('Keep in sync')}</h3>
                <small class="muted">{t('For copies added separately, turn on sync on both devices.')}</small>
            </div>}
        {canPair && !canManage && <small class="muted">{t('Unlock a vault to share it or manage previously paired devices.')}</small>}
        {!files.length && !canPair && <p>{t('Pairing is unavailable in this session.')}</p>}
        {files.map(file => file.storage ? <ExistingStorage key={file.id} model={model} file={file} onManageLocalFile={onManageLocalFile} /> : <SyncVault key={file.id} model={model} file={file} list={list} />)}
    </div>;
}
