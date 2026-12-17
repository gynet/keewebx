import { check, nonce, isDigest } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { connect, type Session } from '@keewebx/p2p/session';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { clearRemoval, devices, deviceIdentity, hasGrant, inbox, pendingRemovals, withdraw, type Device, type Removal } from './store';

export type Disconnected = (device: Device, fileId?: string) => void;
export interface GrantCheck { key: string; scope: string; current(): boolean }
type Request = Removal & { probe?: GrantCheck };

// Each device listens on a different address. Two idle listeners never make
// a WebRTC connection. Only a notice or a stale grant check joins the peer's room.
export class RemovalDelivery {
    private next = 0;
    private generation = 0;
    private listening = false;
    private sessions = new Map<string, () => void>();

    // A grant transaction can enqueue an outbound notice while the inbound
    // listeners are idle. Re-scan the queue without dropping those listeners.
    wake() {
        this.next = 0;
    }

    reset() {
        this.generation++;
        this.listening = false;
        this.next = 0;
        for (const stop of this.sessions.values()) stop();
        this.sessions.clear();
    }

    tick(transport: PairTransport, network: Network, allowed: () => boolean, listen: () => boolean,
        probe: GrantCheck | undefined, changed: Disconnected) {
        const listening = listen();
        if (this.listening && !listening) this.reset();
        if (!this.listening && listening) this.next = 0;
        this.listening = listening;
        if (!probe && Date.now() < this.next) return;
        this.next = Infinity;
        const generation = this.generation;
        const current = () => generation === this.generation && allowed();
        const retry = () => {
            if (current()) this.next = Math.min(this.next, Date.now() + 5000);
        };
        void this.start(transport, network, current, listen, probe, changed, retry).catch(retry);
    }

    private async start(transport: PairTransport, network: Network, current: () => boolean, listen: () => boolean,
        probe: GrantCheck | undefined, changed: Disconnected, retry: () => void) {
        const notices = await pendingRemovals();
        if (!current() || (!notices.length && !listen())) return;
        const paired = await devices();
        if (!current() || (!notices.length && !paired.length)) return;
        const me = await deviceIdentity();
        const join = async (address: string, key: string, incoming?: Device, outgoing?: Request) => {
            if (!current() || this.sessions.has(address)) return;
            const room = await route(address, network, 'notice');
            if (!current() || this.sessions.has(address)) return;
            const active = () => current() && (!outgoing?.probe || outgoing.probe.current()) && (!incoming || listen()) && (!outgoing || Date.now() < outgoing.expires);
            let session: Session, timer: number | undefined, handled = false;
            const stop = () => {
                if (this.sessions.get(address) !== stop) return;
                clearTimeout(timer);
                this.sessions.delete(address);
                void session.close();
                retry();
            };
            session = connect(transport, room, me, 'notice-v1', key, {
                check: () => check(active(), 'inactive'),
                async ready() {
                    clearTimeout(timer);
                    timer = window.setTimeout(stop, 30000);
                    if (outgoing) await session.send([outgoing.probe ? 'check' : 'remove', outgoing.token, outgoing.scope]);
                },
                async message(fields, bytes) {
                    const [kind, token, scope] = fields;
                    check(!handled && !bytes && isDigest(token), 'notice');
                    handled = true;
                    if (incoming) {
                        check(fields.length === 3 && (scope === '' || isDigest(scope)), 'scope');
                        if (kind === 'check' && scope) {
                            const known = await hasGrant(incoming, scope);
                            return session.send([known ? 'present' : 'absent', token]);
                        }
                        check(kind === 'remove', 'action');
                        const id = await withdraw(incoming, scope, active);
                        if (!current()) return;
                        if (!scope || id) changed(incoming, id);
                        // The sender closes after persisting the acknowledgement.
                        await session.send(['ack', token]);
                    } else {
                        check(outgoing && fields.length === 2 && token === outgoing.token, 'receipt');
                        if (outgoing.probe) {
                            check(kind === 'present' || kind === 'absent', 'response');
                            const device = paired.find(d => d.key === key);
                            if (kind === 'absent' && device) {
                                const id = await withdraw(device, outgoing.scope, active);
                                if (current() && id) changed(device, id);
                            }
                        } else {
                            check(kind === 'ack', 'receipt');
                            await clearRemoval(outgoing);
                        }
                        stop();
                    }
                },
                closed: stop
            });
            if (outgoing) timer = window.setTimeout(stop, 60000);
            this.sessions.set(address, stop);
        };
        for (const notice of notices) {
            if (!current()) return;
            const device = paired.find(d => d.key === notice.key);
            if (notice.expires <= Date.now() || (notice.address ? !!device : !device)) {
                await clearRemoval(notice);
                continue;
            }
            const address = notice.address || await inbox(device!, notice.key);
            await join(address, notice.key, undefined, notice);
        }
        if (probe?.current()) {
            const device = paired.find(d => d.key === probe.key);
            if (device) await join(await inbox(device, probe.key), probe.key, undefined, {
                key: probe.key, scope: probe.scope, token: nonce(), expires: Date.now() + 60000, probe
            });
        }
        if (listen()) for (const device of paired) {
            await join(await inbox(device, me.publicKey), device.key, device);
        }
    }
}
