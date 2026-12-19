import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { download } from './download';
import { invitationImage } from '@keewebx/p2p/qr';
import { type PairFailure, parseInvitation } from '@keewebx/p2p/pairing';
import { invitationFileAccept } from 'app/database-file-accept';
import { readCamera } from './camera';
import { readInvitation } from './invitation';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { t } from 'app/i18n';
import { runtime } from './runtime';
import { Icon } from 'ui-kit/mark';
import type { Device } from './store';
import { memberNameLimit } from './member-state';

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
    if (reason === 'invitation' || error instanceof SyntaxError) return t('Use the pairing code or invitation file from KeeWebX Mesh.');
    return t('Could not open the photo. Try a JPEG, PNG or the invitation file.');
}

type Props = { model: AppModel; onPaired(device: Device): void };

export function Pairing({ additional, model, onPaired }: Props & { additional: boolean }) {
    const [adding, setAdding] = useState(false);
    if (!additional) return <PairingSession model={model} onPaired={onPaired} />;
    return <div class="device-sync__more">
        <button type="button" class="link" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            <Icon name={adding ? 'chevron' : 'plus'} />{t('Pair another device')}
        </button>
        {adding && <PairingSession model={model} onPaired={device => {
            setAdding(false);
            onPaired(device);
        }} />}
    </div>;
}

// Closing the panel unmounts this session and stops its camera and handshake.
function PairingSession({ model, onPaired }: Props) {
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
    const liveCamera = typeof navigator.mediaDevices?.getUserMedia === 'function' && !cameraUnavailable;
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
    useLayoutEffect(() => {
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
            <div class="device-sync__choices">
                <button type="button" class="pill" onClick={() => void start()}>
                    <Icon name="qrcode" size={24} />
                    <strong>{t('Invite device')}</strong>
                    <small>{t('Show QR code')}</small>
                </button>
                <button type="button" class="pill" onClick={() => {
                    if (liveCamera) void start('camera');
                    else (touch ? camera : picker).current?.click();
                }}>
                    <Icon name="camera" size={24} />
                    <strong>{t('Join network')}</strong>
                    <small>{t(liveCamera ? 'Scan QR code' : touch ? 'Take a QR photo' : 'Open invitation')}</small>
                </button>
            </div>
            <small class="muted">{t('Pairing alone shares no vaults. Only pair devices you trust.')}</small>
            <div class="device-sync__options">
                <button type="button" class="link" onClick={() => picker.current?.click()}>{t('Choose QR photo or file')}</button>
                <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={e => selected(e.currentTarget)} />
                <input ref={picker} type="file" hidden accept={invitationFileAccept(navigator)} onChange={e => selected(e.currentTarget)} />
                <details open>
                    <summary>{t('Other device name (optional)')}<Icon name="chevron" /></summary>
                    <input type="text" maxLength={memberNameLimit} autoComplete="off" placeholder={t('e.g. Work laptop')} aria-label={t('Other device name (optional)')} value={name}
                        onInput={e => setName(e.currentTarget.value)} />
                </details>
            </div>
        </>}
        <video ref={video} hidden={!scanning} muted playsInline disablePictureInPicture disableRemotePlayback />
        {busy && <>
            {scanning ? <p role="status">{t('Fit the entire code in the frame. Scanning stays on this device.')}</p> : reading ? <p role="status">{t('Reading invitation…')}</p> : code ? <>
                <p>{invite ? t('Check that both devices show the same code.') :
                    t('If the codes match, confirm on the other device.')}</p>
                <strong class="device-sync__code" role="status">{code.slice(0, 5)} {code.slice(5)}</strong>
                {invite && (accepted ? <p role="status">{t('Pairing…')}</p> :
                    <button type="button" class="pill pill--tinted" onClick={() => {
                        setAccepted(true); void job.current?.accept?.();
                    }}>{t('Codes match. Pair devices')}</button>)}
            </> : invite ? <>
                {progress && <p role="status">{progress}</p>}
                <p>{t('Open KeeWebX Mesh on your other device and scan this code or use the invitation file. It expires in 10 minutes.')}</p>
                <img src={image} width="427" height="427" alt={t('Private pairing code')} />
                <button type="button" class="pill" onClick={() => download('invite.kwx-pair', invite)}>{t('Download invitation')}</button>
            </> : <p role="status">{progress || t('Connecting to the other device…')}</p>}
            <button type="button" class="pill" onClick={cancel}>{t('Cancel')}</button>
        </>}
        {error && <p role="alert">{error}</p>}
    </div>;
}
