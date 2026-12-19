import { vaultRoot } from 'app/vault-sync-host';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { offerId, ownerTag, validName, type Offer } from '@keewebx/sync/catalog';
import type { CatalogSession } from './headless-catalogs';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { openCatalog } from './discovery';
import { clean, eligible, ownsVault } from './host';
import { runtime } from './runtime';
import { state, type Device } from './store';
import { deviceName, shareMode, type ShareMode } from './vault-status';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
const retryMs = 4000;

interface DeviceListing {
    device: Device;
    view?: CatalogSession;
    shared?: Map<string, ShareMode>;
    busy: boolean;
    error: boolean;
    share(file: FileModel, checked: boolean): void;
    request(offer: Offer): void;
    cancel(): void;
}

type Publish = (key: string, listing?: DeviceListing) => void;
export type Listings = readonly DeviceListing[];

// One subscription per peer, irrespective of the number of vaults. The
// settings page can regroup listings without owning any of their sessions.
export function useListings(devices: Device[]) {
    const [byKey, setByKey] = useState(() => new Map<string, DeviceListing>());
    const publish = useCallback<Publish>((key, listing) => {
        setByKey(previous => {
            const next = new Map(previous);
            if (listing) next.set(key, listing);
            else next.delete(key);
            return next;
        });
    }, []);
    const listings = devices.flatMap(device => {
        const row = byKey.get(device.key);
        return row && row.device.secret === device.secret ? [{ ...row, device }] : [];
    });
    const connected = new Set(listings.filter(item => item.view?.ready).map(item => item.device.key));
    return { listings, publish, connected };
}

export function DeviceCatalog({ model, device, browse, receive, publish, offline }: {
    model: AppModel; device: Device; browse: boolean; offline: boolean; publish: Publish;
    receive(copy: ReceivedVault): void;
}) {
    const sync = runtime(model);
    const headless = device.kind === 'headless';
    const [view, setView] = useState<CatalogSession>();
    const [shared, setShared] = useState<Map<string, ShareMode>>();
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const awaitingList = useRef(false);
    const [revision, refresh] = useState(0);
    const opened = model.files.filter(file => eligible(model, file));
    const owned = opened.filter(file => ownsVault(model, file));
    const fileKey = JSON.stringify(opened.map(f => [f.id, f.name, vaultRoot(f), ownsVault(model, f), clean(model, f)]));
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
                current, named: name => sync.proposed(device, name, current),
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
    useLayoutEffect(() => {
        if (view?.ready && !headless) return sync.followNames(view.channel);
    }, [sync, view?.channel, view?.ready, headless]);

    useLayoutEffect(() => {
        publish(device.key, {
            device, view, shared, busy, error,
            share: (file, checked) => { void run(() => share(file, checked)); },
            request: offer => { if (view) void run(() => view.channel.request(offer)); },
            cancel: cancelRequest
        });
    }, [publish, device.key, device.secret, headless, shared, view, busy, error]);
    useLayoutEffect(() => () => publish(device.key), [publish, device.key]);
    return null;
}

export function VaultSharing({ model, file, listings, offline, canShare }: {
    model: AppModel; file: FileModel; listings: Listings; offline: boolean;
    canShare(file: FileModel, key: string): boolean;
}) {
    if (!ownsVault(model, file)) return null;
    // Preserve the ability to revoke a grant even if a duplicate, a pending
    // edit or a changed storage selection now prevents creating a new one.
    const choices = listings.filter(({ shared, device, view }) => shared?.has(file.id) ||
        (canShare(file, device.key) && !view?.available.some(offer => view.matches.get(offer.id) === file)));
    if (!choices.length) return null;
    const root = vaultRoot(file);
    const ambiguous = model.files.some(other => other !== file && eligible(model, other) && vaultRoot(other) === root);
    const blocked = offline || ambiguous || !clean(model, file) || !validName(file.name.replace(/\.kdbx$/i, ''));
    return <details class="vault-sharing">
        <summary><Icon name="folder" />{t('Manage sharing')}</summary>
        {ambiguous && <small>{t('Multiple local copies')}</small>}
        {choices.map(({ device, shared, busy, share }) => {
            const name = deviceName(device);
            const mode = shared?.get(file.id);
            return <label class="cardlist__row" key={device.key}>
                <span>{name}<small class="muted">{mode === 'copy' ? t('Copy only. Manage sync below.') :
                    device.kind === 'headless' ? t('Encrypted backup') : t('Two-way sync')}</small></span>
                <input type="checkbox" aria-label={t('Share {} with {}', vaultDisplayName(model, file), name)}
                    checked={!!mode} disabled={busy || !shared || (!mode && blocked)}
                    onChange={event => {
                        const checked = event.currentTarget.checked;
                        event.currentTarget.checked = !!mode;
                        share(file, checked);
                    }} />
            </label>;
        })}
    </details>;
}

export function VaultOffers({ model, listings, browse, toggle }: {
    model: AppModel; listings: Listings; browse: boolean; toggle(open: boolean): void;
}) {
    const offers = listings.flatMap(listing => {
        const { view } = listing;
        if (!view?.ready) return [];
        // An open local vault already has a row and a source label. Distinct
        // databases with the same display name must remain separate.
        return view.available.filter(offer => !view.matches.get(offer.id)).map(offer => ({ listing, view, offer }));
    });
    const ready = listings.some(item => item.device.kind !== 'headless' && item.view?.ready);
    const pending = listings.some(item => item.view?.requested);
    return <>
        {listings.some(item => item.error) &&
            <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
        {(offers.length > 0 || listings.some(item => item.device.kind !== 'headless')) &&
            <details class="vault-offers" open={browse} onToggle={event => {
                if (event.currentTarget.open !== browse) toggle(event.currentTarget.open);
            }}>
                <summary>{t('Available vaults')} {offers.length > 0 && <span>({offers.length})</span>}</summary>
                {!offers.length && <small class="muted">{ready ? t('No vaults shared yet.') :
                    t('Open Mesh on both devices and keep both pages visible.')}</small>}
                {offers.map(({ listing, view, offer }) => {
                    const stored = model.fileInfos.some(info => info.shareSource?.id === offer.id);
                    return <article key={offer.id} class="vault-offer">
                        <span><strong>{offer.name}</strong>
                            <small class="muted">{t('Original owner · {}', deviceName(listing.device))}</small>
                        </span>
                        {view.matches.get(offer.id) === null ? <small>{t('Multiple local copies')}</small> :
                            stored ? <small>{t('Saved in this browser. Unlock it from your vaults.')}</small> :
                            view.requested === offer ? <>
                                <small role="status">{t('Opening shared vault…')}</small>
                                <button type="button" class="link" onClick={listing.cancel}>{t('Cancel')}</button>
                            </> :
                            <button type="button" class="pill" disabled={listing.busy || pending}
                                onClick={() => listing.request(offer)}>{t('Open shared vault')}</button>}
                    </article>;
                })}
                {listings.some(item => item.view?.declined) && <small role="status">{t('This vault is no longer available.')}</small>}
            </details>}
    </>;
}
