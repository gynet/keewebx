import { vaultDisplayName } from '../../vault-location';
import { download } from './download';
import { useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import qr from 'qrcode-generator';
import jsQR from 'jsqr';
import { useLinkedFileName } from '../../database-details';
import { linkedFilePermission, linkedFileStorage } from 'storage/linked-local-file';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { CoreExtension } from 'core-extensions/registry';
import { t } from '../../i18n';
import { allowed, canManageDevices, canPairDevice, clean, eligible } from './host';
import { runtime } from './runtime';
import { defaultNetwork, parseServices, serviceFields } from './services';
import { devices, Device, state } from './store';
import { Icon } from 'ui-kit/mark';
import { ReceiveVault, SharedVaults } from './shared-vaults';
import { deviceName, DeviceReceipt, useVaultReport } from './vault-status';
import './settings.css';

export const deviceSyncExtension = {
    id: 'core.device-sync', name: 'Device Sync', kind: 'sync'
} as const satisfies CoreExtension<'sync'>;

function invitationImage(invite: string) {
    if (!invite) return '';
    const image = qr(0, 'M');
    image.addData(invite);
    image.make();
    return image.createDataURL(6);
}
async function readInvite(file: File) {
    if (file.size <= 256) return file.text();
    if (file.size > 18 * 1024 * 1024 || !/^image\/(png|jpeg|webp|heif|heic)$/i.test(file.type)) throw Error('image');
    const img = new Image();
    img.src = URL.createObjectURL(file);
    try {
        await img.decode();
        const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const result = jsQR(pixels.data, pixels.width, pixels.height);
        if (!result) throw Error('qr');
        return result.data;
    } finally { URL.revokeObjectURL(img.src); }
}

type Props = { model: AppModel; file: FileModel };
function Pairing({ model, onPaired }: { model: AppModel; onPaired(device: Device): void }) {
    const sync = runtime(model);
    const [invite, setInvite] = useState('');
    const [code, setCode] = useState('');
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const [accepted, setAccepted] = useState(false);
    const [error, setError] = useState(false);
    const camera = useRef<HTMLInputElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const generation = useRef(0);
    const job = useRef<Awaited<ReturnType<typeof sync.request>>>();
    const image = useMemo(() => invitationImage(invite), [invite]);
    function cancel() {
        generation.current++;
        job.current?.stop();
        job.current = undefined;
        setInvite(''); setBusy(false); setCode(''); setAccepted(false);
    }
    useEffect(() => {
        const hide = () => { if (document.hidden) cancel(); };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(cancel);
        document.addEventListener('visibilitychange', hide);
        return () => { unsubscribe(); document.removeEventListener('visibilitychange', hide); cancel(); };
    }, [model, sync.config]);
    async function start(source?: File) {
        cancel();
        setBusy(true); setError(false);
        const attempt = generation.current;
        const current = () => attempt === generation.current;
        const failed = () => { if (current()) { cancel(); setError(true); } };
        try {
            const text = source ? await readInvite(source) : undefined;
            if (!current()) return;
            const result = await sync.request(text, name, {
                current, invite: setInvite, compare: setCode, failed, paired: device => {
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
        if (file) void start(file);
    }
    return <div class="device-sync__pair">
        {!busy && <>
            <small class="muted">{t('Only scan a code or open an invitation from your own device.')}</small>
            <label>{t('Other device name (optional)')}
                <input type="text" maxLength={50} value={name} onInput={e => setName(e.currentTarget.value)} />
            </label>
            <div class="device-sync__actions">
                <button type="button" class="pill pill--primary" onClick={() => void start()}>{t('Pair a device')}</button>
                {(navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches) && <button type="button" class="pill" onClick={() => camera.current?.click()}>{t('Take a QR photo')}</button>}
                <button type="button" class="pill" onClick={() => picker.current?.click()}>{t('Choose QR photo or file')}</button>
                <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={e => selected(e.currentTarget)} />
                <input ref={picker} type="file" hidden accept=".kwx-pair,image/*" onChange={e => selected(e.currentTarget)} />
            </div>
        </>}
        {busy && <>
            {code ? <>
                <p>{invite ? t('Check that both devices show the same code.') :
                    t('If the codes match, confirm on the other device.')}</p>
                <strong class="device-sync__code">{code.slice(0, 5)} {code.slice(5)}</strong>
                {invite && (accepted ? <p role="status">{t('Pairing…')}</p> :
                    <button type="button" class="pill pill--tinted" onClick={() => {
                        setAccepted(true); void job.current?.accept?.();
                    }}>{t('Codes match. Pair devices')}</button>)}
            </> : invite ? <>
                <p>{t('On the other device, open Device Sync and take a photo of this code or use the invitation file. The invitation expires in two minutes.')}</p>
                <img src={image} width="244" height="244" alt={t('Private pairing code')} />
                <button type="button" class="pill" onClick={() => download('invite.kwx-pair', invite)}>{t('Download invitation')}</button>
            </> : <p role="status">{t('Connecting to the other device…')}</p>}
            <button type="button" class="pill" onClick={cancel}>{t('Cancel')}</button>
        </>}
        {error && <p role="alert">{t('Pairing failed. Check your connection settings and try a new invitation.')}</p>}
    </div>;
}

function SyncVault({ model, file, list }: Props & { list: Device[] }) {
    const sync = runtime(model);
    const [error, setError] = useState(false);
    const report = useVaultReport(model, file);
    const { selected, synced, confirmed, ready } = report;
    const label = vaultDisplayName(model, file);
    return <section class="device-sync__vault" aria-label={label}>
        <h3><Icon name="browser" size={18} />{label}</h3>
        {!selected.length ? <small class="muted">{t('Browser storage · P2P off')}</small> :
            <small role="status">{t('{} selected · {} synced before · {} confirmed this version', String(selected.length), String(synced), String(confirmed.length))}</small>}
        {!ready && <p>{t('Save changes in browser storage before syncing.')}</p>}
        {list.map(device => {
            const peer = report.peers.find(p => p.key === device.key);
            return <label class="cardlist__row" key={device.key}>
                <span>{deviceName(device)}
                    {peer && <DeviceReceipt model={model} file={file} peer={peer}
                        confirmed={confirmed.includes(peer)} ready={ready} />}
                </span>
                <input type="checkbox" aria-label={t('Sync {} with {}', label, deviceName(device))}
                    disabled={(!peer || peer.paused) && (!clean(model, file) || !sync.config.enabled)}
                    checked={!!peer && !peer.paused} onChange={event => {
                        const enabled = event.currentTarget.checked;
                        event.currentTarget.checked = !!peer && !peer.paused;
                        setError(false);
                        void sync.share(file, device, enabled).catch(() => setError(true));
                    }} />
            </label>;
        })}
        {report.previous && <button type="button" class="link" onClick={() => {
            void state(file.id).then(record => {
                if (record.previous && eligible(model, file)) download(label + '-previous.kdbx', record.previous);
                else setError(true);
            }).catch(() => setError(true));
        }}>{t('Download previous encrypted copy')}</button>}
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
        <p class="muted">{t('Keep both pages visible. You can pair devices now and unlock vaults later to share or sync them.')}</p>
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
        {!enabled && list.length > 0 && <small class="muted">{t('P2P sync is paused. Your pairings are saved.')}</small>}
        {canPair && list.length > 0 && <section class="device-sync__devices">
            <h3>{t('Paired devices')}{canManage && ' (' + list.length + ')'}</h3>
            {list.map(device => <div key={device.key} class="device-sync__peer">
                <div class="cardlist__row">
                    <strong><Icon name="user-lock" />{deviceName(device)}</strong>
                    <button type="button" class="link" onClick={() => {
                        if (confirm(t('Unpair {}? Sharing and sync stop for all vaults. Both devices keep their copies.', deviceName(device)))) {
                            void sync.revoke(device).then(() => {
                                if (paired?.key === device.key) setPaired(undefined);
                            }).catch(() => setError(true));
                        }
                    }}>{t('Remove device')}</button>
                </div>
                {receive && enabled && <SharedVaults model={model} device={device}
                    initialOpen={device.key === paired?.key || (!files.length && list.length === 1)} receive={receive} />}
            </div>)}
        </section>}
        {pairing && (list.length ?
            <details key="pair" class="device-sync__more"><summary>{t('Pair another device')}<Icon name="chevron" /></summary>{pairing}</details> : pairing)}
        {list.length > 0 && files.some(file => !file.storage) &&
            <div class="device-sync__heading">
                <h3>{t('Keep in sync')}</h3>
                <small class="muted">{t('Select the same vault on both devices. New vaults stay private until you select them.')}</small>
            </div>}
        {canPair && !canManage && <small class="muted">{t('Unlock a vault to share it or manage previously paired devices.')}</small>}
        {!files.length && !canPair && <p>{t('Pairing is unavailable in this session.')}</p>}
        {files.map(file => file.storage ? <ExistingStorage key={file.id} model={model} file={file} onManageLocalFile={onManageLocalFile} /> : <SyncVault key={file.id} model={model} file={file} list={list} />)}
        <details key="network" class="device-sync__network">
            <summary>{t('How devices connect')}<Icon name="chevron" /></summary>
            <p><strong>{t('Relays and STUN servers never receive your vault or master password.')}</strong></p>
            <small class="muted">{t('Relays exchange encrypted connection details. STUN helps devices connect directly. Both can see connection metadata.')}</small>
            <p>{t('Devices need at least one Nostr relay in common. Leave STUN blank for local networks. A direct connection may not work on every network.')}</p>
            <label>{t('Device discovery relays (wss://)')}<textarea rows={2} value={fields.relays}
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
        {draft && enabled && <small role="status">{t('Save your changes to use these settings for sync.')}</small>}
        {error && <p role="alert">{t('Check the server addresses and browser storage.')}</p>}
    </div>;
}
