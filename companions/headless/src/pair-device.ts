import { pair, type PairFailure } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { pairTerminal } from './pair-terminal';
import type { openProfile } from './profile';

type Outcome = 'paired' | 'cancelled' | 'save-failed' | 'unconfirmed' | PairFailure;

// Match the browser's discovery services. A running node can also supply
// a callback for requesting a temporary relay after direct negotiation fails.
export function pairingNetwork(): Network {
    return {
        relays: ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'],
        stun: ['stun:stun.l.google.com:19302']
    };
}

export async function issueInvitation(transport: PairTransport, profile: Awaited<ReturnType<typeof openProfile>>,
    terminal: ReturnType<typeof pairTerminal>, signal: AbortSignal, network = pairingNetwork(),
    deviceName?: string): Promise<Outcome> {
    if (signal.aborted) return 'cancelled';
    const attempt = new AbortController();
    const done = Promise.withResolvers<Outcome>();
    let job: Awaited<ReturnType<typeof pair>> | undefined;
    let saved = false;
    const current = () => !signal.aborted && !attempt.signal.aborted;
    function finish(result: Outcome) {
        if (attempt.signal.aborted) return;
        attempt.abort();
        done.resolve(saved && result !== 'paired' ? 'unconfirmed' : result);
    }
    function cancel() { finish('cancelled'); }
    signal.addEventListener('abort', cancel, { once: true });
    try {
        profile.ensureCurrent();
        job = await pair(transport, profile.local, 'device', network, undefined, {
            current, role: 'headless', deviceName,
            invite: terminal.invite,
            compare(code) {
                void terminal.confirm(code, attempt.signal).then(async confirmed => {
                    if (!confirmed || !current()) return cancel();
                    profile.ensureCurrent();
                    await job?.accept?.();
                }).catch(() => finish('interrupted'));
            },
            async paired(peer) {
                try {
                    await profile.save(peer, current);
                    saved = true;
                } catch (error) {
                    finish('save-failed');
                    throw error;
                }
            },
            complete() { finish('paired'); },
            failed(reason) { finish(reason ?? 'interrupted'); }
        });
        return await done.promise;
    } finally {
        signal.removeEventListener('abort', cancel);
        attempt.abort();
        job?.stop();
    }
}
