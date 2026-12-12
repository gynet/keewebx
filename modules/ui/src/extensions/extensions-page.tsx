import { useRef } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import { t } from '../i18n';
import { ThemeToggle } from '../theme';
import type { BrowserConnectionControl, ExtensionSessionsApi } from './connect/connect';
import { ExtensionManager } from './extension-manager';
import type { ExtensionRoute } from './installed-core';

export function ExtensionsPage({ model, route, fromSettings, sessions, control, onBack }: {
    model: AppModel;
    route: ExtensionRoute;
    fromSettings: boolean;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBack(): void;
}) {
    const title = useRef<HTMLHeadingElement>(null);
    const back = t(fromSettings ? 'Back to Settings' : 'Back to vault');
    return <div class="vault vault--settings extensions-page">
        <main class="settings" aria-labelledby="extensions-title">
            <div class="settings__inner extensions-page__inner">
                <header class="settings__header">
                    <div class="settings__titlebar">
                        <button type="button" class="round" aria-label={back} title={back} onClick={onBack}>
                            <Icon name="back" />
                        </button>
                        <h1 ref={title} id="extensions-title" class="settings__title" tabIndex={-1}>{t('Extensions')}</h1>
                        <ThemeToggle />
                    </div>
                </header>
                <ExtensionManager key={route} model={model} initialRoute={route} sessions={sessions} control={control} pageTitle={title} />
            </div>
        </main>
    </div>;
}
