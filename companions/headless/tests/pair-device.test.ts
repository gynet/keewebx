import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pair, type Pair } from '@keewebx/p2p/pairing';
import { link, me } from '../../../shared/p2p/tests/link';
import { defaultNetwork } from '../../../extensions/keewebx-mesh/services';
import { issueInvitation, pairingNetwork } from '../src/pair-device';
import { openProfile } from '../src/profile';

test('native pairing uses the same discovery services as Mesh without a relay grant', () => {
    expect(pairingNetwork().relays).toEqual(defaultNetwork().relays);
    expect(pairingNetwork().turn).toBeUndefined();
});

async function fixture(run: (directory: string) => Promise<void>) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'cli-pair-'));
    try { await run(join(root, 'device')); }
    finally { rmSync(root, { recursive: true, force: true }); }
}

test('a confirmed pairing can be reopened by the same device in a fresh process', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const browser = await me();
    const wire = link();
    const invite = Promise.withResolvers<string>();
    const approval = Promise.withResolvers<boolean>();
    const stop = new AbortController();
    let localCode = '', remoteCode = '', saved: Pair | undefined;
    const result = issueInvitation(wire.transport, profile, {
        invite: invite.resolve,
        async confirm(code) { localCode = code; return approval.promise; }
    }, stop.signal);
    const scanner = await pair(wire.transport, browser, 'device', pairingNetwork(), await invite.promise, {
        current: () => true, invite() {}, compare(code) { remoteCode = code; },
        async paired(peer) { saved = peer; }, complete() {}, failed() {}
    });
    try {
        await wire.handshake();
        expect(!!localCode && localCode === remoteCode).toBe(true);
        expect(await profile.devices()).toHaveLength(0);
        approval.resolve(true);
        // Approval enqueues the first frame asynchronously. Drain only after
        // it reaches the test transport, independent of host scheduling.
        const limit = performance.now() + 2000;
        while (!wire.queue.length && performance.now() < limit) await Bun.sleep(5);
        expect(wire.queue).toHaveLength(1);
        await wire.drain();
        expect(await result).toBe('paired');

        const reopened = await openProfile(directory);
        expect(reopened.local.publicKey === profile.local.publicKey).toBe(true);
        const devices = await reopened.devices();
        expect(devices).toHaveLength(1);
        const [peer] = devices;
        expect(peer.key === browser.publicKey && peer.secret === saved?.secret).toBe(true);
        expect(saved?.key === reopened.local.publicKey).toBe(true);
        await expect(reopened.save(peer, () => true)).rejects.toThrow();
        expect(await reopened.devices()).toHaveLength(1);

        const child = Bun.spawnSync([process.execPath, '--no-install', join(import.meta.dir, '../src/native.ts'),
            'devices', '--profile', directory], { timeout: 10000 });
        expect(child.exitCode).toBe(0);
        expect(child.stdout.toString()).toBe('Saved devices: 1.\n');
        expect(child.stderr.byteLength).toBe(0);
    } finally {
        stop.abort();
        scanner.stop();
    }
}));

test('aborting an invitation releases both discovery attempts without saving a peer', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const wire = link();
    const stop = new AbortController();
    const result = await issueInvitation(wire.transport, profile, {
        invite() { stop.abort(); }, async confirm() { throw Error('unexpected prompt'); }
    }, stop.signal);
    expect(result).toBe('cancelled');
    expect(wire.endpoints).toHaveLength(2);
    expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
    expect(await profile.devices()).toHaveLength(0);
}));

test('a missing or replaced profile never silently changes device identity', () => fixture(async directory => {
    await expect(openProfile(directory)).rejects.toThrow();
    const profile = await openProfile(directory, true);
    renameSync(directory, directory + '.original');
    await openProfile(directory, true);
    expect(profile.ensureCurrent).toThrow();
    const file = join(directory, 'device.v1');
    writeFileSync(file, 'invalid');
    await expect(openProfile(directory, true)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('invalid');
}));
