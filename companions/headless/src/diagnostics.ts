import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { storageErrorCodes } from './errors';
import { requirePrivate } from './files';

const events = [
    'node.started', 'node.listening', 'node.stopped', 'node.failed', 'node.sleep_gap', 'node.network_changed',
    'profile.unpaired',
    'storage.opened', 'storage.failed', 'pairing.started', 'pairing.paired', 'pairing.failed',
    'discovery.started', 'discovery.negotiating', 'discovery.unavailable', 'discovery.timeout',
    'discovery.retry', 'discovery.idle', 'discovery.reconnected', 'discovery.rate_limited',
    'webrtc.direct', 'webrtc.relay', 'relay.issued', 'relay.reused', 'relay.renewed',
    'relay.limited', 'relay.unavailable', 'peer.online', 'peer.offline', 'peer.sleep_gap',
    'peer.disconnected', 'peer.interrupted', 'heartbeat.sent', 'heartbeat.ack',
    'heartbeat.timeout', 'heartbeat.failed', 'snapshot.requested', 'snapshot.declined',
    'snapshot.timeout', 'snapshot.saved', 'snapshot.unchanged', 'snapshot.failed',
    'snapshot.confirmed', 'snapshot.confirmation_failed'
] as const;
const reasons = [
    ...storageErrorCodes, 'relay', 'peer', 'timeout', 'expired', 'handshake', 'interrupted',
    'cancelled', 'save-failed', 'unconfirmed', 'terminal'
] as const;

interface Details {
    durationMs?: number;
    retryMs?: number;
    expiresInMs?: number;
    ttlSeconds?: number;
    reason?: typeof reasons[number];
}

export type Diagnostic = (event: typeof events[number], details?: Details) => void;

const maxBytes = 512 * 1024;
const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function append(file: string, previous: string, line: string) {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info) {
        requirePrivate(info);
        if (info.size + line.length > maxBytes) {
            const old = lstatSync(previous, { throwIfNoEntry: false });
            if (old) requirePrivate(old);
            renameSync(file, previous);
        }
    }
    const fd = openSync(file, flags, 0o600);
    try {
        const stat = fstatSync(fd);
        requirePrivate(stat);
        // Only ASCII constants, decimal numbers and UTC timestamps reach this point.
        if (stat.size + line.length > maxBytes || writeSync(fd, line) !== line.length) {
            throw Error('Cannot append diagnostic');
        }
    } finally { closeSync(fd); }
}

function timing(value?: number) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
        return Math.round(value);
    }
}

/** Bind the writer only after opening the profile. An invalid or replaced profile must never receive logs. */
export function nodeDiagnostics(directory: string, enabled: boolean, ensureCurrent: () => void): Diagnostic {
    if (!enabled) return () => {};
    const file = join(directory, 'diagnostics.jsonl');
    const previous = join(directory, 'diagnostics.1.jsonl');
    const started = performance.now();
    return (event, details = {}) => {
        if (!enabled || !events.includes(event)) return;
        try {
            ensureCurrent();
            requirePrivate(lstatSync(directory), true);
            // Build a new record explicitly. Never serialize a caller object, error or terminal message.
            const reason = details.reason;
            const line = JSON.stringify({
                timestamp: new Date().toISOString(), elapsedMs: timing(performance.now() - started), event,
                durationMs: timing(details.durationMs), retryMs: timing(details.retryMs),
                expiresInMs: timing(details.expiresInMs), ttlSeconds: timing(details.ttlSeconds),
                reason: reason && reasons.includes(reason) ? reason : undefined
            });
            append(file, previous, line + '\n');
        } catch {
            enabled = false;
            console.error('Local diagnostics unavailable. Logging disabled for this process.');
        }
    };
}
