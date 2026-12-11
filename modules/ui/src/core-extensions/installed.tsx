import { Icon } from 'ui-kit/mark';
import { canOpenProvider } from 'comp/app/vault-policy';
import { defineCoreExtensions } from 'core-extensions/registry';
import { coreStorageExtensions } from 'core-extensions/storage';
import { linkedFileStorage } from 'storage/linked-local-file';
import { t } from '../i18n';
import { coreConnectExtension } from './connect';
import { coreThemeExtensions } from './themes';

declare const __KW_NEW_EXTENSION__: boolean;

const installed = defineCoreExtensions([...coreThemeExtensions, ...coreStorageExtensions, coreConnectExtension]);
const themePacks = installed.filter(extension => extension.kind === 'theme');
const providers = installed.filter(extension => extension.kind === 'storage');

export function InstalledCoreExtensions({ onAppearance, onStorage, onLocalFiles }: {
    onAppearance(): void;
    onStorage(): void;
    onLocalFiles(): void;
}) {
    return <section aria-labelledby="built-in-extensions-title">
        <h2 id="built-in-extensions-title" class="group-title">{t('Built-in extensions')}</h2>
        <div class="cardlist">
            <button type="button" class="cardlist__row settings__shortcut" onClick={onAppearance}
                aria-label={t('Themes')} aria-describedby="built-in-theme-names">
                <span>
                    {t('Themes')}
                    <br />
                    <small class="muted" id="built-in-theme-names">{themePacks.map(theme => t(theme.name)).join(' · ')}</small>
                </span>
                <Icon name="sun" size={17} />
            </button>
            {providers.map(provider => <button type="button" key={provider.id} class="cardlist__row settings__shortcut"
                aria-label={t(provider.name)} onClick={provider.providerId === linkedFileStorage ? onLocalFiles : onStorage}>
                <span>
                    {t(provider.name)}
                    {!canOpenProvider(provider.providerId) && <><br /><small class="muted">{t('Unavailable')}</small></>}
                </span>
                <Icon name={provider.providerId === linkedFileStorage ? 'file-lock' : 'cloud'} size={17} />
            </button>)}
            <button type="button" class="cardlist__row settings__shortcut" onClick={() => {
                const setup = document.getElementById('core-connect-settings');
                setup?.focus({ preventScroll: true });
                setup?.scrollIntoView({ block: 'nearest' });
            }}>
                <span>
                    {coreConnectExtension.name}
                    {!__KW_NEW_EXTENSION__ && <><br /><small class="muted">{t('Unavailable')}</small></>}
                </span>
                <Icon name="browser" size={17} />
            </button>
        </div>
    </section>;
}
