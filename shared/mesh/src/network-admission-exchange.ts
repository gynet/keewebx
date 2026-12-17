import { check, isDigest, type Identity } from '@keewebx/crypto';
import { admitDevice, requestAdmission, type AdmissionOffer } from './network-admission';
import type { PrivateNetwork } from './network';
import type { NetworkStore } from './network-store';
import { maxRosterBytes, type NetworkMember, type NetworkPin } from './network-roster';

interface Endpoint {
    check(): void;
    send(fields: string[], bytes?: ArrayBuffer, beforeDispatch?: () => Promise<void>): Promise<void>;
    end(): Promise<void>;
    finish(): void;
}

/** Each frame is signed by the pinned peer over a fresh session transcript.
 * A saved invitation, old list or standalone member proof cannot bootstrap
 * an unauthenticated session. The administrator never reads a peer-supplied role.
 */
export function offerAdmission(endpoint: Endpoint, network: PrivateNetwork, offer: AdmissionOffer, peer: string) {
    let phase: 'start' | 'proof' | 'install' | 'done' = 'start';
    let digest: string;
    return {
        async ready() {
            check(phase === 'start', 'admission started');
            phase = 'proof';
            await endpoint.send(['offer', offer.networkId, String(offer.joined), offer.previousDigest, offer.salt]);
        },
        async message(fields: string[], bytes?: ArrayBuffer) {
            check(!bytes && fields.length === (phase === 'proof' ? 3 : 2), 'admission frame');
            if (phase === 'proof') {
                check(fields[0] === 'proof', 'admission proof');
                const head = await admitDevice(network, offer, peer,
                    { proof: fields[1], discoveryKey: fields[2] }, endpoint.check);
                const data = new TextEncoder().encode(JSON.stringify(head.list));
                check(data.byteLength <= maxRosterBytes, 'admission size');
                digest = head.digest;
                phase = 'install';
                return endpoint.send(['roster', digest], data.buffer);
            }
            check(phase === 'install' && fields[0] === 'installed' && fields[1] === digest, 'admission receipt');
            phase = 'done';
            await endpoint.end();
        }
    };
}

export function receiveAdmission(endpoint: Endpoint, local: Identity, adminKey: string,
    role: NetworkMember['role'], commitment: string, storage: (pin: NetworkPin) => NetworkStore,
    discoveryKey: string) {
    let phase: 'offer' | 'roster' | 'end' | 'done' = 'offer';
    let request: Awaited<ReturnType<typeof requestAdmission>>;
    let checkReceipt: () => Promise<void>;
    return {
        async message(fields: string[], bytes?: ArrayBuffer) {
            check(phase !== 'done' && fields[0] === phase, 'admission phase');
            if (phase === 'offer') {
                const [, networkId, version, previousDigest, salt] = fields;
                const joined = Number(version);
                check(fields.length === 5 && !bytes && String(joined) === version && isDigest(networkId),
                    'admission offer');
                const pin = Object.freeze({ networkId, adminKey });
                request = await requestAdmission({ ...pin, role, joined, previousDigest, salt },
                    commitment, local, storage(pin), endpoint.check, discoveryKey);
                phase = 'roster';
                return endpoint.send(['proof', request.proof, request.discoveryKey]);
            }
            if (phase === 'roster') {
                check(fields.length === 2 && isDigest(fields[1]) && bytes && bytes.byteLength > 0 &&
                    bytes.byteLength <= maxRosterBytes, 'admission roster');
                const list = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
                checkReceipt = await request.install(list, fields[1]);
                phase = 'end';
                return endpoint.send(['installed', fields[1]], undefined, checkReceipt);
            }
            check(fields.length === 1 && !bytes, 'admission end');
            await checkReceipt();
            phase = 'done';
            endpoint.finish();
        }
    };
}
