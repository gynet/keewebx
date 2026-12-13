import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { createExtensionSessionsApi, startConnectServer } from 'core-extensions/connect';
import type { CoreExtension } from 'core-extensions/registry';
import { Events } from 'framework/events';
import { SettingsStore } from 'comp/settings/settings-store';
import { storageKey } from 'comp/settings/storage-namespace';
import { t } from '../../../i18n';
import { createNewProtocolUi } from './connect-ui';
import { startConnectReceiverObserver } from './connect-receiver-observer';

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

export function useCoreConnect(model: AppModel, showUnlockView: () => void) {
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
            if (access.state === 'open' && !model.files.hasOpenFiles()) showUnlockView();
        };
        let disconnect: (() => void) | undefined;
        let stopObserver: (() => void) | undefined;
        const stop = () => {
            if (!disconnect) return;
            const dispose = disconnect;
            disconnect = undefined;
            Events.off('unlock-message-changed', updateUnlock);
            Events.off('show-open-view', showUnlock);
            try { stopObserver?.(); } catch { /* Diagnostics cannot prevent shutdown. */ }
            stopObserver = undefined;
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
                    disconnect = startConnectServer(model, prompts);
                    // Diagnostics are optional and belong to this connection lifetime.
                    try { stopObserver = startConnectReceiverObserver(); } catch { /* Keep Connect available. */ }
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
    }, [model, prompts, showUnlockView]);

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

export { NewProtocolUiHost } from './connect-prompts';
export type { ExtensionSessionsApi } from 'core-extensions/connect';
