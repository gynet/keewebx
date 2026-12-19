import { lstatSync } from 'node:fs';
import { headlessTransport } from '@keewebx/p2p/headless';
import { untilStopped } from './cli';
import { StorageError } from './errors';
import { requireSeparateDirectories } from './files';
import { nodeConfig } from './node-config';
import { issueInvitation } from './pair-device';
import { pairTerminal } from './pair-terminal';
import { openProfile } from './profile';
import { servePeer } from './serve';
import { initStore, openStore, type HeadlessStore } from './store';

type Profile = Awaited<ReturnType<typeof openProfile>>;
type Devices = Awaited<ReturnType<Profile['pairedDevices']>>;

export const help = `KeeWebX Headless

  keewebx-headless start     Pair by QR on first use, then stay online
  keewebx-headless unpair    Forget all local pairings and keep stored copies

Configuration is optional. Both commands accept --config <file>.
Defaults are used unless ~/.keewebx-headless.json exists.`;

async function listen(profile: Profile, devices: Devices, store: HeadlessStore, signal: AbortSignal) {
    if (signal.aborted) return;
    const group = new AbortController();
    const stop = () => group.abort();
    signal.addEventListener('abort', stop, { once: true });
    console.log('Waiting for paired devices. Open Mesh > Shared vaults in the unlocked browser.');
    const peers = devices.map(({ peer, current }) => servePeer({
        transport: headlessTransport, local: profile.local, peer, current,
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
        const profile = await openProfile(paths.profile, true);
        let devices = await profile.pairedDevices();
        if (!lstatSync(paths.store, { throwIfNoEntry: false })) initStore(paths.store);
        requireSeparateDirectories(paths.profile, paths.store);
        const store = openStore(paths.store);
        try {
            if (!devices.length) {
                if (signal.aborted) return;
                if (!process.stdout.isTTY && !paths.invitationFile) {
                    console.error('First start needs an interactive terminal for the QR code or invitationFile in the configuration.');
                    status = 1;
                    return;
                }
                console.log('Scan the QR code in Mesh within 10 minutes. Confirm only if both codes match.');
                const terminal = pairTerminal(paths.invitationFile);
                const result = await issueInvitation(headlessTransport, profile, terminal, signal);
                if (result !== 'paired') {
                    console.error('Pairing stopped (%s).', result);
                    status = result === 'cancelled' ? 130 : 1;
                    return;
                }
                devices = await profile.pairedDevices();
                if (!devices.length) throw new StorageError('store-changed');
                console.log('Device paired.');
            }
            await listen(profile, devices, store, signal);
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
    if (args.length && (args.length !== 2 || args[0] !== '--config')) {
        console.error(help);
        return 2;
    }
    let config: ReturnType<typeof nodeConfig>;
    try { config = nodeConfig(args[1]); }
    catch {
        console.error('Could not read the node configuration. Check the JSON and directory settings.');
        return 2;
    }
    try {
        return command === 'start' ? await start(config) : await unpair(config.profile);
    } catch (error) {
        const reason = error instanceof StorageError ? error.code : 'check the profile, store and pairing terminal';
        console.error('Mesh stopped (%s).', reason);
        return 1;
    }
}
