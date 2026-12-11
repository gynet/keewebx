import { useEffect, useMemo, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { BrowserExtensionConnector } from 'comp/extension/browser-extension-connector';
import { createSessionProtocolAccess } from 'comp/extension/protocol-access';
import type { CoreExtension } from 'core-extensions/registry';
import { Events } from 'framework/events';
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

export function useCoreConnect(model: AppModel, setSettingsOpen: (open: boolean) => void) {
    const enabled = __KW_NEW_EXTENSION__;
    const prompts = useMemo(() => createNewProtocolUi(model, () => !!document.querySelector('dialog[open]')), [model]);
    const sessions = useMemo(() => enabled ? createExtensionSessionsApi(model) : undefined, [enabled, model]);
    const [unlockRequest, setUnlockRequest] = useState(model.fileUnlockPromise);

    useEffect(() => {
        if (!enabled) return;
        const access = getSessionAccess(model);
        const updateUnlock = () => setUnlockRequest(model.fileUnlockPromise);
        const showUnlock = () => {
            if (access.state === 'open' && !model.files.hasOpenFiles()) setSettingsOpen(false);
        };
        const disconnect = BrowserExtensionConnector.init(model, prompts, createSessionProtocolAccess(model));
        Events.on('unlock-message-changed', updateUnlock);
        Events.on('show-open-view', showUnlock);
        return () => {
            Events.off('unlock-message-changed', updateUnlock);
            Events.off('show-open-view', showUnlock);
            try {
                prompts.cancel();
            } finally {
                disconnect();
            }
        };
    }, [enabled, model, prompts, setSettingsOpen]);

    return {
        enabled, prompts, sessions,
        requestsUnlock: enabled && unlockRequest?.unlockRes === 'extensionUnlockMessage',
        cancelUnlock() {
            if (unlockRequest?.unlockRes === 'extensionUnlockMessage' && model.fileUnlockPromise === unlockRequest) {
                model.rejectPendingFileUnlockPromise('Extension unlock canceled');
            }
        }
    };
}

export function CoreConnectSettings({ model, sessions, onBack }: {
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    onBack(): void;
}) {
    return <section id="core-connect-settings" aria-label={coreConnectExtension.name} tabIndex={-1}>
        <ExtensionPreferences enabled={__KW_NEW_EXTENSION__} />
        {sessions
            ? <ExtensionSessions model={model} api={sessions} onBack={onBack} />
            : __KW_NEW_EXTENSION__ && <p class="muted">{t('Unlock a vault to manage browser extension access.')}</p>}
    </section>;
}

export { NewProtocolUiHost } from './connect-prompts';
export type { ExtensionSessionsApi } from './connect-sessions';
