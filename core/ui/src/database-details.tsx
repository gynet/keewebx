import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { useEffect, useState } from 'preact/hooks';
import { fileSyncState } from 'comp/app/sync-scheduler';
import { Storage } from 'storage';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { hasPendingDrafts } from './pending-drafts';
import { t } from './i18n';
import { localVaultLocation } from './vault-location';

/** URLs can contain connection secrets; details never reveal userinfo, query or fragment. */
function displayLocation(value: string): string {
    return value.replace(/https?:\/\/[^\s]+/gi, raw => {
        try {
            const url = new URL(raw);
            url.username = ''; url.password = ''; url.search = ''; url.hash = '';
            return url.toString();
        } catch { return t('Remote location'); }
    });
}

export function DatabaseDetails({ model, file }: { model: AppModel; file: FileModel }) {
    const states = { saved: 'No pending changes', pending: 'Unsaved changes', syncing: 'Saving…',
        offline: 'Remote save pending', error: 'Save failed' };
    const state = fileSyncState(file);
    const linked = file.storage === linkedFileStorage;
    const linkedName = useLinkedFileName(file);
    return <section aria-label={t('Database details')} style={{ overflowWrap: 'anywhere' }}>
        <dl>
            <dt>{t('Source')}</dt><dd>{file.demo ? t('Demo') : localVaultLocation(file.storage) ?? file.storage}</dd>
            {file.storage && <><dt>{t('Location')}</dt><dd>{linked ? linkedName || t('Selected local KDBX file')
                : file.path ? displayLocation(file.path) : t('Not available')}</dd></>}
            <dt>{t('Save status')}</dt><dd>{hasPendingDrafts(file.id) ? t('Unsaved draft') : t(states[state])}</dd>
            <dt>{t('Last successful synchronization')}</dt><dd>{file.syncDate ? new Date(file.syncDate).toLocaleString() : t('Not recorded')}</dd>
            {file.syncError && <><dt>{t('Last save error')}</dt><dd>{displayLocation(String(file.syncError))}</dd></>}
        </dl>
        {linked && <p>{t('Saving writes to the linked file. Download KDBX creates a separate encrypted copy.')}</p>}
        {!file.storage && !file.demo && <p>{t('Download KDBX to update your external copy. Browser downloads do not overwrite the original file automatically.')}</p>}
        {!file.demo && <p>{model.settings.disableOfflineStorage
            ? t('Browser storage is disabled. Keep an encrypted copy outside this browser.')
            : t('Browser storage is enabled. It is separate from your external or remote copy and can be cleared by the browser.')}</p>}
    </section>;
}

export function useLinkedFileName(file: FileModel) {
    const linked = file.storage === linkedFileStorage;
    const [linkedName, setLinkedName] = useState('');
    useEffect(() => {
        setLinkedName('');
        if (!linked || !file.path) return;
        let active = true;
        void Storage[linkedFileStorage].fileName(file.path).then(name => {
            if (active) setLinkedName(name);
        }, () => {});
        return () => { active = false; };
    }, [file.id, file.path, linked]);
    return linkedName;
}
