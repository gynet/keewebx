import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { historyCaptureEnabled } from 'comp/app/vault-history';
import { hasBackupVersions } from 'storage/backup-history';
import { Icon } from 'ui-kit/mark';
import { t } from '../../../i18n';

export function BackupHistoryEntry({ model, selected, onOpen }: {
    model: AppModel;
    selected: boolean;
    onOpen(trigger: HTMLButtonElement): void;
}) {
    const preview = historyCaptureEnabled(model);
    const canRead = model.settings.canSaveTo && typeof indexedDB !== 'undefined';
    const [hasHistory, setHasHistory] = useState(false);
    useEffect(() => {
        if (preview || !canRead) return;
        const controller = new AbortController();
        const done = (hasSavedVersions: boolean) => {
            if (!controller.signal.aborted) setHasHistory(hasSavedVersions);
        };
        // Keep the recovery entry accessible if storage needs a retry.
        void hasBackupVersions(controller.signal).then(done, () => done(true));
        return () => controller.abort();
    }, [preview, canRead]);

    if (!canRead || (!preview && !hasHistory && !selected)) return null;
    return <section aria-labelledby="backup-extension-heading">
        <h2 class="group-title" id="backup-extension-heading">{t(preview ? 'Pro preview' : 'Backups')}</h2>
        <div class="extension-list">
            <button type="button" aria-pressed={selected} onClick={event => onOpen(event.currentTarget)}>
                <Icon name="file-lock" size={18} />
                <span>{t('Backup history')}</span>
            </button>
        </div>
    </section>;
}
