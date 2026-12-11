import { PreferenceEffects } from './app-preferences';
import 'ui-kit/tokens.css';
import './styles.css';
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import { saveAndLock, startVault } from 'boot';
import { ServiceWorkerClient } from 'comp/browser/service-worker-client';
import { canUseAppUpdates } from 'comp/browser/app-update-policy';
import { UpdateNotice } from './update-notice';
import { Unlock } from './unlock';
import { Vault } from './vault';
import { Settings } from './settings';
import { useVaultVersion } from './vault-state';
import { t } from './i18n';
import { waitForSync } from 'comp/app/vault-files';
import { getSessionAccess, type RecoveryVault } from 'comp/app/session-access';
import { IdleTracker } from 'comp/browser/idle-tracker';
import { SessionRecovery } from './session-recovery';
import { WebDavSyncAlert, webDavSyncNotices, type WebDavSyncNotice } from './webdav-sync-alert';
import { LinkedFileSync } from './linked-file-sync';
import { LocalFileLinkNotice } from './local-file-link';
import { LockDecision } from './lock-decision';
import { SaveVerificationWarning } from './save-verification-warning';
import { createNewProtocolUi } from './extension-ui';
import { NewProtocolUiHost } from './extension-prompts';
import { createExtensionSessionsApi } from './extension-sessions';
import { BrowserExtensionConnector } from 'comp/extension/browser-extension-connector';
import { EmbeddedVault } from 'comp/extension/embedded-vault';
import { createSessionProtocolAccess } from 'comp/extension/protocol-access';
import { waitForPendingOperations } from './pending-operations';
import { hasPendingDrafts, savePendingDrafts, confirmDiscardDrafts, discardPendingDrafts } from './pending-drafts';
import { RemoteKeyRecovery } from './remote-key-recovery';
import { CloseVault } from './close-vault';
import type { FileModel } from 'models/file-model';
import { MultiVaultOpen } from './multi-vault-open';
import { useVaultCommands } from './vault-commands';
import { KeyChangeReminder } from './key-change-reminder';
import { getStorageNamespace } from 'comp/settings/storage-namespace';
import { AppInstance, appInstanceLock } from './app-instance';
import { AppInstanceNotice } from './app-instance-notice';
import { identifyInstance, prepareInstanceReturn, returnToInstance } from './app-instance-return';
import { checkStartupUpdate } from './startup-update';
import { startConnectReceiverObserver } from './connect-receiver-observer';

declare const __KW_NEW_EXTENSION__: boolean;
declare const __KEEWEBX_BUILD_SHA__: string;
declare const __KEEWEBX_BUILD_SHA_SHORT__: string;
declare const __KEEWEBX_BUILD_TIME__: string;
Object.assign(window, { __KEEWEBX_BUILD_SHA__, __KEEWEBX_BUILD_SHA_SHORT__, __KEEWEBX_BUILD_TIME__ });
try { startConnectReceiverObserver(); } catch { /* Optional local logging must not block App startup. */ }

function App({ model }: { model: AppModel }) {
    const version = useVaultVersion(model);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [openingAnother, setOpeningAnother] = useState(false);
    const [closingFile, setClosingFile] = useState<FileModel | null>(null);
    const closeFile = (file: FileModel) => { if (access.state === 'open' && file.active) setClosingFile(file); };
    const [passkeySettingsId, setPasskeySettingsId] = useState<string>();
    const [credentialSettingsId, setCredentialSettingsId] = useState<string>();
    const [unlockRequest, setUnlockRequest] = useState(model.fileUnlockPromise);
    const access = getSessionAccess(model);
    const protocolUi = useMemo(() => createNewProtocolUi(model,
        () => !!document.querySelector('dialog[open]')), [model]);
    const extensionSessions = useMemo(() => createExtensionSessionsApi(model), [model]);
    const [gate, setGate] = useState<{ epoch: number; ready: boolean; files: readonly RecoveryVault[];
        error: string; preparing?: boolean; action?: 'choose' | 'discard'; notices?: readonly WebDavSyncNotice[]; reason?: string } | null>(null);
    const [lockedSyncNotices, setLockedSyncNotices] = useState<WebDavSyncNotice[]>([]);
    const operation = useRef<AbortController | null>(null);
    const surface = useRef<HTMLDivElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    const dialogs = useRef<HTMLDialogElement[]>([]);
    const preparation = useRef(0);
    const prepareRecovery = async (epoch: number, action?: 'discard', notices?: readonly WebDavSyncNotice[], reason?: string) => {
        const attempt = ++preparation.current;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const pending = { epoch, ready: false, files: [], error: '', action, notices, reason, preparing: true };
        setGate(pending);
        try {
            const files = await Promise.race([
                access.prepareRecovery(epoch),
                new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(() => reject(new Error('Recovery preparation timed out')), 15_000);
                })
            ]);
            if (attempt === preparation.current && access.isCurrent(epoch)) {
                setGate({ ...pending, ready: true, files });
            }
        } catch {
            if (attempt === preparation.current) setGate((current) => current?.epoch === epoch ? {
                ...pending, epoch: access.epoch, ready: true,
                error: t('Recovery is not ready or requires an unsupported authentication factor. Access remains suspended. Keep this tab open; retry when the current operation finishes.')
            } : current);
        } finally { clearTimeout(timeout); }
    };
    const reveal = () => {
        ++preparation.current;
        surface.current?.removeAttribute('inert');
        if (surface.current) surface.current.hidden = false;
        setGate(null);
        requestAnimationFrame(() => {
            if (access.state !== 'open') return;
            for (const dialog of dialogs.current) if (dialog.isConnected && !dialog.open) dialog.showModal();
            dialogs.current = [];
            if (previousFocus.current?.isConnected) previousFocus.current.focus();
        });
    };
    const finishClosed = (epoch: number) => {
        access.completeClose(epoch);
        access.resetClosedSession();
        setSettingsOpen(false); setPasskeySettingsId(undefined); setCredentialSettingsId(undefined);
        dialogs.current = [];
        reveal();
    };
    const performLock = async (epoch: number, offerChoice: boolean) => {
        if (operation.current || access.state !== 'securing' || !access.isCurrent(epoch)) return;
        const controller = new AbortController();
        operation.current = controller;
        setGate({ epoch, ready: false, files: [], error: '' });
        const timeout = window.setTimeout(() => controller.abort(), 15_000);
        let applyingDrafts = false;
        try {
            await Promise.all(model.files.map((file) => waitForSync(file, controller.signal)));
            await waitForPendingOperations(model, controller.signal);
            if (controller.signal.aborted || !access.isCurrent(epoch)) throw new Error('Lock canceled');
            if (offerChoice && !model.settings.autoSave && model.files.some(file => file.active && !file.demo) &&
                (hasPendingDrafts() || model.files.some(file => file.active && !file.demo && (file.dirty || file.modified)))) {
                setGate({ epoch, ready: true, files: [], error: '', action: 'choose' });
                return;
            }
            applyingDrafts = true;
            savePendingDrafts(undefined, true);
            applyingDrafts = false;
            await saveAndLock(model, controller.signal, () => setLockedSyncNotices(webDavSyncNotices(model)));
            finishClosed(epoch);
        } catch {
            const timedOut = controller.signal.aborted;
            controller.abort();
            if (!access.isCurrent(epoch)) return;
            const notices = webDavSyncNotices(model, timedOut);
            const reason = applyingDrafts ? t('Some edits could not be applied before locking.') : notices.length ? undefined
                : t(timedOut ? 'Saving took too long to finish before locking.' : 'Saving could not finish before locking.');
            const recoveryEpoch = access.requireRecovery(epoch);
            await prepareRecovery(recoveryEpoch, undefined, notices, reason);
        } finally {
            clearTimeout(timeout);
            if (operation.current === controller) operation.current = null;
        }
    };
    const lock = async () => {
        if (access.state !== 'open' || operation.current || !model.files.hasOpenFiles()) return;
        protocolUi.cancel();
        previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialogs.current = Array.from(surface.current?.querySelectorAll<HTMLDialogElement>('dialog[open]') ?? []);
        for (const dialog of dialogs.current) dialog.close();
        surface.current?.setAttribute('inert', '');
        if (surface.current) surface.current.hidden = true;
        let epoch: number;
        try { epoch = access.beginSecuring(); }
        catch {
            setGate({ epoch: access.epoch, ready: true, files: [], error: t('This session changed unexpectedly. Access remains suspended.') });
            return;
        }
        await performLock(epoch, true);
    };
    const verifyLockChoice = (epoch: number, discard: boolean) => {
        if (operation.current || !access.isCurrent(epoch) || access.state !== 'securing') return;
        const recoveryEpoch = access.requireRecovery(epoch);
        void prepareRecovery(recoveryEpoch, discard ? 'discard' : undefined);
    };
    const discardVerified = (epoch: number) => {
        let closingEpoch: number | undefined;
        try {
            closingEpoch = access.beginVerifiedClose(epoch);
            discardPendingDrafts();
            model.closeAllFiles();
            finishClosed(closingEpoch);
        } catch {
            if (closingEpoch !== undefined && access.isCurrent(closingEpoch) && access.state === 'securing') {
                void prepareRecovery(access.requireRecovery(closingEpoch), 'discard');
            } else setGate(current => current && { ...current, error: t('The session changed. Access remains suspended.') });
        }
    };

    const commands = useVaultCommands(model, surface, {
        open: () => setOpeningAnother(true),
        settings: () => { setPasskeySettingsId(undefined); setSettingsOpen(true); },
        lock: () => void lock()
    });

    useEffect(() => {
        Events.on('user-idle', lock);
        Events.on('lock-workspace', lock);
        const vaultOpened = () => setLockedSyncNotices([]);
        Events.on('file-opened', vaultOpened);
        const stopEmbedded = EmbeddedVault.init();
        const beforeUnload = (event: BeforeUnloadEvent) => {
            if (model.files.hasDirtyFiles() || hasPendingDrafts()) {
                event.preventDefault();
                event.returnValue = '';
            }
        };
        window.addEventListener('beforeunload', beforeUnload);
        return () => {
            stopEmbedded?.();
            Events.off('user-idle', lock);
            Events.off('lock-workspace', lock);
            Events.off('file-opened', vaultOpened);
            window.removeEventListener('beforeunload', beforeUnload);
        };
    }, [model]);

    useEffect(() => {
        if (!__KW_NEW_EXTENSION__) return;
        const updateUnlock = () => setUnlockRequest(model.fileUnlockPromise);
        const showUnlock = () => {
            if (access.state === 'open' && !model.files.hasOpenFiles()) setSettingsOpen(false);
        };
        Events.on('unlock-message-changed', updateUnlock);
        Events.on('show-open-view', showUnlock);
        BrowserExtensionConnector.init(model, protocolUi, createSessionProtocolAccess(model));
        return () => {
            protocolUi.cancel();
            BrowserExtensionConnector.stop();
            Events.off('unlock-message-changed', updateUnlock);
            Events.off('show-open-view', showUnlock);
        };
    }, [model, protocolUi]);

    const syncNotices = webDavSyncNotices(model);
    return (
        <>
        <PreferenceEffects />
        <NewProtocolUiHost controller={protocolUi} />
        <SaveVerificationWarning model={model} version={version} suspended={!!gate} />
        {canUseAppUpdates() && <UpdateNotice canReload={!model.files.hasOpenFiles() && !gate} />}
        {!model.files.hasOpenFiles() && !gate ? settingsOpen && model.settings.canOpenSettings ? <Settings model={model} onBack={() => setSettingsOpen(false)} /> :
        <div class="app-workspace"><WebDavSyncAlert notices={lockedSyncNotices} /><div class="app-workspace__body"><Unlock model={model}
            onSettings={() => { if (model.settings.canOpenSettings) setSettingsOpen(true); }}
            onPasskeySetup={(id) => { if (model.settings.canOpenSettings) { setCredentialSettingsId(undefined); setPasskeySettingsId(id); setSettingsOpen(true); } }}
            extensionRequest={unlockRequest?.unlockRes === 'extensionUnlockMessage'}
            onCancelExtensionRequest={() => {
                if (unlockRequest && model.fileUnlockPromise === unlockRequest) {
                    model.rejectPendingFileUnlockPromise('Extension unlock canceled');
                }
            }} /></div></div> : <>
        {gate?.action === 'choose' && <LockDecision notices={syncNotices} save={() => void performLock(gate.epoch, false)}
            discard={() => verifyLockChoice(gate.epoch, true)} cancel={() => verifyLockChoice(gate.epoch, false)} />}
        {gate && gate.action !== 'choose' && <SessionRecovery key={gate.epoch} files={[...gate.files]} ready={gate.ready}
            preparing={!!gate.preparing} error={gate.error} reason={gate.reason} notices={syncNotices.length ? syncNotices : gate.notices ?? []}
            discard={gate.action === 'discard'} cancelDiscard={() => setGate(current => current && { ...current, action: undefined })}
            retry={() => void prepareRecovery(gate.epoch, gate.action === 'discard' ? 'discard' : undefined, gate.notices, gate.reason)}
            verify={(id, password, keyFile) => access.verifyVault(gate.epoch, id, { password, keyFile })}
            resume={() => {
                if (gate.action === 'discard') { discardVerified(gate.epoch); return; }
                try {
                    operation.current?.abort();
                    access.resumeRecovery(gate.epoch);
                    IdleTracker.regUserAction();
                    model.syncScheduler.retryAll();
                    reveal();
                } catch {
                    setGate({ ...gate, error: t('The session changed. Access remains suspended.') });
                }
            }} />}
        <div ref={surface} hidden={!!gate} class="app-workspace">
        {!gate && <WebDavSyncAlert notices={syncNotices} />}
        {!gate && <LinkedFileSync model={model} />}
        {!gate && <LocalFileLinkNotice model={model} />}
        <div class="app-workspace__body">
        {commands.content}
        <RemoteKeyRecovery model={model} />
        <KeyChangeReminder model={model} version={version} enabled={model.settings.canOpenSettings && !gate && !openingAnother && !closingFile && !settingsOpen}
            change={file => {
                if (!model.settings.canOpenSettings || access.state !== 'open' || model.files.get(file.id) !== file || !file.active) return;
                setPasskeySettingsId(undefined); setCredentialSettingsId(file.id); setSettingsOpen(true);
            }} />
        {closingFile && <CloseVault key={closingFile.id} model={model} file={closingFile} close={() => {
            setClosingFile(null);
            if (!model.files.hasOpenFiles()) { setSettingsOpen(false); setPasskeySettingsId(undefined); setCredentialSettingsId(undefined); }
        }} />}
        {openingAnother && <MultiVaultOpen model={model} close={() => setOpeningAnother(false)}
            setupPasskey={id => { setCredentialSettingsId(undefined); setPasskeySettingsId(id); setSettingsOpen(true); }} />}
        <div hidden={(settingsOpen && model.settings.canOpenSettings) || openingAnother} style={{ height: '100%' }}>
        <Vault
            model={model}
            version={version}
            onSave={commands.save}
            onGenerator={commands.generator}
            onSettings={() => { if (model.settings.canOpenSettings) { setCredentialSettingsId(undefined); setPasskeySettingsId(undefined); setSettingsOpen(true); } }}
            onLock={() => void lock()}
            onCloseVault={closeFile}
            onOpenAnother={() => { if (access.state === 'open') setOpeningAnother(true); }}
        />
        </div>
        {settingsOpen && model.settings.canOpenSettings && <Settings model={model} onCloseVault={closeFile} passkeyVaultId={passkeySettingsId} credentialVaultId={credentialSettingsId} extensionSessions={__KW_NEW_EXTENSION__ ? extensionSessions : undefined} onBack={() => { if (confirmDiscardDrafts('database')) setSettingsOpen(false); }} />}
        </div>
        </div>
        </>}
        </>
    );
}

const root = document.getElementById('root')!;
let started: Promise<AppModel> | undefined;
let checked: Promise<'continue' | 'reloading'> | undefined;
const startup = new AbortController();
let instance: AppInstance | undefined;
let returnWorker: ReturnType<typeof prepareInstanceReturn> | undefined;
let returning = false;
let returnOperation: AbortController | undefined;
let returnMessage = '';
let autoCloseAttempted = false;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
const showApp = () => {
    if (!checked) {
        if (canUseAppUpdates()) {
            document.documentElement.dataset.appStartup = 'checking';
            render(<><PreferenceEffects /><AppInstanceNotice state="checking" message={t('Checking for updates…')}
                onClose={() => {}} onReturn={() => {}} onRetry={() => {}} /></>, root);
            checked = checkStartupUpdate({ container: navigator.serviceWorker,
                scriptURL: new URL('service-worker.js', document.baseURI).href,
                reload: () => location.reload(), canReload: () => !started && (!instance || instance.primary),
                onRegistration: registration => { ServiceWorkerClient.registration = registration; }, signal: startup.signal });
        } else checked = Promise.resolve('continue');
    }
    void checked.then(async result => {
        if (result === 'reloading' || startup.signal.aborted || instance && !instance.primary) return;
        started ??= startVault();
        const model = await started;
        if (startup.signal.aborted || instance && !instance.primary) return;
        document.documentElement.dataset.appStartup = 'ready';
        render(<App model={model} />, root);
        ServiceWorkerClient.init();
    }).catch(() => {
        if (startup.signal.aborted || instance && !instance.primary) return;
        render(
    <main class="start__main">
        <div class="card" role="alert">
            <h1>{t('Unable to open the vault')}</h1>
            <p>{t('Try opening the app directly.')}</p>
        </div>
    </main>,
    root
    ); });
};
window.addEventListener('pagehide', event => { clearTimeout(closeTimer); if (!event.persisted) startup.abort(); });
const notice = () => {
    if (!instance || instance.state === 'primary') return;
    render(<><PreferenceEffects /><AppInstanceNotice state={instance.state} returning={returning} message={returnMessage}
        onClose={() => closeDuplicate()}
        onRetry={() => instance?.start()} onReturn={() => {
            if (!instance || instance.state !== 'secondary' || returning) return;
            clearTimeout(closeTimer);
            const operation = returnOperation = new AbortController();
            returning = true; returnMessage = ''; notice();
            void returnToInstance(returnWorker ??= prepareInstanceReturn(document.baseURI), instance.name, operation.signal).then(focused => {
                if (returnOperation !== operation) return;
                returnOperation = undefined;
                returning = false;
                if (operation.signal.aborted) { notice(); return; }
                returnMessage = focused
                    ? t('Your KeeWebX tab is open. If your browser did not switch, select it from your tabs.')
                    : t('Your browser may not switch tabs automatically. Select your existing KeeWebX tab to continue.');
                notice();
            });
        }} /></>, root);
};
const closeDuplicate = () => {
    // Only an unused duplicate may close itself. Never close or navigate the
    // original App, including a duplicate promoted while this was queued.
    if (instance?.state !== 'secondary' || started) return;
    returnOperation?.abort(); returnOperation = undefined; returning = false;
    try { window.close(); } catch { /* The browser can require manual closure. */ }
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
        if (instance?.state !== 'secondary' || started || window.closed) return;
        returnMessage = t('Your browser kept this tab open. Close it from the tab overview, then select your original KeeWebX tab.');
        notice();
    }, 250);
};
// File downloads, extension documents and embedded frames keep their own
// startup policy. Only top-level browser Apps share this origin's lock.
const locks = 'locks' in navigator ? navigator.locks : undefined;
if (window.top === window && /^https?:$/.test(location.protocol) && locks) {
    instance = new AppInstance(appInstanceLock(document.baseURI, getStorageNamespace()), locks, state => {
        root.dataset.appInstance = state;
        document.documentElement.dataset.appInstance = state;
        if (state === 'primary') {
            clearTimeout(closeTimer);
            returnOperation?.abort();
            showApp();
            void identifyInstance(returnWorker ??= prepareInstanceReturn(document.baseURI)).then(id => {
                if (id) instance?.attachClient(id);
            });
        }
        else {
            if (state === 'secondary') returnWorker ??= prepareInstanceReturn(document.baseURI);
            notice();
            // An opener and a fresh history identify a disposable web-opened
            // tab. Manually opened or navigated tabs require a user action.
            if (state === 'secondary' && !started && !autoCloseAttempted && window.opener && history.length === 1) {
                autoCloseAttempted = true;
                queueMicrotask(closeDuplicate);
            }
            if (state === 'secondary' && document.hidden) queueMicrotask(() => {
                if (document.hidden) instance?.visibility(false);
            });
        }
    });
    window.addEventListener('pagehide', event => {
        if (!event.persisted && instance?.primary) {
            root.dataset.appInstance = 'departed';
            document.documentElement.dataset.appInstance = 'departed';
        }
        returnOperation?.abort(); instance?.pageHide(event.persisted);
    });
    window.addEventListener('pageshow', event => { if (event.persisted) instance?.start(); });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) returnOperation?.abort();
        instance?.visibility(!document.hidden);
    });
    instance.start();
} else showApp();
