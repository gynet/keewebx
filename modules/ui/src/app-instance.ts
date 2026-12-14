export const APP_INSTANCE_MARK = 'keewebx-app-instance-v1';
export type AppInstanceState = 'checking' | 'primary' | 'secondary' | 'error';

export function appInstanceLock(namespace: string): string {
    // localStorage and IndexedDB share one file list across paths. Keep the
    // existing root lock name so an open root deployment still owns its data.
    return `${APP_INSTANCE_MARK}:/:${namespace}`;
}

/** Browser-owned lifetime exclusivity. Silence and elapsed time never transfer ownership. */
export class AppInstance {
    private attempt = 0;
    private controller?: AbortController;
    private release?: () => void;
    private lifetime?: Promise<void>;
    private current: AppInstanceState = 'checking';
    private visible = typeof document === 'undefined' || !document.hidden;
    private recoveryAvailable = true;

    constructor(readonly name: string, private locks: Pick<LockManager, 'request'>,
        private changed: (state: AppInstanceState) => void) {}

    get state(): AppInstanceState { return this.current; }
    get primary(): boolean { return this.current === 'primary' && !!this.controller && !this.controller.signal.aborted && !!this.release; }

    start(): void {
        this.updateVisibility(typeof document === 'undefined' || !document.hidden);
        this.acquire();
    }

    private acquire(): void {
        if (this.controller) return;
        const attempt = ++this.attempt;
        const controller = this.controller = new AbortController();
        this.change('checking');
        const current = () => attempt === this.attempt && !controller.signal.aborted;
        const hold = async () => {
            if (!current()) return;
            const lifetime = this.lifetime = new Promise<void>(resolve => { this.release = resolve; });
            this.change('primary');
            await lifetime;
        };
        const failed = (error: unknown) => {
            if (!current()) return;
            // WebKit may release a held lock on suspension and deliver its
            // AbortError after the foreground events. Retry once per visible
            // episode, through normal browser arbitration; never steal a lock.
            const recover = this.current === 'primary' && this.visible && this.recoveryAvailable &&
                error instanceof Error && error.name === 'AbortError';
            this.stop();
            if (recover) {
                this.recoveryAvailable = false;
                this.acquire();
            } else this.change('error');
        };
        // Web Locks forbids combining ifAvailable with an AbortSignal. The
        // immediate attempt is fenced by its epoch; only the queued wait aborts.
        void this.locks.request(this.name, { mode: 'exclusive', ifAvailable: true }, async lock => {
            if (!current()) return;
            if (lock) { await hold(); return; }
            this.change('secondary');
            // A queued exclusive request takes over only when the browser
            // releases the owner. It does not probe or time out the owner.
            void this.locks.request(this.name, { mode: 'exclusive', signal: controller.signal }, async granted => {
                if (granted) await hold();
            }).catch(failed);
        }).catch(failed);
    }

    pageHide(persisted: boolean): void {
        this.updateVisibility(false);
        // Keep ownership if the browser preserves it. If suspension releases
        // the lock, its rejection fences this attempt before any reacquisition.
        if (persisted && this.current === 'primary') return;
        this.stop();
    }

    visibility(visible: boolean): void {
        this.updateVisibility(visible);
        // Background duplicates should not take over while the original tab
        // reloads. A primary keeps ownership regardless of visibility.
        if (this.current === 'primary') return;
        if (visible) this.acquire(); else this.stop();
    }

    attachClient(clientId: string): void {
        if (!/^[a-zA-Z0-9{}-]{1,128}$/.test(clientId) || this.current !== 'primary' || !this.lifetime || !this.controller) return;
        const attempt = this.attempt, lifetime = this.lifetime;
        // LockInfo.clientId and WindowClient.id are different browser IDs.
        // An auxiliary lifetime lock binds the real WindowClient ID to the
        // same browser context as the primary lock, without a stored owner map.
        void this.locks.request(`${this.name}:client:${encodeURIComponent(clientId)}`, { mode: 'exclusive', ifAvailable: true }, async lock => {
            if (lock && attempt === this.attempt && this.controller && this.current === 'primary') await lifetime;
        }).catch(() => {});
    }

    stop(): void {
        ++this.attempt;
        this.controller?.abort(); this.controller = undefined;
        this.release?.(); this.release = undefined;
        this.lifetime = undefined;
    }

    private updateVisibility(visible: boolean): void {
        if (visible && !this.visible) this.recoveryAvailable = true;
        this.visible = visible;
    }

    private change(state: AppInstanceState): void {
        this.current = state;
        this.changed(state);
    }
}
