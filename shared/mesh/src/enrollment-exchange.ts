import { check, isDigest } from '@keewebx/crypto';
import type { Enrollment } from './enrollment';
import { maxMembers, type MembershipCheckpoint, type SignedMembership } from './membership';

// The transport pins the authenticated peer. No message may select a vault,
// device, destination or role. The owner alone decides which grant to sign.
interface Endpoint {
    send(fields: string[], bytes?: ArrayBuffer): Promise<void>;
    end(): Promise<void>;
    finish(): void;
}

// A complete v1 list of 64 members needs less than 24 KiB, even with
// full-length signatures and all compatible capabilities enabled.
const limit = 24 * 1024;
const validProof = (proof: string) => /^[0-9a-f]{128}$/.test(proof);

function encodeList({ version, vaultId, ownerKey, epoch, previousDigest, members, signature }: SignedMembership) {
    const data = [version, vaultId, ownerKey, epoch, previousDigest,
        members.map(m => [m.deviceId, m.proof, m.capabilities]), signature];
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    check(bytes.length <= limit, 'enrollment size');
    return bytes.buffer;
}

// Validate framing here. The challenge verifier checks the owner signature,
// members, grant combinations and digest before installing any of these data.
function decodeList(bytes: ArrayBuffer): SignedMembership {
    check(bytes.byteLength > 0 && bytes.byteLength <= limit, 'enrollment size');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const data: unknown = JSON.parse(text);
    check(Array.isArray(data) && data.length === 7, 'enrollment list');
    const [version, vaultId, ownerKey, epoch, previousDigest, entries, signature] = data;
    check(Array.isArray(entries) && entries.length <= maxMembers, 'enrollment members');
    const members = entries.map((entry: unknown) => {
        check(Array.isArray(entry) && entry.length === 3, 'enrollment member');
        const [deviceId, proof, capabilities] = entry;
        return { deviceId, proof, capabilities };
    });
    return { version, vaultId, ownerKey, epoch, previousDigest, members, signature };
}

/** The owner must persist the grant before replying. A lost reply does not
 * undo that decision. A new authenticated request can recover the same grant.
 */
export function offerMembership(endpoint: Endpoint, approve: (request: string, proof: string) => Promise<Enrollment>) {
    let phase: 'request' | 'signing' | 'receipt' | 'done' = 'request';
    let digest: string;
    return {
        async message(fields: string[], bytes?: ArrayBuffer) {
            const [kind, value, proof] = fields;
            check(!bytes, 'enrollment frame');
            if (phase === 'request') {
                check(kind === 'enroll' && fields.length === 3 && isDigest(value) && validProof(proof), 'enrollment request');
                phase = 'signing';
                const answer = await approve(value, proof);
                digest = answer.digest;
                phase = 'receipt';
                return endpoint.send(['list', digest, answer.signature], encodeList(answer.list));
            }
            check(phase === 'receipt' && kind === 'installed' && fields.length === 2 && value === digest, 'enrollment receipt');
            phase = 'done';
            await endpoint.end();
        }
    };
}

/** Acknowledge only after durable installation, never on message arrival. */
export function requestMembership(endpoint: Endpoint, request: string, proof: string,
    install: (reply: Enrollment) => Promise<MembershipCheckpoint>) {
    let phase: 'starting' | 'list' | 'saving' | 'end' | 'done' = 'starting';
    return {
        async ready() {
            check(phase === 'starting' && isDigest(request) && validProof(proof), 'enrollment request');
            phase = 'list';
            await endpoint.send(['enroll', request, proof]);
        },
        async message(fields: string[], bytes?: ArrayBuffer) {
            const [kind, digest, signature] = fields;
            if (phase === 'list') {
                check(kind === 'list' && fields.length === 3 && isDigest(digest) && validProof(signature) && bytes,
                    'enrollment response');
                phase = 'saving';
                const result = await install({ list: decodeList(bytes), digest, signature });
                check(result.digest === digest, 'enrollment checkpoint');
                phase = 'end';
                return endpoint.send(['installed', digest]);
            }
            check(phase === 'end' && kind === 'end' && fields.length === 1 && !bytes, 'enrollment end');
            phase = 'done';
            endpoint.finish();
        }
    };
}
