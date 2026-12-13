import { getSessionAccess } from 'comp/app/session-access';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import { BrowserExtensionConnector } from './browser-extension-connector';
import { createSessionProtocolAccess } from './protocol-access';
import { ProtocolImpl, type ClientPermissions } from './protocol-impl';
import type { ProtocolUi } from './protocol-ui';

export type { ClientPermissions } from './protocol-impl';
export type {
    ProtocolUi, ConnectPrompt, ConnectDecision, SaveGroupChoice, SavePrompt, SaveDecision, CreateGroupPrompt
} from './protocol-ui';

export function startConnectServer(model: AppModel, prompts: ProtocolUi): () => void {
    return BrowserExtensionConnector.init(model, prompts, createSessionProtocolAccess(model));
}

export type ExtensionSession = (typeof ProtocolImpl.sessions)[number];

export type ExtensionApprovals = typeof ProtocolImpl.approvals;

/** Current sessions and explicit remembered-approval revocation are separate operations. */
export interface ExtensionSessionsApi {
    getSnapshot(): readonly ExtensionSession[];
    subscribe(listener: () => void): () => void;
    setPermissions(clientId: string, permissions: Partial<ClientPermissions>): void;
    disconnect(connectionId: number): void;
    getApprovals(): ExtensionApprovals;
    forgetApproval(identity: string): void;
    forgetLegacyApproval(): void;
}

/** Does not initialize or enable the connector. */
export function createExtensionSessionsApi(model: AppModel): ExtensionSessionsApi {
    const access = getSessionAccess(model);
    return {
        getSnapshot: () => ProtocolImpl.sessions,
        getApprovals: () => ProtocolImpl.approvals,
        subscribe(listener) {
            Events.on('browser-extension-sessions-changed', listener);
            return () => Events.off('browser-extension-sessions-changed', listener);
        },
        setPermissions(id, permissions) { access.assertOpen(); ProtocolImpl.setClientPermissions(id, permissions); },
        disconnect(id) { access.assertOpen(); ProtocolImpl.deleteConnection(id); },
        forgetApproval(identity) { access.assertOpen(); ProtocolImpl.forgetApproval(identity); },
        forgetLegacyApproval() { access.assertOpen(); ProtocolImpl.forgetLegacyApproval(); }
    };
}
