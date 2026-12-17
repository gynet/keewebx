import { RuntimeInfo } from 'const/runtime-info';
import { getStorageNamespace } from 'comp/settings/storage-namespace';
import { isAppUpdateOrigin } from './app-update-origin';

export function canUseAppUpdates(): boolean {
    return isAppUpdateOrigin(location.origin) && window.top === window && window.isSecureContext &&
        'serviceWorker' in navigator && !RuntimeInfo.devMode && !getStorageNamespace();
}
