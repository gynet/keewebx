import type { ConnectBridge } from './app-bridge';
import { fromThisWindow, SESSION_TTL, uuid } from './message-utils';
import { MARK, validEnvelope, type Envelope } from './native-rpc';

export class AppBroker {
    readonly appBoot = uuid();
    child?: Window;
    private childOrigin?: string;
    authorizing = false;
    private canceled = new Set<string>();
    private owner?: { hello: string; document: string; origin: string; scope: string; expiresAt: number };
    constructor(readonly bridge: ConnectBridge) {
        addEventListener('message', this.receive);
        const notice = (kind: string) => {
            if (!this.child || !this.owner) return;
            const now = Date.now();
            this.child.postMessage({ marker: MARK, direction: 'notice', id: uuid(), document: this.owner.document,
                operation: 'wire', scope: this.owner.scope, sentAt: now, deadline: now + 5000, body: { kind } }, this.owner.origin);
        };
        bridge.onAttention = () => notice('attention');
        bridge.onLocked = () => { notice('locked'); this.owner = undefined; };
    }

    associate(child: Window, origin?: string): void { this.clear(); this.child = child; this.childOrigin = origin; }
    clear(): void { this.owner = undefined; this.bridge.reset(); }
    revoke(): void { this.clear(); this.child = undefined; }
    private reply(event: MessageEvent, request: Envelope, body?: any, error?: string): void {
        if (Date.now() >= request.deadline) return;
        (event.source as Window).postMessage({ ...request, direction: 'response', body, error }, event.origin);
    }

    private receive = async (event: MessageEvent) => {
        if (!event.isTrusted || fromThisWindow(event) || event.source !== this.child || (this.childOrigin && event.origin !== this.childOrigin) || !/^https:\/\/[^/]+$/.test(event.origin) ||
            !validEnvelope(event.data) || event.data.direction !== 'request') return;
        const request = event.data;
        if (Date.now() >= request.deadline) return;
        this.childOrigin ||= event.origin;
        try {
            if (this.authorizing) throw new Error('Complete the current authorization in KeeWebX first.');
            if (request.operation === 'cancel') {
                if (!this.canceled.has(request.id)) {
                    this.canceled.add(request.id);
                    if (this.canceled.size > 64) this.canceled.delete(this.canceled.values().next().value!);
                    this.clear();
                }
                this.reply(event, request, { canceled: true });
                return;
            }
            if (request.operation === 'hello') {
                let owner = this.owner;
                if (!owner || owner.hello !== request.id || owner.document !== request.document || owner.origin !== event.origin || Date.now() >= owner.expiresAt) {
                    if (owner && Date.now() < owner.expiresAt) throw new Error('An account selection is already in progress. Cancel the existing connection first.');
                    this.clear();
                    owner = { hello: request.id, document: request.document, origin: event.origin, scope: uuid(), expiresAt: Date.now() + SESSION_TTL };
                    this.owner = owner;
                }
                this.reply(event, request, { scope: owner.scope, appBoot: this.appBoot, expiresAt: owner.expiresAt });
                return;
            }
            const owner = this.owner;
            if (!owner || owner.document !== request.document || owner.origin !== event.origin || owner.scope !== request.scope) {
                throw new Error('The link is no longer valid. Connect again.');
            }
            if (Date.now() >= owner.expiresAt || request.deadline > owner.expiresAt) {
                this.clear(); throw new Error('The account list expired. Find accounts again.');
            }
            if (request.operation === 'release') { this.clear(); return; }
            if (request.operation === 'probe') {
                this.reply(event, request, { visibility: document.visibilityState, appBoot: this.appBoot }); return;
            }
            if (request.operation !== 'wire') throw new Error('Unsupported request.');
            const response = await this.bridge.request(request.body, request.deadline);
            if (this.owner !== owner || Date.now() >= owner.expiresAt || Date.now() >= request.deadline) return;
            this.reply(event, request, response);
        } catch (error) {
            this.reply(event, request, undefined, error instanceof Error ? error.message : 'Connection failed.');
        }
    };

    dispose(): void { this.revoke(); this.bridge.onAttention = () => {}; this.bridge.onLocked = () => {}; removeEventListener('message', this.receive); }
}
