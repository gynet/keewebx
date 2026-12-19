import type { networkSession } from './host';

type Session = Pick<ReturnType<typeof networkSession>, 'signal' | 'pair'>;

export type CatalogProgress =
    | { kind: 'connecting' }
    | { kind: 'invite'; text: string }
    | { kind: 'compare'; code: string; accept?: () => void };

// Keep the runtime's management slot until both editors have a resumable
// step. Closing the session also ends a wait in which no peer ever arrived.
export function inviteEditor(session: Session, invitation: string | undefined, show: (view: CatalogProgress) => void) {
    const { signal } = session;
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
        let active = true;
        let submitted = false;
        let handle: Awaited<ReturnType<Session['pair']>> | undefined;
        let comparison: string | undefined;
        function accept() {
            if (!active || submitted || !handle?.accept) return;
            submitted = true;
            show({ kind: 'connecting' });
            void handle.accept().catch(failed);
        }
        function reveal() {
            if (!active || !handle || !comparison) return;
            show({ kind: 'compare', code: comparison, accept: handle.accept ? accept : undefined });
        }
        const stop = () => {
            active = false;
            signal.removeEventListener('abort', canceled);
        };
        function canceled() { stop(); handle?.stop(); reject(signal.reason); }
        function failed() { stop(); reject(Error('catalog invitation failed')); }
        signal.addEventListener('abort', canceled, { once: true });
        void session.pair(invitation, {
            invite(text) { if (active && !comparison) show({ kind: 'invite', text }); },
            compare(code) {
                if (!active || comparison) return;
                comparison = code;
                reveal();
            },
            complete() { stop(); resolve(); },
            failed
        }).then(job => {
            if (!active) job.stop();
            else { handle = job; reveal(); }
        }, failed);
    });
}
