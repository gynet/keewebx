import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHeadlessTransport } from '@keewebx/p2p/headless';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { untilStopped } from './cli';
import { StorageError, storageError } from './errors';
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

async function listen(profile: Profile, devices: Devices, store: HeadlessStore, signal: AbortSignal,
    transport: PairTransport, network: Network) {
    if (signal.aborted) return;
    const group = new AbortController();
    const stop = () => group.abort();
    signal.addEventListener('abort', stop, { once: true });
    console.log('Waiting for paired devices. Keep the browser tab visible and the vault unlocked.');
    console.log('In Mesh, set the device type to Headless for automatic reconnect.');
    const peers = devices.map(({ peer, current }) => servePeer({
        transport, network, local: profile.local, peer, current,
        signal: group.signal, store, log: message => console.log(message)
    }));
    // Detect a local unpair even while the browser is idle.
    const watcher = setInterval(() => {
        try { for (const device of devices) device.current(); }
        catch (error) { group.abort(error); }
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

async function start(paths: ReturnType<typeof nodeConfig>) {
    let status = 0;
    await untilStopped(async signal => {
        if (paths.dir && !lstatSync(paths.dir, { throwIfNoEntry: false })) {
            mkdirSync(paths.dir, { mode: 0o700 });
        }
        const profile = await openProfile(paths.profile, true);
        using lock = claimProfile(paths.profile);
        using relay = paths.relay ? new NodeRelay(message => console.log(message)) : undefined;
        const network: Network = { ...pairingNetwork(), stun: paths.stun, requestRelay: relay?.request };
        const transport = createHeadlessTransport(() => console.log('Mesh connected via KeeWebX Relay.'));
        let devices = await profile.pairedDevices();
        if (!lstatSync(paths.store, { throwIfNoEntry: false })) initStore(paths.store);
        requireSeparateDirectories(paths.profile, paths.store);
        const store = openStore(paths.store);
        try {
            if (!devices.length) {
                if (signal.aborted) return;
                const terminal = pairTerminal(paths.invitationFile);
                console.log('Pair in Mesh within 10 minutes. Confirm only if both codes match.');
                const result = await issueInvitation(transport, profile, terminal, signal, network);
                if (result !== 'paired') {
                    console.error('Pairing stopped (%s).', result);
                    status = result === 'cancelled' ? 130 : 1;
                    return;
                }
                devices = await profile.pairedDevices();
                if (!devices.length) throw new StorageError('store-changed');
                console.log('Device paired.');
            }
            await listen(profile, devices, store, signal, transport, network);
        } finally { store.close(); }
    });
    return status;
}

async function unpair(directory: string) {
    const devices = lstatSync(directory, { throwIfNoEntry: false })
        ? await (await openProfile(directory)).pairedDevices() : [];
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
    let config: ReturnType<typeof nodeConfig>;
    try { config = nodeConfig(args); }
    catch {
        console.error('Use --dir <path> or --config <file>. Check the JSON and directory settings.');
        return 2;
    }
    try {
        return command === 'start' ? await start(config) : await unpair(config.profile);
    } catch (error) {
        const reason = error instanceof StorageError ? (error.code === 'busy' ? 'profile or store already in use' : error.code) :
            error instanceof PairTerminalError ? error.message : 'check the profile and store';
        console.error('Mesh stopped (%s).', reason);
        return 1;
    }
}
