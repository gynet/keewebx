import { useState } from 'preact/hooks';
import type { FileModel } from 'models/file-model';
import { pendingFormatFixes } from 'util/kdbxweb/compatibility';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { t } from './i18n';

export function VaultFormatNotice({ file, name, save, busy }: {
    file: FileModel; name: string; save(): void; busy: boolean;
}) {
    const [dismissed, setDismissed] = useState(false);
    const fields = pendingFormatFixes(file.db);
    if (!fields || dismissed || file.demo) return null;
    const readOnly = (file as FileModel & { readOnly?: boolean }).readOnly;
    const local = !file.storage;
    return <section class="vault-format" aria-label={t('KDBX compatibility')}>
        <div role="status">
            <strong>{t('Compatibility update for {}', name)}</strong>
            <p>{readOnly ? t('This vault is read-only. Some apps may have trouble opening it.')
                : local ? t('Save to fix the format in this browser. Download a new KDBX to update your external copy.')
                    : t('Saving will correct the format in the connected file. Keep a backup of the original.')}</p>
        </div>
        <details>
            <summary>{t('Affected XML fields')}</summary>
            <code>{fields.join(', ')}</code>
        </details>
        <div class="vault-format__actions">
            {!readOnly && <button class="pill" type="button" disabled={busy || file.syncing} onClick={save}>
                {local ? t('Save in browser') : file.storage === linkedFileStorage ? t('Save to linked file')
                    : file.storage === 'webdav' ? t('Save to WebDAV') : t('Save database')}
            </button>}
            <button class="pill" type="button" onClick={() => setDismissed(true)}>{t('Dismiss')}</button>
        </div>
    </section>;
}
