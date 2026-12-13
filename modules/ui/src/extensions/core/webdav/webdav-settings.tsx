import type { AppModel } from 'models/app-model';
import { t } from '../../../i18n';
import { ProviderPreferences } from '../../../provider-preferences';

export function WebDavSettings({ model }: { model: AppModel }) {
    return <>
        <p class="general-preferences__help">{t('Choose WebDAV when opening a vault to connect it to your server.')}</p>
        <ProviderPreferences model={model} providerId="webdav" />
    </>;
}
