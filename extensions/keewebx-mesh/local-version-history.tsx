import { useEffect, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { scope } from './enrollment';
import { clean, ownsVault, recoveryGuard } from './host';
import { LocalBranchDialog } from './local-branch-dialog';
import { HistoryPublication } from './history-publication';
import { download } from './download';
import { runtime } from './runtime';
import { cacheDb } from './store';
import { recoverStagedParents } from './network/repair';
import { watchReport } from './revisions/report-changes';
import { MissingFileError } from './revisions/transaction';
import { browserSnapshots, hasLocalVersions } from './revisions/snapshots';
import { inspectHistory, type BranchReview } from './revisions/branch-review';

type Summary = Awaited<ReturnType<typeof inspectHistory>> & { repairFailed?: boolean };
type Status = 'empty' | 'collapsed' | 'loading' | 'error' | Summary;
type CopyKind = 'branch' | 'pending';

function reviewLabel(kind: BranchReview['kind']) {
    switch (kind) {
        case 'merge': return t('Review branches');
        case 'advance': return t('Use newer version');
        case 'compare': return t('Compare merge results');
    }
}

function BranchList({ model, file, history, select }: {
    model: AppModel; file: FileModel; history: Summary; select?: (review: BranchReview) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const [lifetime] = useState(() => new AbortController());
    useEffect(() => () => lifetime.abort(), [lifetime]);
    async function save(id: string, kind: CopyKind) {
        if (busy) return;
        setBusy(true);
        setError(false);
        try {
            const current = recoveryGuard(model, file, () => lifetime.signal.throwIfAborted());
            const { vaultId } = history;
            const copy = await browserSnapshots(await cacheDb(), file.id, vaultId, current).read(vaultId, id);
            current();
            if (!copy) throw Error('missing version');
            const name = vaultDisplayName(model, file).replace(/[^\p{L}\p{N} _.-]/gu, '_');
            download(name + '-' + kind + '-' + id.slice(0, 12) + '.kdbx', copy.bytes);
        } catch { setError(true); }
        finally { setBusy(false); }
    }
    function downloadButton({ revisionId, timestamp }: Summary['heads'][number], kind: CopyKind) {
        const label = revisionId.slice(0, 12);
        const action = kind === 'branch' ? t('Download branch {}', label) :
            t('Download version {} (history incomplete)', label);
        return <button type="button" class="link" disabled={busy} onClick={() => void save(revisionId, kind)}>
            {action} · {new Date(timestamp).toLocaleString()}
        </button>;
    }
    return <>
        {history.heads.map(head => {
            const { revisionId } = head;
            const label = revisionId.slice(0, 12);
            const review = !history.review && history.choices.get(revisionId);
            return <div key={revisionId} class="device-sync__actions">
                {downloadButton(head, 'branch')}
                {revisionId === history.local && <small>{t('This device')}</small>}
                {select && review && <button type="button" class="pill" disabled={busy} onClick={() => select(review)}>
                    {review.kind === 'advance' ? t('Use branch {}', label) : t('Review branch {}', label)}
                </button>}
            </div>;
        })}
        {history.waiting.map(tip => <div key={tip.revisionId} class="device-sync__actions">
            {downloadButton(tip, 'pending')}
        </div>)}
        {error && <p role="alert">{t('Local version history is unavailable. Check browser storage and try again.')}</p>}
    </>;
}

export function LocalVersionHistory({ model, file }: { model: AppModel; file: FileModel }) {
    const access = getSessionAccess(model), epoch = access.epoch;
    const { id, db: database, editSeq, syncDate } = file;
    const sync = runtime(model);
    const canRecover = sync.config.enabled && clean(model, file);
    const ready = canRecover && ownsVault(model, file);
    const [review, setReview] = useState<BranchReview>();
    const [expanded, setExpanded] = useState(false);
    const [view, setView] = useState<{ database: FileModel['db']; epoch: number; status: Status }>();

    useEffect(() => {
        let active = true;
        const controller = new AbortController();
        let stop: (() => void) | undefined;
        const valid = () => active && file.db === database && file.id === id && access.isCurrent(epoch);
        const show = (status: Status) => {
            if (valid()) setView({ database, epoch, status });
        };
        async function start() {
            const current = recoveryGuard(model, file, () => {
                if (!valid()) throw Error('Local history request expired');
            });
            const [initial, vaultId] = await Promise.all([cacheDb(), scope(file)]);
            current();
            let reading = false, requested = false;
            async function read(): Promise<Status> {
                // The subscription uses the database name. Its original
                // connection may have closed since the preceding read.
                const db = await cacheDb();
                current();
                if (!expanded) return await hasLocalVersions(db, id, vaultId, current) ? 'collapsed' : 'empty';
                const opened = ready ? await sync.openedContentHash(file) : undefined;
                const inspect = () => inspectHistory(db, id, vaultId, current, opened);
                const history = await inspect();
                if (canRecover && history.pending) {
                    const local = { fileId: id, vaultId, current };
                    try {
                        const result = await recoverStagedParents(db, local, controller.signal);
                        if (result?.repaired) return inspect();
                    } catch {
                        current();
                        // Keep all readable branches available if an optional
                        // staged copy cannot be recovered from browser storage.
                        return { ...await inspect(), repairFailed: true };
                    }
                }
                return history.versions ? history : 'empty';
            }
            // Multiple ancestors can commit during one read. Discard an
            // outdated count and read once more, never scan in parallel.
            async function refresh() {
                requested = true;
                if (reading) return;
                reading = true;
                try {
                    if (expanded) show('loading');
                    while (requested && valid()) {
                        requested = false;
                        // The vault report owns the single missing-copy notice.
                        const next = await read().catch((error): Status =>
                            error instanceof MissingFileError ? 'empty' : 'error');
                        if (!requested) show(next);
                    }
                } finally { reading = false; }
            }
            // Expanded review actions also depend on the primary matching
            // the open editor. A local-only save can change just those bytes.
            stop = watchReport(initial, id, refresh, expanded ? 'review' : 'history');
            await refresh();
        }
        void start().catch(() => show('error'));
        return () => { active = false; controller.abort(); stop?.(); };
    }, [model, file, id, database, access, epoch, expanded, ready, canRecover, editSeq, syncDate, sync]);
    useEffect(() => setReview(undefined), [id, database, epoch, editSeq, ready]);

    if (!view || view.database !== database || view.epoch !== epoch || view.status === 'empty') return null;
    const { status } = view;
    return <><details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>{t('Local version history')}</summary>
        {expanded && (status === 'error' ?
            <p role="alert">{t('Local version history is unavailable. Check browser storage and try again.')}</p> :
            <div class="device-sync__history" role="status">
                {typeof status === 'string' ? t('Loading…') : <>
                    <small>{t('Saved versions · {}', String(status.versions))}</small>
                    <small>{t('Complete branches · {}', String(status.heads.length))}</small>
                    <small>{t('Versions waiting for ancestors · {}', String(status.pending))}</small>
                    {status.repairFailed && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
                    {status.matched && <small>{t('Both merge results will be included in the next saved version.')}</small>}
                    {ready && status.local && status.heads.some(row => row.revisionId === status.local) &&
                        <HistoryPublication model={model} file={file} vaultId={status.vaultId}
                            head={status.local} revisions={status.revisions} />}
                    {ready && status.review && <button type="button" class="pill" onClick={() => setReview(status.review)}>
                        {reviewLabel(status.review.kind)}
                    </button>}
                    {(status.heads.length > 0 || status.waiting.length > 0) &&
                        <BranchList model={model} file={file} history={status} select={ready ? setReview : undefined} />}
                </>}
            </div>)}
    </details>
    {review && ready && <LocalBranchDialog model={model} file={file} review={review} close={() => setReview(undefined)} />}
    </>;
}
