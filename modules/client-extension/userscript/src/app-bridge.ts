import { fromThisWindow, object, uuid } from './message-utils';


const ACTIONS = new Set(['ping', 'change-public-keys', 'kwx-pair', 'kwx-features', 'kwx-get-entries', 'kwx-get-entry-fields']);
export interface AppBridgeCapabilities { receipts: boolean }
const documentCapabilities: AppBridgeCapabilities = { receipts: false };
export const appReceiptsSupported = (): boolean => documentCapabilities.receipts;

/** App access state survives the per-request bridge being reset on lock. */
export function watchAppLockState(changed: (unlocked: boolean) => void): () => void {
    const origin = location.origin;
    const receive = (event: MessageEvent) => {
        if (!event.isTrusted || !fromThisWindow(event) || event.origin !== origin || !object(event.data) ||
            event.data.kwConnect !== 'state') return;
        if (event.data.action === 'database-locked') changed(false);
        else if (event.data.action === 'database-unlocked') changed(true);
    };
    addEventListener('message', receive);
    // Either side can finish loading first. The connector also announces its
    // initial state when it starts listening.
    window.postMessage({ kwConnect: 'get-state' }, origin);
    return () => removeEventListener('message', receive);
}

interface PendingRequest {
    id: string;
    attempt: string;
    request: Record<string, unknown>;
    payload: Record<string, unknown>;
    deadline: number;
    receipted: boolean;
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
    retry?: ReturnType<typeof setInterval>;
}

export interface ConnectBridge {
    request(request: any, deadline?: number): Promise<any>;
    reset(reason?: string): void;
    dispose(): void;
    onAttention: () => void;
    onLocked: () => void;
}

/** Same-window adapter to the application's existing, encrypted Connect endpoint. */
export class AppBridge {
    private live = true;
    private port = uuid();
    private pending?: PendingRequest;
    private completed?: { request: string; payload: Record<string, unknown>; deadline: number };
    onAttention = () => {};
    onLocked = () => {};
    constructor(private origin = location.origin, private websiteOrigin?: string,
        private readonly capabilities = documentCapabilities) { addEventListener('message', this.receive); }

    private receive = (event: MessageEvent) => {
        if (!event.isTrusted || !fromThisWindow(event) || event.origin !== this.origin || !object(event.data) ||
            event.data.kwConnect !== 'response' || event.data.kwConnection !== this.port) return;
        const response = event.data;
        if (response.action === 'attention-required') { this.onAttention(); return; }
        if (response.action === 'database-locked') { this.onLocked(); this.reset('KeeWebX is locked.'); return; }
        if (response.action === 'database-unlocked') return;
        const pending = this.pending;
        if (!pending) return;
        if ((pending.receipted || response.kwRequest !== undefined) &&
            (response.kwRequest !== pending.id || response.kwAttempt !== pending.attempt)) return;
        const matches = pending.request.action === 'ping'
            ? response.data === pending.request.data || response.action === 'ping'
            : response.action === pending.request.action;
        if (!matches) return;
        if (Date.now() >= pending.deadline) { this.reset('The KeeWebX request expired.'); return; }
        this.pending = undefined;
        clearTimeout(pending.timer); clearInterval(pending.retry);
        if (response.kwReceipt === 1 && response.kwRequest === pending.id) this.capabilities.receipts = true;
        if (response.kwReceipt === 1 && response.kwRequest === pending.id) {
            this.completed = { request: JSON.stringify(pending.request), payload: pending.payload, deadline: pending.deadline };
        }
        const { kwConnect, kwConnection, kwRequest, kwAttempt, kwReceipt, ...wire } = response;
        pending.resolve(wire);
    };

    request(request: any, deadline = Date.now() + 65000): Promise<any> {
        return this.send(request, deadline);
    }

    /** Revalidate the original App receipt; never perform a fresh field read. */
    replay(request: unknown, deadline: number): Promise<unknown> {
        const saved = this.completed;
        if (!this.capabilities.receipts || !saved || saved.deadline !== deadline || saved.request !== JSON.stringify(request)) {
            return Promise.reject(new Error('The App request receipt is no longer available. Find accounts again.'));
        }
        return this.send(request, deadline, { ...saved.payload, kwAttempt: uuid() });
    }

    private send(request: any, deadline: number, previous?: Record<string, unknown>): Promise<any> {
        if (!this.live) return Promise.reject(new Error('The connection is closed.'));
        if (!object(request) || !ACTIONS.has(request.action) || JSON.stringify(request).length > 262144) return Promise.reject(new Error('Unsupported Connect request.'));
        if (this.pending) return Promise.reject(new Error('KeeWebX is processing another request.'));
        if (deadline <= Date.now()) return Promise.reject(new Error('The request expired.'));
        return new Promise((resolve, reject) => {
            const id = previous ? String(previous.kwRequest) : uuid();
            const attempt = previous ? String(previous.kwAttempt) : uuid();
            const snapshot = { ...request };
            const payload = previous ?? { ...snapshot, kwConnect: 'request', kwConnection: this.port, kwWebsiteOrigin: this.websiteOrigin, kwRequest: id, kwAttempt: attempt, kwDeadline: deadline };
            const pending: PendingRequest = { id, attempt, request: snapshot, payload, deadline, resolve, reject, receipted: this.capabilities.receipts,
                timer: undefined as unknown as ReturnType<typeof setTimeout> };
            pending.timer = setTimeout(() => { if (this.pending === pending) this.reset('The KeeWebX Connect request timed out.'); }, deadline - Date.now());
            this.pending = pending;
            // A same-window ping has no side effects and can race listener
            // startup. Never retry other operations without receipt support.
            if (pending.receipted || snapshot.action === 'ping') pending.retry = setInterval(() => {
                if (this.pending !== pending || !this.live || Date.now() >= pending.deadline) { clearInterval(pending.retry); return; }
                try { window.postMessage(pending.payload, this.origin); }
                catch { this.reset('The App connection could not send this request.'); }
            }, 750);
            try { window.postMessage(payload, this.origin); }
            catch (error) {
                this.pending = undefined; clearTimeout(pending.timer); clearInterval(pending.retry);
                reject(error instanceof Error ? error : new Error('The App connection could not send this request.'));
            }
        });
    }

    reset(reason = 'The connection was reset.'): void {
        if (!this.live) return;
        // Matching disconnection cancels an old app prompt and advances the app's
        // transport generation before a new owner/handshake can be admitted.
        const port = this.port;
        this.completed = undefined;
        this.port = uuid();
        const pending = this.pending;
        this.pending = undefined;
        if (pending) {
            clearTimeout(pending.timer); clearInterval(pending.retry);
            pending.reject(new Error(reason));
        }
        try { window.postMessage({ kwConnect: 'disconnected', kwConnection: port }, this.origin); } catch {}
    }

    dispose(): void { this.reset(); this.live = false; removeEventListener('message', this.receive); }
}
