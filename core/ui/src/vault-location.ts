import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { t } from './i18n';

export function localVaultLocation(storage: string | null): string | undefined {
    if (storage === linkedFileStorage) return t('Linked local file');
    if (!storage) return t('Browser storage');
}

export function vaultLocationIcon(storage: string | null): string {
    if (storage === linkedFileStorage) return 'file-lock';
    if (!storage) return 'browser';
    return storage === 'webdav' ? 'cloud' : 'file';
}

export function vaultDisplayName(model: AppModel, file: FileModel): string {
    return model.files.filter(candidate => candidate.name === file.name).length > 1
        ? t('{} (vault {})', file.name, String(model.files.indexOf(file) + 1)) : file.name;
}
