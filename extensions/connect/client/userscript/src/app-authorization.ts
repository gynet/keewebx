import { ConnectProtocol as ProtocolImpl, type ProtocolRuntimeAdapter } from '../../src/background/protocol/connect-protocol';
import { BackendConnectionState as State } from '../../src/common/backend-connection-state';
import { AppBridge, appReceiptsSupported, watchAppLockState } from './app-bridge';
import type { ConnectUI } from './connect-ui';
import { NativeHost, managerCall } from './native-connect';
import { identity } from './identity';
import { loadEndpoint, saveEndpoint, watchEndpoint } from './settings';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Only the isolated userscript can select a server and publish a grant. */
export function startAppAuthorization(ui: ConnectUI, endpoint: URL, selected: boolean, runtime: ProtocolRuntimeAdapter): void {
    const host = new NativeHost(endpoint, error => ui.state(State.Error, message(error)));
    const bridge = new AppBridge();
    let generation = 0, authorizing = false, authorizationExplicit = false, attempted = false, revoked = false, authorized = false, restoreRequested = false;
    let appUnlocked: boolean | undefined;
    ui.connectionSnapshot = () => {
        const receiver = host.diagnostics();
        return { ...receiver, locked: appUnlocked === undefined ? receiver.locked : !appUnlocked,
            authorized, authorizing, ...(authorizing && { stage: authorizationExplicit ? 'authorize' as const : 'restore' as const }) };
    };
    let resumePending = false, selectionRevision = 0;
    const inactive = () => ui.state(State.ReadyToConnect,
        'Authorize Connect to use this app server for website logins.');
    if (!selected) inactive();
    const authorize = async (explicit: boolean) => {
        // A trusted tap supersedes silent startup. Invalidate the old
        // bridge before sending a new ping, including any late replies.
        if (authorizing && (!explicit || authorizationExplicit)) return;
        const epoch = ++generation;
        if (authorizing) bridge.reset();
        authorizing = true; authorizationExplicit = explicit;
        if (explicit) {
            ++selectionRevision;
            restoreRequested = false;
            ui.action('authorize', { disabled: true });
            ui.state(State.Connecting, 'Connecting to this KeeWebX tab…');
        } else {
            ui.state(State.Connecting, 'Checking saved authorization…');
        }
        const guard = () => { if (epoch !== generation) throw new Error('Authorization was canceled.'); };
        try {
            if (!host.canReceive) throw new Error('The direct receiver could not start. Reload your existing App tab, then retry.');
            const keys = await managerCall(() => identity(explicit)); guard();
            if (!explicit && !await host.selected()) return;
            guard();
            // Only a user permission dialog needs a long deadline. A frozen
            // local handshake must return control to the panel promptly.
            const protocol = new ProtocolImpl({ request: request => {
                guard();
                const permission = explicit && request.action === 'kwx-get-entries';
                return bridge.request(request, Date.now() + (permission ? 65000 : 8000));
            } }, runtime);
            await protocol.ping(); guard();
            if (explicit) ui.state(State.Connecting, 'Verifying Connect permissions…');
            await protocol.changePublicKeys(); await protocol.pair(keys); guard();
            let features = await protocol.features(); guard();
            if (features.locked) {
                if (explicit) throw new Error('Unlock this database, then authorize Connect once.');
                return;
            }
            if (explicit && !features.canList) {
                ui.state(State.Connecting, 'Approve account listing in the KeeWebX dialog. This authorization works for all websites.');
                const list = await protocol.getEntries(undefined, undefined); guard();
                if (list.locked) throw new Error('Unlock this database before authorizing Connect.');
                features = await protocol.features(); guard();
            }
            if (!features.paired || !features.canList) {
                if (explicit) throw new Error('Allow account listing to enable Connect for all websites.');
                return;
            }
            if (!appReceiptsSupported()) throw new Error('Save database changes and reload KeeWebX to update its Connect receiver.');
            if (explicit) ui.state(State.Connecting, 'Saving authorization for this tab…');
            const saved = await managerCall(loadEndpoint); guard();
            if (!explicit && saved.href !== endpoint.href) return;
            await host.authorize(keys, () => epoch === generation, explicit ? 'explicit' : 'restore'); guard();
            // Publish the verified route before directing any websites to it.
            if (explicit && saved.href !== endpoint.href) {
                try {
                    await managerCall(() => saveEndpoint(endpoint.href)); guard();
                } catch (error) {
                    if (epoch === generation) {
                        authorized = false;
                        await host.revoke(false).catch(() => {});
                    }
                    throw error;
                }
            }
            selected = true; revoked = false; authorized = true; attempted = true;
            ui.state(State.Connected, 'Authorized. All websites can use this tab. Return to your website and select an account.');
            ui.action('authorize', { label: 'Use this tab for all websites' });
        } catch (error) { if (epoch === generation && explicit) ui.state(State.Error, message(error)); }
        finally {
            if (epoch === generation) {
                authorizing = false; ui.action('authorize', { disabled: false }); bridge.reset();
                if (!explicit && !authorized) ui.state(State.ReadyToConnect, 'Choose Authorize Connect in this tab to allow website logins.');
                const retry = !explicit && restoreRequested && !authorized && !revoked;
                restoreRequested = false;
                if (retry) queueMicrotask(retryRestore);
            }
        }
    };
    ui.on('authorize', event => { if (event.isTrusted) void authorize(true); });
    ui.on('revoke', event => {
        if (!event.isTrusted) return;
        revoked = true; authorized = false; restoreRequested = false; resumePending = false; generation++; authorizing = false; bridge.reset();
        ui.action('authorize', { disabled: false, label: 'Authorize Connect' });
        const epoch = generation;
        void host.revoke().then(() => {
            if (epoch === generation) ui.state(State.ReadyToConnect, 'Disconnected. Authorize this tab once to enable all websites again.');
        }, error => {
            if (epoch === generation) ui.state(State.Error, `Disconnected in this tab. ${message(error)}`);
        });
    });
    ui.onClose = () => {
        // Silent restoration belongs to the App lifecycle, not this panel.
        if (!authorizing || !authorizationExplicit) return;
        const resumeAuthorized = authorized;
        generation++; authorizing = false; authorized = false; attempted = true; restoreRequested = false;
        host.pause(); bridge.reset(); ui.action('authorize', { disabled: false });
        ui.state(State.ReadyToConnect, 'Connection setup canceled.');
        // Closing setup cancels the pending attempt. Restore a previously
        // approved grant through the same unlock and permission checks.
        if (resumeAuthorized) queueMicrotask(retryRestore);
    };
    const restored = () => {
        if (resumePending) {
            const role = document.documentElement.dataset.appInstance;
            if (role !== undefined && role !== 'primary') return;
            resumePending = false;
            if (selected && !revoked) host.resume();
            attempted = false;
        }
        const unlocked = appUnlocked ?? !!document.querySelector('.vault');
        if (!unlocked) {
            host.lock();
            if (authorizing) { generation++; authorizing = false; bridge.reset(); ui.action('authorize', { disabled: false }); }
            if (!revoked && (authorized || attempted || appUnlocked === false)) ui.state(State.ReadyToConnect, 'KeeWebX is locked. Unlock a vault in this tab to use Connect.');
            attempted = false; authorized = false; return;
        }
        if (!selected) return;
        if (!authorized && !revoked && !authorizing && host.unlock()) {
            authorized = true; attempted = true;
            ui.state(State.Connected, 'Authorized. Connect resumed; existing vault permissions still apply.');
            return;
        }
        if (authorized || attempted || revoked || authorizing) return;
        attempted = true; void authorize(false);
    };
    watchAppLockState(unlocked => { appUnlocked = unlocked; restored(); });
    new MutationObserver(restored).observe(document.body, { childList: true, subtree: true });
    // A cached pageshow can precede asynchronous App lock reacquisition.
    // Resume the existing grant once ownership returns, without republishing.
    new MutationObserver(() => { if (resumePending) restored(); }).observe(document.documentElement,
        { attributes: true, attributeFilter: ['data-app-instance'] });
    restored();
    // A transient startup failure must not permanently consume restoration.
    // Retry on an actual app return without prompting or changing the vault.
    const retryRestore = () => {
        if (document.hidden || authorized || revoked) return;
        if (authorizing) { restoreRequested = true; return; }
        attempted = false; restored();
    };
    const refreshServer = () => {
        if (document.hidden || (authorizing && authorizationExplicit)) return;
        const revision = ++selectionRevision;
        void managerCall(loadEndpoint).then(saved => {
            if (revision !== selectionRevision) return;
            const current = saved.href === endpoint.href;
            if (selected && !current) {
                generation++; authorizing = authorized = attempted = restoreRequested = false;
                bridge.reset(); host.pause();
                ui.action('authorize', { disabled: false, label: 'Authorize Connect' });
                inactive();
            }
            selected = current;
            if (selected) retryRestore();
        }).catch(() => { /* A failed read cannot select a different server. */ });
    };
    const unwatch = watchEndpoint(refreshServer);
    ui.onOpen = refreshServer;
    ui.onSettingsOpen = refreshServer;
    addEventListener('focus', refreshServer);
    addEventListener('visibilitychange', refreshServer);
    if (new URL(location.href).searchParams.has('kwx-connect')) ui.show('config');
    addEventListener('pagehide', event => {
        ++selectionRevision;
        if (!event.persisted) unwatch();
        resumePending = false; generation++; authorizing = false; bridge.reset();
        ui.action('authorize', { disabled: false });
        if (event.persisted) host.pause(); else void host.revoke(false).catch(() => {});
    });
    addEventListener('pageshow', event => { if (event.persisted) { resumePending = true; restored(); refreshServer(); } });
}
