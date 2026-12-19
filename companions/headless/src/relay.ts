import { checkTurn, createHeadlessTurnGrant, type TurnGrant } from '@keewebx/p2p/transport';

const endpoint = 'https://beta.keewebx.app/api/headless/turn';
// Budget for the relayed listing (75 s) and one snapshot (90 s).
const minimumRemainingMs = 75_000 + 90_000;
type RequestRelay = (url: string, init: RequestInit & { cache: 'no-store' }) => Promise<Response>;

export type RelayEvent = (
    { action: 'issued' | 'renewed' | 'reused'; expiresAt: number; ttlSeconds?: number } |
    { action: 'limited' | 'unavailable'; retryAt: number }
) & { durationMs?: number };

interface Pending {
    controller: AbortController;
    result: Promise<TurnGrant>;
    waiters: number;
}

// Only a failed direct negotiation requests a lease. A replacement serves
// new sessions while transfers already in progress keep their original lease.
export class NodeRelay {
    private grant?: TurnGrant;
    private readonly live = new Set<TurnGrant>();
    private pending?: Pending;
    private retryAt = 0;
    private closed = false;

    constructor(private log: (message: string) => void, private post: RequestRelay = fetch,
        private diagnostic?: (event: RelayEvent) => void) {}

    [Symbol.dispose]() {
        this.closed = true;
        this.pending?.controller.abort();
        for (const grant of this.live) grant.revoke();
    }

    private report(event: RelayEvent) {
        try { this.diagnostic?.(event); }
        catch { /* A diagnostic sink cannot invalidate a working route. */ }
    }

    private async issue(controller: AbortController) {
        const { signal } = controller;
        const start = Date.now();
        const requested = performance.now();
        const duration = () => Math.round(performance.now() - requested);
        const timer = setTimeout(() => controller.abort(), 12_000);
        let limited = false;
        try {
            signal.throwIfAborted();
            const response = await this.post(endpoint, {
                method: 'POST', headers: { 'X-KeeWebX-Relay': 'headless-v2' },
                cache: 'no-store', redirect: 'error', signal
            });
            if (!response.ok) {
                limited = response.status === 429;
                throw Error('Relay unavailable');
            }
            const data: unknown = await response.json();
            signal.throwIfAborted();
            if (!data || typeof data !== 'object' ||
                !('ttl' in data) || typeof data.ttl !== 'number' || !Number.isInteger(data.ttl) ||
                data.ttl <= 0 || data.ttl > 86_400 ||
                !('url' in data) || typeof data.url !== 'string' ||
                !('username' in data) || typeof data.username !== 'string' ||
                !('credential' in data) || typeof data.credential !== 'string') throw Error('Invalid response');
            const expiresAt = start + data.ttl * 1000;
            if (expiresAt - Date.now() <= minimumRemainingMs) throw Error('Short lease');
            const grant = createHeadlessTurnGrant({
                kind: 'keewebx', url: data.url, username: data.username, credential: data.credential, expiresAt
            });
            const action = this.grant ? 'renewed' : 'issued';
            this.live.add(grant);
            grant.signal.addEventListener('abort', () => this.live.delete(grant), { once: true });
            this.grant = grant;
            this.report({ action, expiresAt, ttlSeconds: data.ttl, durationMs: duration() });
            return grant;
        } catch {
            if (!this.closed && this.pending?.controller === controller) {
                this.retryAt = Date.now() + (limited ? 600_000 : 60_000);
                this.report({ action: limited ? 'limited' : 'unavailable', retryAt: this.retryAt, durationMs: duration() });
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
        if (this.grant && !this.grant.signal.aborted) {
            const remaining = this.grant.expiresAt - Date.now();
            if (remaining > minimumRemainingMs) {
                checkTurn(this.grant);
                this.report({ action: 'reused', expiresAt: this.grant.expiresAt });
                return this.grant;
            }
            if (remaining <= 0) this.grant.revoke();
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
