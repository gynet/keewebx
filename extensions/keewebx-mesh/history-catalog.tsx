import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { invitationFileAccept } from 'app/database-file-accept';
import { t } from 'app/i18n';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { Icon } from 'ui-kit/mark';
import { invitationImage } from '@keewebx/p2p/qr';
import { catalogView, type CatalogView } from './catalog-view';
import { inviteEditor, type CatalogProgress } from './network/catalog-invitation';
import { download } from './download';
import { HistoryRepair } from './history-repair';
import { canManageDevices } from './host';
import { readInvitation } from './invitation';
import { parseNetworkInvitation } from './network/pair';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './vault-status';

interface Props {
    model: AppModel;
    offline: boolean;
    devices: readonly Device[];
}

export function HistoryCatalog(props: Props) {
    const [open, setOpen] = useState(false);
    return <details class="device-sync__catalog" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{t('Shared history catalog')}<Icon name="chevron" /></summary>
        {open && <CatalogPanel {...props} />}
    </details>;
}

function CatalogPanel({ model, offline, devices }: Props) {
    const sync = runtime(model);
    const [view, setView] = useState<CatalogView>();
    const [progress, show] = useState<CatalogProgress>();
    const [error, setError] = useState('');
    const [revision, reload] = useState(0);
    const running = useRef<AbortController | undefined>(undefined);
    const invite = progress?.kind === 'invite' ? progress.text : '';
    const image = useMemo(() => invitationImage(invite), [invite]);
    const picker = useRef<HTMLInputElement>(null);
    const pendingSelection = useRef<(() => void) | undefined>(undefined);
    const busy = sync.catalogBusy || offline;
    const label = (key: string) => deviceName(devices.find(device => device.key === key) ?? { key, name: '' });

    function cancel() {
        pendingSelection.current = undefined;
        running.current?.abort();
        running.current = undefined;
        show(undefined);
    }
    useLayoutEffect(() => {
        const visibility = () => {
            if (document.hidden) return cancel();
            const resume = pendingSelection.current;
            pendingSelection.current = undefined;
            reload(value => value + 1);
            resume?.();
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
    }, [model, sync.config, offline]);

    useEffect(() => {
        const controller = new AbortController();
        const current = () => {
            controller.signal.throwIfAborted();
            if (!canManageDevices(model)) throw Error('catalog unavailable');
        };
        setView(undefined);
        let timer: number | undefined;
        void catalogView(current).then(result => {
            current();
            setView(result);
            if (result.pending.length) {
                const expiry = Math.min(...result.pending.map(item => item.expiry));
                timer = window.setTimeout(() => reload(value => value + 1), Math.max(0, expiry - Date.now()));
            }
        }).catch(() => {
            if (!controller.signal.aborted) setError(t('Could not read the catalog. Reopen this panel to try again.'));
        });
        return () => { controller.abort(); clearTimeout(timer); };
    }, [model, revision, offline]);

    async function run(action: (signal: AbortSignal) => Promise<void>) {
        if (running.current || sync.catalogBusy || offline || document.hidden) return;
        const job = running.current = new AbortController();
        setError('');
        show({ kind: 'connecting' });
        try {
            await action(job.signal);
        } catch {
            if (!job.signal.aborted) setError(t('Catalog setup was interrupted. Keep both pages visible and try again.'));
        } finally {
            if (running.current === job) {
                running.current = undefined;
                show(undefined);
                reload(value => value + 1);
            }
        }
    }
    function start(file?: File) {
        void run(async signal => {
            let invitation: string | undefined;
            if (file) {
                try {
                    invitation = await readInvitation(file, () => !signal.aborted);
                    signal.throwIfAborted();
                    parseNetworkInvitation(invitation);
                } catch {
                    if (!signal.aborted) setError(t('Choose a current invitation from Shared history catalog.'));
                    return;
                }
            }
            await sync.withCatalog(signal, session => inviteEditor(session, invitation, next => {
                if (!signal.aborted) show(next);
            }));
        });
    }
    if (progress) return <div class="device-sync__pair">
        {progress.kind === 'invite' ? <>
            <small>{t('Open Shared history catalog on the other device and choose the invitation file or a photo of this code. It expires in 10 minutes.')}</small>
            <img src={image} alt={t('Catalog invitation')} />
            <button type="button" class="pill" onClick={() => download('catalog.kwx-pair', progress.text)}>
                {t('Download catalog invitation')}
            </button>
        </> : progress.kind === 'compare' ? <>
            <p>{progress.accept ? t('Check that both devices show the same code.') : t('If the codes match, confirm on the other device.')}</p>
            <strong class="device-sync__code" role="status">{progress.code.slice(0, 5)} {progress.code.slice(5)}</strong>
            {progress.accept && <button type="button" class="pill pill--tinted" onClick={progress.accept}>
                {t('Codes match. Add editor')}
            </button>}
        </> : <p role="status">{t('Connecting to the other device…')}</p>}
        <button type="button" class="link" onClick={() => { cancel(); reload(value => value + 1); }}>{t('Cancel')}</button>
    </div>;

    const catalog = view?.catalog;
    return <div>
        {error && <p role="alert">{error}</p>}
        {!view && !error && <small>{t('Loading…')}</small>}
        {catalog && <p role="status">{t('Catalog editors · {}', String(catalog.editors.length))}</p>}
        {view && (view.pending.length ? <>
            <p>{t('Choose Finish setup on both devices to complete the invitation.')}</p>
            {view.pending.map(({ id, peer, expiry }) => <div class="device-sync__actions" key={id}>
                <span>{label(peer)} · {new Date(expiry).toLocaleTimeString()}</span>
                <button type="button" class="pill" disabled={busy}
                    onClick={() => void run(signal => sync.finishCatalog(id, signal))}>{t('Finish setup')}</button>
                <button type="button" class="link" disabled={busy} onClick={() => {
                    if (confirm(t('Discard the unfinished invitation for {}?', label(peer)))) {
                        void run(signal => sync.withCatalog(signal, session => session.discard(id)));
                    }
                }}>{t('Discard invitation')}</button>
            </div>)}
        </> : (!catalog || catalog.admin) && <>
            <small class="muted">{t('Editors can repair shared version history. Share each branch separately in Local version history.')}</small>
            {!catalog && <p>{t('This browser can belong to one catalog. If you already have one, join it with an invitation.')}</p>}
            <div class="device-sync__actions">
                <button type="button" class="pill" disabled={busy} onClick={() => start()}>
                    {catalog ? t('Invite editor') : t('Create catalog and invite')}
                </button>
                {!catalog && <>
                    <button type="button" class="link" disabled={busy} onClick={() => picker.current?.click()}>
                        {t('Join with catalog invitation')}
                    </button>
                    <input ref={picker} type="file" hidden accept={invitationFileAccept(navigator)} onChange={e => {
                        const file = e.currentTarget.files?.[0];
                        e.currentTarget.value = '';
                        if (!file) return;
                        // A mobile picker may return before the page is visible again.
                        if (document.hidden) pendingSelection.current = () => start(file);
                        else start(file);
                    }} />
                </>}
            </div>
        </>)}
        {catalog?.editors.filter(key => key !== catalog.local).map(peer =>
            <div key={peer}>
                <strong>{label(peer)}</strong>
                <HistoryRepair model={model} peer={peer} offline={offline} />
            </div>)}
    </div>;
}
