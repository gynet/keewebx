import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test';
import {
    chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { connectivityCheck } from '../src/connectivity';
import { nodeDiagnostics } from '../src/diagnostics';

let directory: string, file: string, previous: string;
beforeEach(() => {
    directory = mkdtempSync(join(realpathSync(tmpdir()), 'diagnostics-'));
    file = join(directory, 'diagnostics.jsonl');
    previous = join(directory, 'diagnostics.1.jsonl');
});

afterEach(() => {
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
});

function entries() {
    return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('the JSONL writer builds records solely from recognized events, reasons and finite timings', () => {
    const log = nodeDiagnostics(directory, true, () => {});
    // Cover runtime callers passing untyped metadata. No message or object is serializable wholesale.
    const arbitrary = log as (event: string, details: unknown) => void;
    arbitrary('unrecognized', { device: 'example' });
    expect(existsSync(file)).toBe(false);
    arbitrary('node.started', {
        invitation: 'example', code: 'ABCDE12345', peer: 'example', path: directory, address: '192.0.2.5',
        error: new Error('example'), reason: 'example', durationMs: '123', retryMs: -100, expiresInMs: Infinity,
        ttlSeconds: {}, toJSON: () => 'example'
    });
    log('storage.failed', { reason: 'busy' });
    log('relay.renewed', { ttlSeconds: 86_400, durationMs: 205.8, expiresInMs: 86_399_794 });
    log('discovery.retry', { retryMs: 10_000 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const base = { timestamp: expect.any(String), elapsedMs: expect.any(Number) };
    const lines = entries();
    expect(lines).toEqual([
        { ...base, event: 'node.started' },
        { ...base, event: 'storage.failed', reason: 'busy' },
        { ...base, event: 'relay.renewed', ttlSeconds: 86_400, durationMs: 206, expiresInMs: 86_399_794 },
        { ...base, event: 'discovery.retry', retryMs: 10_000 }
    ]);
    expect(new Date(lines[0].timestamp).toISOString()).toBe(lines[0].timestamp);
    expect(lines[3].elapsedMs).toBeGreaterThanOrEqual(lines[0].elapsedMs);
});

test('rotation keeps a single previous log and starts a new private file before crossing 512 KiB', () => {
    const log = nodeDiagnostics(directory, true, () => {});
    writeFileSync(previous, 'earlier', { mode: 0o600 });
    writeFileSync(file, 'x'.repeat(512 * 1024 - 1), { mode: 0o600 });
    log('node.started');
    expect(statSync(previous).size).toBe(512 * 1024 - 1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(entries().map(row => row.event)).toEqual(['node.started']);
});

test.each(['link', 'hardlink', 'public', 'rotated-link', 'profile-changed'])(
    'unsafe or unavailable output disables logging once without leaking the cause (%s)', condition => {
        const warn = spyOn(console, 'error').mockImplementation(() => {});
        const protectedFile = join(directory, 'preserve');
        writeFileSync(protectedFile, 'preserved', { mode: 0o600 });
        if (condition === 'link') symlinkSync(protectedFile, file);
        if (condition === 'hardlink') linkSync(protectedFile, file);
        if (condition === 'public') {
            writeFileSync(file, 'original');
            chmodSync(file, 0o644);
        }
        if (condition === 'rotated-link') {
            symlinkSync(protectedFile, previous);
            writeFileSync(file, 'x'.repeat(512 * 1024), { mode: 0o600 });
        }
        const log = nodeDiagnostics(directory, true, () => {
            if (condition === 'profile-changed') throw Error(protectedFile);
        });
        log('node.started');
        log('node.stopped');
        expect(warn.mock.calls).toEqual([['Local diagnostics unavailable. Logging disabled for this process.']]);
        expect(readFileSync(protectedFile, 'utf8')).toBe('preserved');
        if (condition === 'public') expect(readFileSync(file, 'utf8')).toBe('original');
        if (condition === 'profile-changed') expect(existsSync(file)).toBe(false);
        if (condition === 'rotated-link') expect(statSync(file).size).toBe(512 * 1024);
    }
);

test('address changes and long gaps trigger one anonymous refresh across all peers', () => {
    const now = spyOn(Date, 'now').mockReturnValue(1_000);
    const target = new EventTarget();
    const changed = mock(() => {});
    target.addEventListener('change', changed);
    const log = nodeDiagnostics(directory, true, () => {});
    const entry = (address: string, internal = false): NetworkInterfaceInfo => ({
        address, internal, family: 'IPv4', mac: '', netmask: '', cidr: null
    });
    const a = entry('192.0.2.1'), b = entry('192.0.2.2');
    const inspect = mock(() => ({ local: [a, b] }))
        .mockImplementationOnce(() => ({ local: [a, b] }))
        .mockImplementationOnce(() => ({ local: [b, entry('127.0.0.1', true), a] }))
        .mockImplementationOnce(() => { throw Error('unsupported'); })
        .mockImplementationOnce(() => ({ local: [a] }))
        .mockImplementationOnce(() => { throw Error('unsupported'); });
    const check = connectivityCheck(target, log, inspect);
    now.mockReturnValue(15_999);
    check();
    expect(inspect).toHaveBeenCalledTimes(1);
    for (const time of [16_000, 31_000, 46_000, 91_001, 151_001]) {
        now.mockReturnValue(time);
        check();
    }
    expect(changed).toHaveBeenCalledTimes(3);
    expect(entries().map(row => row.event)).toEqual([
        'node.network_changed', 'node.sleep_gap', 'node.sleep_gap', 'node.network_changed'
    ]);
    expect(readFileSync(file, 'utf8')).not.toContain('192.0.2.');
});
