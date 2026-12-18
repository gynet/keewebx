import { useEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { saveVault } from 'comp/app/vault-files';
import { Storage } from 'storage';
import {
    linkedFileChangedDuringSave, linkedFileConflict, linkedFileIdentity, linkedFileMissing,
    linkedFilePermission, linkedFileStorage
} from './contract';
import { blocksVaultReplacement, hasPendingDrafts } from 'app/pending-drafts';
import { t } from 'app/i18n';

const knownErrors = [
    linkedFileConflict, linkedFilePermission, linkedFileMissing, linkedFileIdentity, linkedFileChangedDuringSave
];

export function LinkedFileSync({ model }: { model: AppModel }) {
    useEffect(() => {
        const refresh = () => {
            const access = getSessionAccess(model);
            if (!model.settings.autoSave || access.state !== 'open' || document.hidden) return;
            for (const file of model.files) {
                if (file.storage !== linkedFileStorage || !file.active || file.syncing ||
                    file.modified || file.dirty || blocksVaultReplacement(file.id)) continue;
                model.syncFile(file, { canMergeLinkedFile: () => !blocksVaultReplacement(file.id) });
            }
        };
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [model]);
    return <>{model.files.filter(file => file.storage === linkedFileStorage && file.active && !!file.syncError)
        .map(file => <LinkedFileError key={file.id} model={model} file={file} />)}</>;
}

function LinkedFileError({ model, file }: { model: AppModel; file: FileModel }) {
    const running = useRef(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const error = knownErrors.find(reason => file.syncError?.includes(reason));
    // A failed readback can mean an unchanged or truncated file. Never offer a
    // merge until a normal retry has detected an external revision.
    const merge = error === linkedFileConflict;
    const authorize = error === linkedFilePermission;
    const info = model.getFileInfo(file);
    const hasDrafts = hasPendingDrafts(file.id);
    const editing = blocksVaultReplacement(file.id);
    const waiting = file.modified || hasDrafts;
    const inMemory = file.dirty || hasDrafts;
    const retry = async () => {
        if (running.current || file.syncing || blocksVaultReplacement(file.id)) return;
        const access = getSessionAccess(model), epoch = access.epoch;
        const current = () => access.state === 'open' && access.isCurrent(epoch) &&
            file.active && model.files.get(file.id) === file && model.settings.canSaveTo !== false;
        if (!current()) return;
        running.current = true;
        setBusy(true);
        setMessage('');
        try {
            if (authorize && !await Storage[linkedFileStorage].requestAccess(file.path!)) {
                setMessage(t(linkedFilePermission)); return;
            }
            if (!current() || blocksVaultReplacement(file.id)) return;
            await saveVault(model, file, {
                mergeLinkedFile: merge, canContinue: current,
                canMergeLinkedFile: () => !blocksVaultReplacement(file.id)
            });
        } catch {
            if (current()) setMessage(t('Check the file and any pending edits before retrying.'));
        } finally {
            running.current = false;
            setBusy(false);
        }
    };
    return <section class="webdav-sync-alert" role="alert" aria-label={t('Linked file sync failed')}>
        <strong>{file.name} · {t(error || 'Could not sync the linked local file.')}</strong>
        {waiting && <p>{t('Waiting to save to the linked file.')}{' '}{inMemory
            ? t('The latest changes are only in this tab. Keep it open until you save or back up the vault.')
            : info?.modified && !info.cacheInvalid && !model.settings.disableOfflineStorage
            ? t('The current vault is saved in this browser as an encrypted copy.') : null}</p>}
        <p>{t(merge
            ? 'Merge combines the file on disk with your edits and saves the result to that file.'
            : 'You can download an encrypted backup in Database settings.')}</p>
        {editing && <p>{t('Finish editing to review changes.')}</p>}
        {error !== linkedFileIdentity && error !== linkedFileMissing && model.settings.canSaveTo &&
            <button type="button" class="pill" disabled={busy || file.syncing || editing} onClick={() => void retry()}>
                {t(merge ? 'Merge file changes' : authorize ? 'Allow file access' : 'Retry sync')}
            </button>}
        {message && <p>{message}</p>}
    </section>;
}
