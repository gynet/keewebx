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
import { openConflictCopies } from './store';

interface History {
    entries: ConflictCopy[];
    copies: Awaited<ReturnType<typeof openConflictCopies>>;
    current(): void;
    valid(): boolean;
}

export function ConflictHistory({ model, file, revision }: { model: AppModel; file: FileModel; revision: string }) {
    const [history, setHistory] = useState<History>();
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const access = getSessionAccess(model), epoch = access.epoch;
    const database = file.db;
    useEffect(() => {
        let active = true;
        const valid = () => active && access.isCurrent(epoch) && file.db === database;
        async function load() {
            const current = recoveryGuard(model, file, () => check(valid(), 'vault changed'));
            const copies = await openConflictCopies(file.id, await scope(file), current);
            const entries = await copies.list();
            current();
            setHistory({ entries: entries.sort((a, b) => b.saved - a.saved), copies, current, valid });
        }
        setBusy(false);
        setError(false);
        void load().catch(() => {
            if (valid()) {
                setHistory(undefined);
                setError(true);
            }
        });
        return () => { active = false; };
    }, [model, file, database, access, epoch, revision]);

    async function act(copy: ConflictCopy, action: 'download' | 'remove') {
        if (!history?.valid() || busy) return;
        const { copies, current, valid } = history;
        try {
            current();
            setBusy(true);
            setError(false);
            if (action === 'download') {
                const bytes = await copies.read(copy);
                current();
                const name = vaultDisplayName(model, file).replace(/[^\p{L}\p{N} _.-]/gu, '_');
                download(name + '-conflict-' + copy.head.slice(0, 12) + '.kdbx', bytes);
            } else {
                const removeAllowed = () => check(model.settings.canRemoveLatest, 'removal disabled');
                removeAllowed();
                if (!confirm(t('Delete this encrypted conflict copy from this browser? Your open vault will not change.'))) return;
                await copies.remove(copy, removeAllowed);
                current();
                setHistory({ ...history, entries: history.entries.filter(entry => entry.id !== copy.id) });
            }
        } catch { if (valid()) setError(true); }
        finally { if (valid()) setBusy(false); }
    }

    return <>
        {!!history?.entries.length && <details class="device-sync__copies">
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
