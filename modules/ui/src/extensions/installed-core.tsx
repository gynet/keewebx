import { Icon } from 'ui-kit/mark';
import { RuntimeInfo } from 'const/runtime-info';
import { canOpenProvider } from 'comp/app/vault-policy';
import { coreStorageExtensions } from 'core-extensions/storage';
import type { AppModel } from 'models/app-model';
import { linkedFileStorage } from 'storage/linked-local-file';
import { t } from '../i18n';
import { coreConnectExtension, type BrowserConnectionControl, type ExtensionSessionsApi } from './core/connect/connect';
import { CoreConnectSettings } from './core/connect/connect-settings';
import { canLinkLocalFile } from './core/linked-local-file/local-file-link';
import { LinkedLocalFileSettings } from './core/linked-local-file/local-file-settings';
import { coreThemeExtensions } from './core/themes/palettes';
import { CoreThemeSettings } from './core/themes/theme-settings';
import { deviceSyncExtension, DeviceSyncSettings } from './core/device-sync/settings';
import { WebDavSettings } from './core/webdav/webdav-settings';

declare const __KW_NEW_EXTENSION__: boolean;

const storagePanels = {
    webdav: { icon: 'cloud', settings: WebDavSettings },
    [linkedFileStorage]: { icon: 'file-lock', settings: LinkedLocalFileSettings }
} as const;

const coreExtensions = [
    ...coreStorageExtensions.map(({ id, name, providerId }) => ({ id, name, ...storagePanels[providerId] })),
    { ...deviceSyncExtension, icon: 'sync-alt', settings: DeviceSyncSettings },
    { ...coreConnectExtension, icon: 'browser', settings: CoreConnectSettings },
    { id: 'themes', name: 'Themes', icon: 'sun', settings: CoreThemeSettings }
] as const;

export type CoreExtensionId = typeof coreExtensions[number]['id'];
export type ExtensionRoute = 'installed' | 'browse' | CoreExtensionId;
export type OpenExtensions = (route: ExtensionRoute, trigger?: HTMLElement) => void;

export function InstalledCoreExtensions({ model, selected, onSelect }: {
    model: AppModel;
    selected?: CoreExtensionId;
    onSelect(id: CoreExtensionId, trigger: HTMLButtonElement): void;
}) {
    const descriptions: Record<CoreExtensionId, string> = {
        themes: coreThemeExtensions.map(extension => t(extension.name)).join(' · '),
        'core.storage.webdav': t(canOpenProvider('webdav') ? 'Save to your WebDAV server' : 'Unavailable'),
        'core.storage.local-file': t(canLinkLocalFile(model) ? 'Save back to a file you select' : 'Unavailable'),
        [deviceSyncExtension.id]: t('Peer-to-peer sync for encrypted vaults'),
        [coreConnectExtension.id]: t(__KW_NEW_EXTENSION__ ? 'Fill website logins from your vault' : 'Unavailable')
    };
    return <section aria-labelledby="built-in-extensions-title">
        <h2 id="built-in-extensions-title" class="group-title">{t('Built-in extensions')}</h2>
        <div class="extension-list">
            {coreExtensions.map(({ id, name, icon }) => {
                return <button key={id} type="button" class="extension-list__item"
                    aria-label={t(name)} aria-describedby={id + '-description'} aria-pressed={selected === id}
                    onClick={event => onSelect(id, event.currentTarget)}>
                    <span class="extension-list__icon"><Icon name={icon} size={18} /></span>
                    <span>
                        <strong>{t(name)}</strong>
                        <small class="muted" id={id + '-description'}>{descriptions[id]}</small>
                    </span>
                </button>;
            })}
        </div>
    </section>;
}

export function CoreExtensionSettings({ id, ...props }: {
    id: CoreExtensionId;
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBrowse(): void;
    onManageLocalFile(): void;
}) {
    const { name, icon, settings: Panel } = coreExtensions.find(extension => extension.id === id)!;
    return <>
        <div class="extensions__detail-heading">
            <div class="extensions__detail-icon"><Icon name={icon} size={23} /></div>
            <div>
                <h2 id="core-extension-heading">{t(name)}</h2>
                <p class="muted">{t('Bundled with KeeWebX {}', RuntimeInfo.version)}</p>
            </div>
        </div>
        <Panel {...props} />
    </>;
}
