import type { AppModel } from 'models/app-model';
import { t } from '../../i18n';
import type { BrowserConnectionControl } from './connect';
import { ExtensionPreferences } from './connect-preferences';
import { ExtensionSessions, type ExtensionSessionsApi } from './connect-sessions';

declare const __KW_NEW_EXTENSION__: boolean;

export function CoreConnectSettings({ model, sessions, control }: {
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
}) {
    return <>
        {__KW_NEW_EXTENSION__ && <div class="cardlist">
            <label class="cardlist__row">
                <span>{t('Allow browser extension connections')}</span>
                <input type="checkbox" checked={control.enabled} onChange={event => {
                    const allow = event.currentTarget.checked;
                    event.currentTarget.checked = control.enabled;
                    control.setEnabled(allow);
                }} />
            </label>
            {!control.enabled && !control.error && <p class="general-preferences__help" role="status">
                {t('Browser connections are paused.')}
            </p>}
            {control.error && <p class="extension-error" role="alert">{control.error}</p>}
        </div>}
        <ExtensionPreferences enabled={__KW_NEW_EXTENSION__} />
        {sessions && <ExtensionSessions model={model} api={sessions} />}
    </>;
}
