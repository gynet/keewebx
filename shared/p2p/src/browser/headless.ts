// Only use the data channel implementation. Never install media or window
// globals in the CLI, or change what the browser adapter uses.
import { RTCPeerConnection as Peer } from 'werift';
import { rtcTransport } from './trystero';

// WebRTC implementations differ in media methods and event overloads. The
// same adapter verifies each actual connection and route in both runtimes.
export const { transport: headlessTransport } = rtcTransport(Peer as unknown as typeof RTCPeerConnection);
