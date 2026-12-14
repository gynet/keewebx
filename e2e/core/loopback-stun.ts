import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';

// The isolated browsers cannot reliably resolve each other's mDNS host names.
// Answer only IPv4 STUN Binding requests from this machine (RFC 8489 §14.2).
// This socket never relays data and is only used by the mixed-engine test.
export async function startLoopbackStun() {
    const local = new Set(Object.values(networkInterfaces()).flat().map(ip => ip?.address));
    const socket = createSocket('udp4');
    const cookie = 0x2112a442;
    socket.on('message', (request, peer) => {
        if (!local.has(peer.address) || request.length < 20 || request.readUInt16BE(0) !== 0x0001 ||
            request.readUInt16BE(2) !== request.length - 20 || request.readUInt32BE(4) !== cookie) return;

        const response = Buffer.alloc(32);
        response.writeUInt16BE(0x0101, 0); // Binding success
        response.writeUInt16BE(12, 2);
        request.copy(response, 4, 4, 20); // Cookie and transaction ID
        response.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
        response.writeUInt16BE(8, 22);
        response[25] = 1; // IPv4
        response.writeUInt16BE(peer.port ^ (cookie >>> 16), 26);
        peer.address.split('.').forEach((octet, i) => {
            response[28 + i] = Number(octet) ^ request[4 + i];
        });
        socket.send(response, peer.port, peer.address);
    });
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    return { url: `stun:127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}
