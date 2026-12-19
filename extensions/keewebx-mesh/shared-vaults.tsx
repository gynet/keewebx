import { vaultRoot } from 'app/vault-sync-host';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { offerId, ownerTag, validName, type Offer } from '@keewebx/sync/catalog';
import type { CatalogSession } from './headless-catalogs';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { openCatalog } from './discovery';
import { HistoryRepair } from './history-repair';
import { clean, eligible, ownsVault } from './host';
import { runtime } from './runtime';
import { state, type Device } from './store';
import { deviceName, shareMode, type ShareMode } from './vault-status';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
const retryMs = 4000;

export function SharedVaults({ model, device, initialOpen, receive, connected, offline, canShare }: {
    offline: boolean;
    canShare(file: FileModel, key: string): boolean;
    connected(key: string, ready: boolean): void;
    model: AppModel; device: Device; initialOpen: boolean; receive(copy: ReceivedVault): void;
}) {
    const sync = runtime(model);
    const headless = device.kind === 'headless';
    const [view, setView] = useState<CatalogSession>();
    useLayoutEffect(() => {
        if (!view?.ready) return;
        connected(device.key, true);
        return () => connected(device.key, false);
    }, [connected, device.key, view?.ready]);
    const [shared, setShared] = useState<Map<string, ShareMode>>();
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    // A saved node can be labeled or come online after this row mounts.
    // Follow the default until the user chooses to expand or collapse it.
    const [expanded, setBrowse] = useState<boolean>();
    const browse = expanded ?? initialOpen;
    const awaitingList = useRef(false);
    const [revision, refresh] = useState(0);
    const opened = model.files.filter(file => eligible(model, file));
    const owned = opened.filter(file => ownsVault(model, file));
    const roots = opened.map(f => vaultRoot(f));
    const ambiguous = (file: FileModel) => {
        const root = vaultRoot(file);
        return roots.indexOf(root) !== roots.lastIndexOf(root);
    };
    const fileKey = JSON.stringify(opened.map(f => [f.id, f.name, vaultRoot(f), ownsVault(model, f), clean(model, f)]));
    const name = deviceName(device);
    const config = sync.config;
    const version = sync.catalogVersion();
    useLayoutEffect(() => {
        const update = () => refresh(n => n + 1);
        document.addEventListener('visibilitychange', update);
        return () => document.removeEventListener('visibilitychange', update);
    }, [sync]);
    useLayoutEffect(() => {
        let active = true, timer: number | undefined, channel: Channel | undefined;
        let deadline: number | undefined;
        const access = getSessionAccess(model), epoch = access.epoch;
        const current = () => active && sync.catalogVersion() === version &&
            sync.config === config && config.enabled && !document.hidden && navigator.onLine !== false && access.state === 'open' && access.isCurrent(epoch);
        setView(undefined);
        function received({ id, name }: Offer, bytes: ArrayBuffer) {
            void ownerTag(device, id).then(owner => {
                if (current()) receive({ source: { id, owner }, name, bytes });
            }).catch(() => { if (current()) setError(true); });
        }
        const unsubscribe = headless ? sync.headless.observe(device, { changed: setView, received }) : undefined;
        const retry = () => {
            if (!active) return;
            awaitingList.current = false;
            clearTimeout(deadline);
            setView(undefined);
            if (current() && !timer) timer = window.setTimeout(() => refresh(n => n + 1), retryMs);
        };
        const restart = () => { channel?.stop(); retry(); };
        const expire = () => {
            // When only one side heard its peer, keep the other listening
            // through the first retry. Never extend the same attempt twice.
            if (current() && channel?.waitingForPeer) deadline = window.setTimeout(restart, 2 * retryMs);
            else restart();
        };
        async function start() {
            const selected = new Map<string, ShareMode>();
            for (const file of owned) {
                const id = await offerId(device, vaultRoot(file));
                const mode = shareMode(await state(file.id), device.key, id);
                if (mode) selected.set(file.id, mode);
            }
            if (!active) return;
            setShared(selected);
            if (headless) return;
            // Do not contact a device merely because it appears in the paired list.
            if (!current() || (!browse && !selected.size)) return;
            deadline = window.setTimeout(expire, 30000);
            awaitingList.current = true;
            channel = await openCatalog(model, sync.transport, config.network, device, {
                current,
                listing() { if (active) awaitingList.current = false; },
                changed(value, matches) {
                    clearTimeout(deadline);
                    if (current() && channel) setView({ ...value, matches, channel });
                },
                received,
                closed: retry
            });
            if (!current()) channel.stop();
        }
        void start().catch(() => { if (current()) setError(true); retry(); });
        return () => {
            active = false;
            unsubscribe?.();
            awaitingList.current = false;
            clearTimeout(timer);
            clearTimeout(deadline);
            channel?.stop();
        };
    }, [device.key, device.secret, config, version, revision, fileKey, browse, model, offline, headless]);

    function cancelRequest() {
        if (headless) sync.headless.restart(device.key);
        else refresh(n => n + 1);
    }
    useLayoutEffect(() => {
        if (!view?.requested) return;
        // Tear down this particular session on timeout. A late file from that
        // session cannot satisfy a subsequent request for the same vault.
        const timer = window.setTimeout(cancelRequest, 90000);
        return () => clearTimeout(timer);
    }, [view?.requested]);

    async function run(action: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(false);
        try { await action(); }
        catch { setError(true); refresh(n => n + 1); }
        finally { setBusy(false); }
    }
    async function share(file: FileModel, checked: boolean) {
        // Stop pending transfers immediately, before waiting for IndexedDB.
        if (!checked && !headless) view?.channel.stop();
        await sync.allowCopy(file, device, checked);
        if (!checked) return;
        // Restarting ICE mid-negotiation strands the other peer on the old offer.
        // Until list() starts, the same connection will read the committed grant.
        if (awaitingList.current) setShared(previous => new Map(previous).set(file.id, 'sync'));
        else refresh(n => n + 1);
    }
    // Older copies have no provenance. Suppress the reverse offer when
    // the peer already offers that root, but keep existing grants revocable.
    const shareable = owned.filter(file => shared?.has(file.id) ||
        (canShare(file, device.key) && !view?.available.some(offer => view.matches.get(offer.id) === file)));
    return <div class="shared-vaults">
        <details open={browse} onToggle={event => {
            if (event.currentTarget.open !== browse) setBrowse(event.currentTarget.open);
        }}>
            <summary><Icon name="folder" />{t('Shared vaults')} {shared?.size ? <span class="muted">({shared.size})</span> : null}</summary>
            {browse && <HistoryRepair model={model} peer={device.key} offline={offline} />}
            {shareable.length > 0 && <div>
                <strong>{t('Share with {}', name)}</strong>
                <small class="muted">{headless
                    ? t('Keep the vault unlocked and this tab visible while the node saves an encrypted copy.')
                    : t('Keep the vault unlocked and Mesh open. Unlock the encrypted copy on {} to start two-way sync.', name)}</small>
                {shareable.map(file => <label class="cardlist__row" key={file.id}>
                    <span>{vaultDisplayName(model, file)}
                        {ambiguous(file) && <small>{t('Multiple local copies')}</small>}
                        {shared?.get(file.id) === 'copy' && <small class="muted">{t('Copy only. Manage sync below.')}</small>}
                    </span>
                    <input type="checkbox" aria-label={t('Share {} with {}', vaultDisplayName(model, file), name)}
                        checked={!!shared?.has(file.id)}
                        disabled={busy || !shared || (!shared.has(file.id) &&
                            (offline || ambiguous(file) || !clean(model, file) || !validName(file.name.replace(/\.kdbx$/i, ''))))}
                        onChange={event => {
                            const checked = event.currentTarget.checked;
                            event.currentTarget.checked = !checked;
                            void run(() => share(file, checked));
                        }} />
                </label>)}
            </div>}
            {(!headless || !!view?.available.length) && <div>
                <strong>{t('Shared by {}', name)}</strong>
                {!view?.ready ? <small class="muted">{t('Open Shared vaults on both devices and keep both pages visible.')}</small>
                    : !view.available.length && <small class="muted">{t('No vaults shared yet.')}</small>}
                {view?.available.map(offer => {
                    const existing = view.matches.get(offer.id);
                    const stored = model.fileInfos.some(info => info.shareSource?.id === offer.id);
                    const requested = view.requested === offer;
                    return <div key={offer.id} class="cardlist__row">
                        <span>{offer.name}
                            {existing === undefined && !stored && <small class="muted">{t('Unlock this copy to start two-way sync.')}</small>}
                        </span>
                        {existing === null ? <small>{t('Multiple local copies')}</small> : existing ?
                            <small>{t('Already here. Manage sync below.')}</small> :
                            stored ? <small>{t('Saved in this browser. Unlock it from your vaults.')}</small> :
                            requested ? <>
                                <small role="status">{t('Opening shared vault…')}</small>
                                <button type="button" class="link" onClick={cancelRequest}>{t('Cancel')}</button>
                            </> :
                            <button type="button" class="pill" disabled={busy || !!view.requested}
                                onClick={() => void run(() => view.channel.request(offer))}>
                                {t('Open shared vault')}
                            </button>}
                    </div>;
                })}
                {view?.declined && <small role="status">{t('This vault is no longer available.')}</small>}
            </div>}
        </details>
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </div>;
}
