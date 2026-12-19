import { useEffect, useState } from 'preact/hooks';
import { check } from '@keewebx/crypto';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { download } from './download';
import { scope } from './enrollment';
import { recoveryGuard } from './host';
import type { ConflictCopy } from './revisions/conflict-copies';
import { watchReport } from './revisions/report-changes';
import { MissingFileError } from './revisions/transaction';
import { cacheDb, openConflictCopies } from './store';

interface History {
    entries: ConflictCopy[];
    vaultId: string;
    current(): void;
    valid(): boolean;
}

export function ConflictHistory({ model, file, revision }: { model: AppModel; file: FileModel; revision: string }) {
    const [history, setHistory] = useState<History>();
    // The parent is keyed by vault. Keep its disclosure state when a new
    // receipt temporarily invalidates the list, but never reuse stale entries.
    const [expanded, setExpanded] = useState(false);
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const access = getSessionAccess(model), epoch = access.epoch;
    const { id, db: database } = file;
    useEffect(() => {
        let active = true;
        let stop: (() => void) | undefined;
        const valid = () => active && access.isCurrent(epoch) && file.id === id && file.db === database;
        function failed(error: unknown) {
            if (!valid()) return;
            setHistory(undefined);
            // The vault report already explains a missing primary file.
            setError(!(error instanceof MissingFileError));
        }
        async function start() {
            const current = recoveryGuard(model, file, () => check(valid(), 'vault changed'));
            const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
            current();
            // A second commit can arrive while a previous list is being read.
            // Only the last requested view belongs to the current selection.
            let version = 0;
            async function refresh() {
                const request = ++version;
                try {
                    const copies = await openConflictCopies(id, vaultId, current);
                    const entries = await copies.list();
                    current();
                    if (request !== version) return;
                    setHistory({ entries: entries.sort((a, b) => b.saved - a.saved), vaultId, current, valid });
                    setError(false);
                } catch (error) { if (request === version) failed(error); }
            }
            stop = watchReport(db, id, refresh, 'conflicts');
            await refresh();
        }
        setBusy(false);
        setError(false);
        void start().catch(failed);
        return () => { active = false; stop?.(); };
    }, [model, file, id, database, access, epoch, revision]);

    async function act(copy: ConflictCopy, action: 'download' | 'remove') {
        if (!history?.valid() || busy) return;
        const { vaultId, current, valid } = history;
        try {
            current();
            setBusy(true);
            setError(false);
            // A version change may have closed the connection used to list the copies.
            const copies = await openConflictCopies(id, vaultId, current);
            current();
            if (action === 'download') {
                const bytes = await copies.read(copy);
                current();
                const name = vaultDisplayName(model, file).replace(/[^\p{L}\p{N} _.-]/gu, '_');
                download(name + '-conflict-' + copy.head.slice(0, 12) + '.kdbx', bytes);
            } else {
                const removeAllowed = () => check(model.settings.canRemoveLatest, 'removal disabled');
                removeAllowed();
                if (!confirm(t('Delete this encrypted conflict copy from this browser? Your open vault will not change.'))) return;
                // The commit notification reloads the full list, including
                // copies another tab may have added during confirmation.
                await copies.remove(copy, removeAllowed);
            }
        } catch { if (valid()) setError(true); }
        finally { if (valid()) setBusy(false); }
    }

    return <>
        {history?.valid() && !!history.entries.length && <details class="device-sync__copies"
            open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
            <summary>{t('Conflict copies ({})', String(history.entries.length))}</summary>
            <small class="muted">{t('These copies stay in this browser. Download them before removing this vault or changing its storage. Older copies may need a previous password or key file.')}</small>
            {history.entries.map(copy => <div class="device-sync__copy" key={copy.id}>
                <div>
                    <strong>{copy.source === 'local' ? t('This device') : t('Incoming copy')}</strong>
                    <small class="muted">{new Date(copy.saved).toLocaleString()} · {copy.head.slice(0, 8)}</small>
                </div>
                <div class="device-sync__actions">
                    <button type="button" class="link" disabled={busy}
                        onClick={() => void act(copy, 'download')}>{t('Download KDBX')}</button>
                    {model.settings.canRemoveLatest && <button type="button" class="link device-sync__delete" disabled={busy}
                        onClick={() => void act(copy, 'remove')}>{t('Delete copy')}</button>}
                </div>
            </div>)}
        </details>}
        {error && <p role="alert">{t('Could not verify or update conflict copies. Check browser storage and try again.')}</p>}
    </>;
}
