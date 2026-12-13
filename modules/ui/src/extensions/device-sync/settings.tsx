import { vaultDisplayName } from '../../vault-location';
import { download } from './download';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import qr from 'qrcode-generator';
import jsQR from 'jsqr';
import { useLinkedFileName } from '../../database-details';
import { linkedFilePermission, linkedFileStorage } from 'storage/linked-local-file';
import { getSessionAccess } from 'comp/app/session-access';
import { hash } from 'comp/device-sync/identity';
import { newInvitation } from 'comp/device-sync/pairing';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { CoreExtension } from 'core-extensions/registry';
import { t } from '../../i18n';
import { allowed, clean, eligible } from './host';
import { runtime } from './runtime';
import { defaultNetwork, parseServices, serviceFields } from './services';
import { devices, Device, saved, state, VaultState } from './store';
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
function Pairing({ model }: { model: AppModel }) {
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
            const text = source ? await readInvite(source) : newInvitation();
            if (!current()) return;
            if (!source) setInvite(text);
            const result = await sync.request(text, name, {
                current, compare: setCode, failed, paired: () => { if (current()) { cancel(); setName(''); } }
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
            <small class="muted">{t('Pair once, then choose which vaults to sync.')}</small>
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
                <p>{t('Check that both devices show the same code.')}</p>
                <strong class="device-sync__code">{code.slice(0, 5)} {code.slice(5)}</strong>
                {accepted ? <p role="status">{t('Waiting for approval on the other device…')}</p> :
                    <button type="button" class="pill pill--tinted" onClick={() => {
                        setAccepted(true); void job.current?.accept();
                    }}>{t('Codes match. Pair devices')}</button>}
            </> : invite ? <>
                <p>{t('On the other device, open Device Sync and take a photo of this code or use the invitation file. The invitation expires in two minutes.')}</p>
                <img src={image} width="212" height="212" alt={t('Private pairing code')} />
                <button type="button" class="pill" onClick={() => download('invite.kwx-pair', invite)}>{t('Download invitation')}</button>
            </> : <p role="status">{t('Connecting to the other device…')}</p>}
            <button type="button" class="pill" onClick={cancel}>{t('Cancel')}</button>
        </>}
        {error && <p role="alert">{t('Pairing failed. Check the connection services and try a new invitation.')}</p>}
    </div>;
}

export function deviceName(device: Device) {
    return device.name || t('Device {}', device.key.slice(-6));
}

function SyncVault({ model, file, version, list }: Props & { version: number; list: Device[] }) {
    const sync = runtime(model);
    const [record, setRecord] = useState<VaultState>({ peers: [] });
    const [head, setHead] = useState('');
    const [error, setError] = useState(false);
    const ready = clean(model, file);
    useEffect(() => {
        let active = true;
        void state(file.id).then(async value => {
            const current = ready && value.peers.length ? await saved(file.id).then(hash) : '';
            if (active) { setHead(current); setRecord(value); }
        }).catch(() => { if (active) setError(true); });
        return () => { active = false; };
    }, [file, file.editSeq, ready, version]);
    const label = vaultDisplayName(model, file);
    const peers = record.peers.filter(peer => !peer.paused);
    const synced = peers.filter(p => p.confirmed).length;
    const confirmed = peers.filter(p => ready && head && p.head === head && !p.pending).length;
    return <section aria-label={label}>
        <h3>{label}</h3>
        {!peers.length ? <small class="muted">{t('Browser storage · P2P off')}</small> :
            <small role="status">{t('{} selected · {} synced before · {} confirmed this version', String(peers.length), String(synced), String(confirmed))}</small>}
        {!ready && <p>{t('Save changes in browser storage before syncing.')}</p>}
        {list.map(device => {
            const peer = record.peers.find(p => p.key === device.key);
            const status = peer && sync.status(file, peer);
            const message = !peer ? '' : peer.paused ? t('Paused') : peer.pending ? t('Review changes in the vault') :
                !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
                status === 'failed' ? t('Could not sync. Retrying…') : status === 'syncing' ? t('Syncing…') :
                peer.head === head ? t('Current version confirmed') : t('Waiting for the other device');
            return <label class="cardlist__row" key={device.key}>
                <span>{deviceName(device)}
                    {message && <small class="muted">{message}</small>}
                    {peer?.confirmed && <small class="muted">{t('Last confirmed {}', new Date(peer.confirmed).toLocaleString())}</small>}
                </span>
                <input type="checkbox" aria-label={t('Sync {} with {}', label, deviceName(device))}
                    disabled={(!peer || peer.paused) && (!ready || !sync.config.enabled)}
                    checked={!!peer && !peer.paused} onChange={event => {
                        const enabled = event.currentTarget.checked;
                        event.currentTarget.checked = !!peer && !peer.paused;
                        setError(false);
                        void sync.share(file, device, enabled).catch(() => setError(true));
                    }} />
            </label>;
        })}
        {record.previous && <button type="button" class="link" onClick={() => download(label + '-previous.kdbx', record.previous!)}>{t('Download previous encrypted copy')}</button>}
        {error && <p role="alert">{t('Could not update sync data. Check browser storage and try again.')}</p>}
    </section>;
}

function ExistingStorage({ model, file, onManageLocalFile }: Props & { onManageLocalFile(): void }) {
    const name = useLinkedFileName(file);
    const label = vaultDisplayName(model, file);
    return <section>
        <h3>{label}</h3>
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
    const [version, repaint] = useState(0);
    const [list, setList] = useState<Device[]>([]);
    useEffect(() => {
        let active = true;
        if (allowed(model)) void devices().then(value => { if (active) setList(value); }).catch(() => setError(true));
        return () => { active = false; };
    }, [model, version]);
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
    const files = model.files.filter(file => file.active && !file.demo &&
        (eligible(model, file) || file.storage === 'webdav' || file.storage === linkedFileStorage));
    return <div class="device-sync">
        <p>{t('Sync encrypted vaults directly between paired devices. Keep both pages unlocked and visible.')}</p>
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
        {!enabled && <small class="muted">{t('P2P sync is paused. Your pairings are saved.')}</small>}
        <details>
            <summary>{t('Connection services')}</summary>
            <small class="muted">{t('Relays exchange encrypted connection details. STUN helps devices connect directly. These services can see your IP address and connection time, but never receive your vault or master password.')}</small>
            <p>{t('Use at least one shared relay. Leave STUN blank for local networks. A direct connection may not work on every network.')}</p>
            <label>{t('Nostr relays (wss://)')}<textarea rows={2} value={fields.relays}
                onInput={e => setDraft({ ...fields, relays: e.currentTarget.value })} /></label>
            <label>{t('STUN servers (stun:)')}<textarea rows={2} value={fields.stun}
                onInput={e => setDraft({ ...fields, stun: e.currentTarget.value })} /></label>
            <div class="device-sync__actions">
                <button type="button" class="pill" disabled={!draft} onClick={() => configure(enabled, true)}>
                    {t('Save connection services')}
                </button>
                <button type="button" class="link" onClick={() => {
                    setDraft(serviceFields(defaultNetwork()));
                    setError(false);
                }}>{t('Restore defaults')}</button>
            </div>
        </details>
        {draft && enabled && <small role="status">{t('Sync uses your saved services until you save these changes.')}</small>}
        {error && <p role="alert">{t('Check the server addresses and browser storage.')}</p>}
        {list.length > 0 && <section>
            <h3>{t('Paired devices')} ({list.length})</h3>
            {list.map(device => <div class="cardlist__row" key={device.key}>
                <strong>{deviceName(device)}</strong>
                <button type="button" class="link" onClick={() => {
                    if (confirm(t('Remove this device from all vaults? Copies already sent remain on the other device.'))) {
                        void sync.revoke(device.key).catch(() => setError(true));
                    }
                }}>{t('Remove device')}</button>
            </div>)}
        </section>}
        {allowed(model) && enabled && !draft && model.files.hasOpenFiles() && (list.length ?
            <details><summary>{t('Pair another device')}</summary><Pairing model={model} /></details> : <Pairing model={model} />)}
        {list.length > 0 && files.some(file => !file.storage) &&
            <p>{t('Select the same vault on both devices. New vaults stay private until you select them.')}</p>}
        {!files.length && <p>{t('Open a writable vault in browser storage to pair devices.')}</p>}
        {files.map(file => file.storage ? <ExistingStorage key={file.id} model={model} file={file} onManageLocalFile={onManageLocalFile} /> : <SyncVault key={file.id} model={model} file={file} version={version} list={list} />)}
    </div>;
}
