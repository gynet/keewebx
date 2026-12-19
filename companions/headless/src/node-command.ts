import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHeadlessTransport } from '@keewebx/p2p/headless';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { untilStopped } from './cli';
import { connectivityCheck } from './connectivity';
import { nodeDiagnostics, type Diagnostic } from './diagnostics';
import { StorageError, storageError, storageErrorCodes } from './errors';
import { requireSeparateDirectories } from './files';
import { nodeConfig } from './node-config';
import { issueInvitation, pairingNetwork } from './pair-device';
import { pairTerminal, PairTerminalError } from './pair-terminal';
import { openProfile } from './profile';
import { NodeRelay } from './relay';
import { servePeer } from './serve';
import { initStore, openStore, type HeadlessStore } from './store';

type Profile = Awaited<ReturnType<typeof openProfile>>;
type Devices = Awaited<ReturnType<Profile['pairedDevices']>>;
type Settings = ReturnType<typeof nodeConfig>;

export const help = `KeeWebX Headless

  keewebx-headless start     Pair by QR on first use, then stay online
  keewebx-headless unpair    Forget all local pairings and keep stored copies

No configuration is required. Both commands accept --dir <path> or --config <file>.
Settings default to ~/.keewebx-headless.json when present.`;

// Only one listener may announce this identity. A separate, empty SQLite
// file provides a process lock released by the OS even after an abrupt exit.
function claimProfile(directory: string) {
    const file = join(directory, 'listener.lock');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size !== 0)) throw new StorageError('unsafe-path');
    const lock = new Database(file);
    try {
        lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
        return lock;
    } catch (error) {
        lock.close();
        throw storageError(error);
    }
}

interface Listener {
    transport: PairTransport;
    network: Network;
    diagnostic: Diagnostic;
    deviceName: string;
}

async function listen(profile: Profile, devices: Devices, store: HeadlessStore, signal: AbortSignal, listener: Listener) {
    if (signal.aborted) return;
    const group = new AbortController();
    const stop = () => group.abort();
    signal.addEventListener('abort', stop, { once: true });
    listener.diagnostic('node.listening');
    console.log('Waiting for paired devices. Keep the browser tab visible and the vault unlocked.');
    console.log('For older pairings, check that the device type in Mesh is Headless.');
    const connectivity = new EventTarget();
    const checkConnectivity = connectivityCheck(connectivity, listener.diagnostic);
    const peers = devices.map(({ peer, current }) => servePeer({
        ...listener, local: profile.local, peer, current, connectivity,
        signal: group.signal, store, log: message => console.log(message)
    }));
    // Detect a local unpair even while the browser is idle.
    const watcher = setInterval(() => {
        try {
            for (const device of devices) device.current();
            if (!group.signal.aborted) checkConnectivity();
        } catch (error) { group.abort(error); }
    }, 2000);
    try {
        await Promise.all(peers);
        if (!signal.aborted) throw group.signal.reason;
    } catch (error) {
        if (!(error instanceof StorageError && error.code === 'store-changed') ||
            (await profile.pairedDevices()).length) throw error;
        console.log('Local pairings removed. Node stopped.');
    } finally {
        clearInterval(watcher);
        signal.removeEventListener('abort', stop);
        stop();
        await Promise.allSettled(peers);
    }
}

async function start(paths: Settings, profile: Profile, diagnostic: Diagnostic, signal: AbortSignal) {
    using lock = claimProfile(paths.profile);
    using relay = paths.relay ? new NodeRelay(message => console.log(message), undefined, event => {
        const { durationMs } = event;
        if ('expiresAt' in event) {
            diagnostic(`relay.${event.action}`, {
                durationMs, expiresInMs: event.expiresAt - Date.now(), ttlSeconds: event.ttlSeconds
            });
        } else {
            diagnostic(`relay.${event.action}`, { durationMs, retryMs: event.retryAt - Date.now() });
        }
    }) : undefined;
    const network: Network = { ...pairingNetwork(), stun: paths.stun, requestRelay: relay?.request };
    const transport = createHeadlessTransport(() => {
        diagnostic('webrtc.relay');
        console.log('Mesh connected via KeeWebX Relay.');
    }, () => diagnostic('webrtc.direct'));
    let devices = await profile.pairedDevices();
    if (!lstatSync(paths.store, { throwIfNoEntry: false })) initStore(paths.store);
    requireSeparateDirectories(paths.profile, paths.store);
    const store = openStore(paths.store);
    try {
        diagnostic('storage.opened');
        if (!devices.length) {
            if (signal.aborted) return 0;
            const started = performance.now();
            diagnostic('pairing.started');
            const terminal = pairTerminal(paths.invitationFile);
            console.log('Pair in Mesh within 10 minutes. Confirm only if both codes match.');
            const result = await issueInvitation(transport, profile, terminal, signal, network, paths.name);
            const durationMs = performance.now() - started;
            if (result !== 'paired') {
                diagnostic('pairing.failed', { reason: result, durationMs });
                console.error('Pairing stopped (%s).', result);
                return result === 'cancelled' ? 130 : 1;
            }
            devices = await profile.pairedDevices();
            if (!devices.length) throw new StorageError('store-changed');
            diagnostic('pairing.paired', { durationMs });
            console.log('Device paired.');
        }
        await listen(profile, devices, store, signal, { transport, network, diagnostic, deviceName: paths.name });
        return 0;
    } finally { store.close(); }
}

function unpair(devices: Devices) {
    for (const device of devices) device.remove();
    console.log('Removed %d local pairing(s). Stored copies were kept.', devices.length);
    if (devices.length) console.log('Remove this device in the browser before pairing it again.');
    return 0;
}

export async function nodeCommand(command: 'start' | 'unpair', args: string[]) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
        console.log(help);
        return 0;
    }
    let config: Settings;
    try { config = nodeConfig(args); }
    catch {
        console.error('Use --dir <path> or --config <file>. Check the JSON and directory settings.');
        return 2;
    }
    let diagnostic: Diagnostic = () => {};
    try {
        if (command === 'unpair') {
            if (!lstatSync(config.profile, { throwIfNoEntry: false })) return unpair([]);
            const profile = await openProfile(config.profile);
            diagnostic = nodeDiagnostics(config.profile, config.diagnostics, profile.ensureCurrent);
            unpair(await profile.pairedDevices());
            diagnostic('profile.unpaired');
            return 0;
        }
        let status = 0;
        await untilStopped(async signal => {
            if (config.dir && !lstatSync(config.dir, { throwIfNoEntry: false })) {
                mkdirSync(config.dir, { mode: 0o700 });
            }
            const profile = await openProfile(config.profile, true);
            diagnostic = nodeDiagnostics(config.profile, config.diagnostics, profile.ensureCurrent);
            diagnostic('node.started');
            status = await start(config, profile, diagnostic, signal);
        });
        return status;
    } catch (error) {
        let reason = 'check the profile and store';
        if (error instanceof StorageError && storageErrorCodes.includes(error.code)) {
            diagnostic('storage.failed', { reason: error.code });
            reason = error.code === 'busy' ? 'profile or store already in use' : error.code;
        } else if (error instanceof PairTerminalError) {
            diagnostic('pairing.failed', { reason: 'terminal' });
            reason = error.hint;
        } else diagnostic('node.failed');
        console.error('Mesh stopped (%s).', reason);
        return 1;
    } finally {
        if (command === 'start') diagnostic('node.stopped');
    }
}
