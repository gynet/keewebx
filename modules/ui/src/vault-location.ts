import { linkedFileStorage } from 'storage/linked-local-file';
import { t } from './i18n';

export function localVaultLocation(storage: string | null): string | undefined {
    if (storage === linkedFileStorage) return t('Linked local file');
    if (!storage) return t('Browser storage');
}

export function vaultLocationIcon(storage: string | null): string {
    if (storage === linkedFileStorage) return 'hard-drive';
    if (!storage) return 'browser';
    return storage === 'webdav' ? 'cloud' : 'file';
}
