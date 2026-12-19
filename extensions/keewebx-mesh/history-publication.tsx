import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { VaultRevision } from '@keewebx/sync/revision';
import { canManageDevices, clean, ownsVault, recoveryGuard } from './host';
import { previewPublication, publishBranchHistory, type Publication } from './network/publication';
import { runtime } from './runtime';
import { cacheDb } from './store';

interface Props {
    model: AppModel;
    file: FileModel;
    vaultId: string;
    head: string;
    revisions: readonly VaultRevision[];
}

export function HistoryPublication({ model, file, vaultId, head, revisions }: Props) {
    const sync = runtime(model);
    const membership = sync.membershipVersion;
    const { id: fileId, db: database, editSeq } = file;
    const [preview, setPreview] = useState<Publication>();
    const [status, setStatus] = useState<'idle' | 'busy' | 'failed'>('idle');
    const [attempt, refresh] = useState(0);
    const run = useRef<(() => Promise<void>) | undefined>(undefined);
    const cancel = useRef<AbortController | undefined>(undefined);

    useEffect(() => {
        const controller = new AbortController();
        cancel.current = controller;
        const { signal } = controller;
        setPreview(undefined);
        setStatus('idle');
        async function inspect() {
            if (!canManageDevices(model)) return;
            const current = recoveryGuard(model, file, () => {
                signal.throwIfAborted();
                if (!sync.config.enabled || file.editSeq !== editSeq || !canManageDevices(model) ||
                    !ownsVault(model, file) || !clean(model, file)) throw Error('history changed');
            });
            const history = { fileId, vaultId, current };
            const selection = await previewPublication(await cacheDb(), history, head, revisions);
            current();
            if (!selection) return;
            setPreview(selection);
            run.current = async () => {
                run.current = undefined;
                setStatus('busy');
                try {
                    await publishBranchHistory(await cacheDb(), history, selection, signal);
                    current();
                    setPreview({ ...selection, remaining: 0 });
                    setStatus('idle');
                } catch {
                    if (!signal.aborted) setStatus('failed');
                }
            };
        }
        // An unavailable catalog must not hide local recovery actions.
        void inspect().catch(() => { if (!signal.aborted) setPreview(undefined); });
        return () => { controller.abort(); cancel.current = undefined; run.current = undefined; };
    }, [model, file, fileId, database, editSeq, vaultId, head, revisions, sync, membership, attempt]);

    if (!preview || preview.head !== head) return null;
    if (!preview.remaining) return <small role="status">{t('Versions available for repair · {}', String(preview.count))}</small>;
    if (status === 'failed') return <small role="alert">{t('Could not share history. Reopen the history panel and try again.')}</small>;
    return <div>
        <small class="muted">{t('Editors in this catalog can retrieve this branch and its earlier versions during repair. Share again to add later versions.')}</small>
        <div class="device-sync__actions">
            <button type="button" class="pill" disabled={status === 'busy'} onClick={() => void run.current?.()}>
                {t('Share branch history')}
            </button>
            <small>{t('Versions to share · {}', String(preview.remaining))}</small>
            {status === 'busy' && <button type="button" class="link" onClick={() => {
                cancel.current?.abort();
                refresh(value => value + 1);
            }}>{t('Cancel')}</button>}
        </div>
    </div>;
}
