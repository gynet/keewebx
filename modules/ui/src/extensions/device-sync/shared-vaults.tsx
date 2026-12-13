import { createContext } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { offerId, validName, type CatalogState, type Offer } from 'comp/device-sync/catalog';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from '../../i18n';
import { vaultDisplayName } from '../../vault-location';
import { openCatalog } from './discovery';
import { clean, eligible } from './host';
import { runtime } from './runtime';
import { state, type Device } from './store';
import { deviceName } from './vault-status';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
type View = CatalogState & { matches: Map<string, FileModel | null>; channel: Channel };
export interface ReceivedVault { name: string; bytes: ArrayBuffer }

export const ReceiveVault = createContext<((copy: ReceivedVault) => void) | undefined>(undefined);

export function SharedVaults({ model, device, initialOpen, receive }: {
    model: AppModel; device: Device; initialOpen: boolean; receive(copy: ReceivedVault): void;
}) {
    const sync = runtime(model);
    const [view, setView] = useState<View>();
    const [visible, setVisible] = useState<Set<string>>();
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const [browse, setBrowse] = useState(initialOpen);
    const awaitingList = useRef(false);
    const [revision, refresh] = useState(0);
    const opened = model.files.filter(file => eligible(model, file));
    const roots = opened.map(f => f.db.getDefaultGroup().uuid.id);
    const ambiguous = (file: FileModel) => {
        const root = file.db.getDefaultGroup().uuid.id;
        return roots.indexOf(root) !== roots.lastIndexOf(root);
    };
    const fileKey = JSON.stringify(opened.map(f => [f.id, f.name, f.db.getDefaultGroup().uuid.id, clean(model, f)]));
    const name = deviceName(device);
    const config = sync.config;
    const version = sync.catalogVersion(device.key);
    useLayoutEffect(() => {
        const update = () => refresh(n => n + 1);
        document.addEventListener('visibilitychange', update);
        window.addEventListener('online', update);
        window.addEventListener('offline', update);
        return () => {
            document.removeEventListener('visibilitychange', update);
            window.removeEventListener('online', update);
            window.removeEventListener('offline', update);
        };
    }, [sync]);
    useLayoutEffect(() => {
        let active = true, timer: number | undefined, channel: Channel | undefined;
        let deadline: number | undefined;
        const access = getSessionAccess(model), epoch = access.epoch;
        const current = () => active && sync.catalogVersion(device.key) === version &&
            sync.config === config && config.enabled && !document.hidden && navigator.onLine !== false && access.state === 'open' && access.isCurrent(epoch);
        setView(undefined);
        const retry = () => {
            if (!active) return;
            awaitingList.current = false;
            clearTimeout(deadline);
            setView(undefined);
            if (current() && !timer) timer = window.setTimeout(() => refresh(n => n + 1), 4000);
        };
        async function start() {
            const selected = new Set<string>();
            for (const file of opened) {
                const id = await offerId(device, file.db.getDefaultGroup().uuid.id);
                if ((await state(file.id)).visibleTo?.some(g => g.key === device.key && g.id === id)) selected.add(file.id);
            }
            if (!active) return;
            setVisible(selected);
            // Do not contact a device merely because it appears in the paired list.
            if (!current() || (!browse && !selected.size)) return;
            deadline = window.setTimeout(() => { channel?.stop(); retry(); }, 30000);
            awaitingList.current = true;
            channel = await openCatalog(model, sync.transport, config.network, device, {
                current,
                listing() { if (active) awaitingList.current = false; },
                changed(value, matches) {
                    clearTimeout(deadline);
                    if (current() && channel) setView({ ...value, matches, channel });
                },
                received(offer, bytes) {
                    if (current()) receive({ name: offer.name, bytes });
                },
                closed: retry
            });
            if (!current()) channel.stop();
        }
        void start().catch(() => { if (current()) setError(true); retry(); });
        return () => {
            active = false;
            awaitingList.current = false;
            clearTimeout(timer);
            clearTimeout(deadline);
            channel?.stop();
        };
    }, [device.key, device.secret, config, version, revision, fileKey, browse, model]);

    useLayoutEffect(() => {
        if (!view?.requested) return;
        // Tear down this particular session on timeout. A late file from that
        // session cannot satisfy a subsequent request for the same vault.
        const timer = window.setTimeout(() => refresh(n => n + 1), 90000);
        return () => clearTimeout(timer);
    }, [view?.requested]);

    async function run(action: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(false);
        try { await action(); }
        catch { setError(true); refresh(n => n + 1); }
        finally { setBusy(false); }
    }
    async function show(file: FileModel, checked: boolean) {
        await sync.discover(file, device, checked);
        if (!checked) return;
        // Restarting ICE mid-negotiation strands the other peer on the old offer.
        // Until list() starts, the same connection will read the committed grant.
        if (awaitingList.current) setVisible(previous => new Set(previous).add(file.id));
        else refresh(n => n + 1);
    }
    const incoming = view?.incoming;
    const answer = (offer: Offer, accept: boolean) => view && void run(() => view.channel.respond(offer, accept));
    return <div class="shared-vaults">
        {incoming && <div class="shared-vaults__request" role="status">
            <strong>{t('Send {} to {}?', incoming.name + '.kdbx', name)}</strong>
            <small>{t('Only the encrypted file is sent. Your password and key file stay here.')}</small>
            <div class="device-sync__actions">
                <button type="button" class="pill pill--primary" disabled={busy}
                    onClick={() => answer(incoming, true)}>{t('Send encrypted copy')}</button>
                <button type="button" class="pill" disabled={busy} onClick={() => answer(incoming, false)}>{t('Decline')}</button>
            </div>
        </div>}
        <details open={browse} onToggle={event => setBrowse(event.currentTarget.open)}>
            <summary><Icon name="folder" />{t('Shared vaults')} {visible?.size ? <span class="muted">({visible.size})</span> : null}</summary>
            {opened.length > 0 && <div>
                <strong>{t('Visible to {}', name)}</strong>
                <small class="muted">{t('Only vault names are shared. You approve each copy request.')}</small>
                {opened.map(file => <label class="cardlist__row" key={file.id}>
                    <span>{vaultDisplayName(model, file)}
                        {ambiguous(file) && <small>{t('Multiple local copies')}</small>}
                    </span>
                    <input type="checkbox" aria-label={t('Show {} to {}', vaultDisplayName(model, file), name)}
                        checked={!!visible?.has(file.id)}
                        disabled={busy || !visible || (!visible.has(file.id) &&
                            (ambiguous(file) || !clean(model, file) || !validName(file.name.replace(/\.kdbx$/i, ''))))}
                        onChange={event => {
                            const checked = event.currentTarget.checked;
                            event.currentTarget.checked = !checked;
                            void run(() => show(file, checked));
                        }} />
                </label>)}
            </div>}
            <div>
                <strong>{t('Shared by {}', name)}</strong>
                {!view?.ready ? <small class="muted">{t('Open Shared vaults on both devices and keep both pages visible.')}</small>
                    : !view.available.length && <small class="muted">{t('No vaults shared yet.')}</small>}
                {view?.available.map(offer => {
                    const existing = view.matches.get(offer.id);
                    const requested = view.requested === offer;
                    return <div key={offer.id} class="cardlist__row">
                        <span>{offer.name}</span>
                        {existing === null ? <small>{t('Multiple local copies')}</small> : existing ?
                            <small>{t('Already here. Manage sync below.')}</small> :
                            requested ? <>
                                <small role="status">{t('Waiting for approval…')}</small>
                                <button type="button" class="link" onClick={() => refresh(n => n + 1)}>{t('Cancel')}</button>
                            </> :
                            <button type="button" class="pill" disabled={busy || !!view.requested}
                                onClick={() => void run(() => view.channel.request(offer))}>
                                {t('Request copy')}
                            </button>}
                    </div>;
                })}
                {view?.declined && <small role="status">{t('Copy request declined.')}</small>}
            </div>
        </details>
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </div>;
}
