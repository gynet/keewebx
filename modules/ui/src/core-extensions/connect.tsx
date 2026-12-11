import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { Icon } from 'ui-kit/mark';
import { getSessionAccess } from 'comp/app/session-access';
import { BrowserExtensionConnector } from 'comp/extension/browser-extension-connector';
import { createSessionProtocolAccess } from 'comp/extension/protocol-access';
import type { CoreExtension } from 'core-extensions/registry';
import { Events } from 'framework/events';
import { SettingsStore } from 'comp/settings/settings-store';
import { storageKey } from 'comp/settings/storage-namespace';
import { t } from '../i18n';
import { createNewProtocolUi } from './connect-ui';
import { ExtensionPreferences } from './connect-preferences';
import { createExtensionSessionsApi, ExtensionSessions, type ExtensionSessionsApi } from './connect-sessions';

declare const __KW_NEW_EXTENSION__: boolean;

export const coreConnectExtension = {
    id: 'core.connect',
    name: 'KeeWebX Connect',
    kind: 'connect'
} as const satisfies CoreExtension<'connect'>;

const settingsName = 'browserExtensionConnections';
const browserConnectionsKey = storageKey(settingsName);
function readBrowserConnectionPreference(): boolean {
    try {
        const value = localStorage.getItem(browserConnectionsKey);
        return value === null || value === 'true';
    } catch {
        return false;
    }
}

export interface BrowserConnectionControl {
    enabled: boolean;
    error: string;
    setEnabled(enabled: boolean): void;
}

export function useCoreConnect(model: AppModel, setSettingsOpen: (open: boolean) => void) {
    const [enabled, setEnabled] = useState(() => __KW_NEW_EXTENSION__ && readBrowserConnectionPreference());
    const [error, setError] = useState('');
    const prompts = useMemo(() => createNewProtocolUi(model, () => !!document.querySelector('dialog[open]')), [model]);
    const sessions = useMemo(() => __KW_NEW_EXTENSION__ ? createExtensionSessionsApi(model) : undefined, [model]);
    const [unlockRequest, setUnlockRequest] = useState(model.fileUnlockPromise);
    const changeTransport = useRef<(enabled: boolean) => void>();

    useEffect(() => {
        if (!__KW_NEW_EXTENSION__) return;
        const access = getSessionAccess(model);
        const updateUnlock = () => setUnlockRequest(model.fileUnlockPromise);
        const showUnlock = () => {
            if (access.state === 'open' && !model.files.hasOpenFiles()) setSettingsOpen(false);
        };
        let disconnect: (() => void) | undefined;
        const stop = () => {
            if (!disconnect) return;
            const dispose = disconnect;
            disconnect = undefined;
            Events.off('unlock-message-changed', updateUnlock);
            Events.off('show-open-view', showUnlock);
            try {
                dispose();
            } finally {
                prompts.cancel();
                if (model.fileUnlockPromise?.unlockRes === 'extensionUnlockMessage') {
                    model.rejectPendingFileUnlockPromise('Browser connections paused');
                }
            }
        };
        const reconcile = (allow: boolean) => {
            if (!allow) stop();
            else if (!disconnect) {
                try {
                    disconnect = BrowserExtensionConnector.init(model, prompts, createSessionProtocolAccess(model));
                    Events.on('unlock-message-changed', updateUnlock);
                    Events.on('show-open-view', showUnlock);
                } catch {
                    stop();
                    setError(t('KeeWebX could not start browser connections.'));
                }
            }
            updateUnlock();
            setEnabled(!!disconnect);
        };
        const storageChanged = (event: StorageEvent) => {
            if (event.key !== browserConnectionsKey && event.key !== null) return;
            setError('');
            reconcile(readBrowserConnectionPreference());
        };
        changeTransport.current = reconcile;
        reconcile(readBrowserConnectionPreference());
        window.addEventListener('storage', storageChanged);
        return () => {
            changeTransport.current = undefined;
            window.removeEventListener('storage', storageChanged);
            stop();
        };
    }, [model, prompts, setSettingsOpen]);

    const control: BrowserConnectionControl = {
        enabled, error,
        setEnabled(allow) {
            if (!__KW_NEW_EXTENSION__ || !model.settings.canOpenSettings) return;
            const reconcile = changeTransport.current;
            if (!reconcile) return;
            setError('');
            if (!allow) reconcile(false);
            try {
                SettingsStore.saveRequired(settingsName, allow);
            } catch {
                setError(t(allow ? 'KeeWebX could not save the browser connection setting.' :
                    'Browser connections are paused for this tab. The change could not be saved.'));
                return;
            }
            if (allow) reconcile(true);
        }
    };

    return {
        enabled, prompts, sessions, control,
        requestsUnlock: enabled && unlockRequest?.unlockRes === 'extensionUnlockMessage',
        cancelUnlock() {
            if (unlockRequest?.unlockRes === 'extensionUnlockMessage' && model.fileUnlockPromise === unlockRequest) {
                model.rejectPendingFileUnlockPromise('Extension unlock canceled');
            }
        }
    };
}

export function CoreConnectSettings({ model, sessions, control }: {
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    control?: BrowserConnectionControl;
}) {
    return <section id="core-connect-settings" aria-label={coreConnectExtension.name} tabIndex={-1}>
        <div class="extensions__detail-heading">
            <div class="extensions__detail-icon"><Icon name="browser" size={23} /></div>
            <div><h2>{coreConnectExtension.name}</h2></div>
        </div>
        {__KW_NEW_EXTENSION__ && control && <div class="cardlist">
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
        {sessions
            ? <ExtensionSessions model={model} api={sessions} />
            : __KW_NEW_EXTENSION__ && <p class="muted">{t('Unlock a vault to manage browser extension access.')}</p>}
    </section>;
}

export { NewProtocolUiHost } from './connect-prompts';
export type { ExtensionSessionsApi } from './connect-sessions';
