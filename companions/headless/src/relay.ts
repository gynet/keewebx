import { checkTurn, createTurnGrant, type TurnGrant } from '@keewebx/p2p/transport';

const endpoint = 'https://beta.keewebx.app/api/headless/turn';
type RequestRelay = (url: string, init: RequestInit & { cache: 'no-store' }) => Promise<Response>;

interface Pending {
    controller: AbortController;
    result: Promise<TurnGrant>;
    waiters: number;
}

// One in-memory grant serves pairing and all paired peers in this process.
// There is no timer to refresh it. Only a new failed negotiation can do so.
export class NodeRelay {
    private grant?: TurnGrant;
    private pending?: Pending;
    private retryAt = 0;
    private closed = false;

    constructor(private log: (message: string) => void, private post: RequestRelay = fetch) {}

    [Symbol.dispose]() {
        this.closed = true;
        this.pending?.controller.abort();
        this.grant?.revoke();
    }

    private async issue(controller: AbortController) {
        const { signal } = controller;
        const start = Date.now();
        const timer = setTimeout(() => controller.abort(), 12_000);
        let limited = false;
        try {
            signal.throwIfAborted();
            const response = await this.post(endpoint, {
                method: 'POST', headers: { 'X-KeeWebX-Relay': 'headless-v1' },
                cache: 'no-store', redirect: 'error', signal
            });
            if (!response.ok) {
                limited = response.status === 429;
                throw Error('Relay unavailable');
            }
            const data: unknown = await response.json();
            signal.throwIfAborted();
            if (!data || typeof data !== 'object' ||
                !('ttl' in data) || typeof data.ttl !== 'number' || !Number.isInteger(data.ttl) || data.ttl <= 0 || data.ttl > 600 ||
                !('url' in data) || typeof data.url !== 'string' ||
                !('username' in data) || typeof data.username !== 'string' ||
                !('credential' in data) || typeof data.credential !== 'string') throw Error('Invalid response');
            this.grant = createTurnGrant({
                kind: 'keewebx', url: data.url, username: data.username, credential: data.credential,
                expiresAt: start + data.ttl * 1000
            });
            return this.grant;
        } catch {
            if (!this.closed && this.pending?.controller === controller) {
                this.retryAt = Date.now() + (limited ? 600_000 : 60_000);
                this.log(limited ? 'KeeWebX Relay limit reached.' : 'KeeWebX Relay unavailable.');
            }
            throw Error('Relay unavailable');
        } finally {
            clearTimeout(timer);
            if (this.pending?.controller === controller) this.pending = undefined;
        }
    }

    readonly request = async (signal: AbortSignal): Promise<TurnGrant> => {
        signal.throwIfAborted();
        if (this.closed || Date.now() < this.retryAt) throw Error('Relay unavailable');
        this.log('Direct connection failed. Trying KeeWebX Relay.');
        if (this.grant) {
            if (!this.grant.signal.aborted && Date.now() < this.grant.expiresAt) {
                checkTurn(this.grant);
                return this.grant;
            }
            this.grant.revoke();
            this.grant = undefined;
        }
        if (!this.pending) {
            const controller = new AbortController();
            const result = Promise.resolve().then(() => this.issue(controller));
            this.pending = { controller, result, waiters: 0 };
        }
        const pending = this.pending;
        pending.waiters++;
        const cancelled = Promise.withResolvers<never>();
        const cancel = () => {
            cancelled.reject(signal.reason);
            // Losing a single peer must not cancel another peer's request.
            if (--pending.waiters === 0 && this.pending === pending) {
                this.pending = undefined;
                pending.controller.abort();
            }
        };
        signal.addEventListener('abort', cancel, { once: true });
        try {
            const grant = await Promise.race([pending.result, cancelled.promise]);
            signal.throwIfAborted();
            checkTurn(grant);
            return grant;
        } finally {
            signal.removeEventListener('abort', cancel);
        }
    };
}
