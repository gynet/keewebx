// Only use the data channel implementation. Never install media or window
// globals in the CLI, or change what the browser adapter uses.
import { RTCPeerConnection as Peer } from 'werift';
import { rtcTransport } from './trystero';

class NativePeer extends Peer {
    override getConfiguration() {
        const snapshot = super.getConfiguration();
        // Werift clones servers with object spread. Restore the non-enumerable
        // getters from the *applied* config so room checks see the live grant,
        // including revocation, without making a serializable copy of it.
        this.config.iceServers.forEach((server, index) => {
            for (const field of ['username', 'credential']) {
                const descriptor = Object.getOwnPropertyDescriptor(server, field);
                if (descriptor?.get && !descriptor.enumerable) {
                    Object.defineProperty(snapshot.iceServers[index], field, descriptor);
                }
            }
        });
        return snapshot;
    }
}

// WebRTC implementations differ in media methods and event overloads. The
// same adapter verifies each actual connection and route in both runtimes.
export const headlessPeer = NativePeer as unknown as typeof RTCPeerConnection;
export const { transport: headlessTransport } = rtcTransport(headlessPeer);

export function createHeadlessTransport(onRelay: () => void, onDirect?: () => void) {
    return rtcTransport(headlessPeer, onRelay, onDirect).transport;
}
