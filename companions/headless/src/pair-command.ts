import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { headlessTransport } from '@keewebx/p2p/headless';
import { pairTerminal } from './pair-terminal';
import { issueInvitation } from './pair-device';
import { openProfile } from './profile';

const help = `Usage: keewebx-headless pair [--profile <directory>] [--out <new-file>]
       keewebx-headless devices [--profile <directory>]

Scan the QR code in KeeWebX Mesh or import the invitation file within 10 minutes.
Compare both codes before confirming here. Use Ctrl+C to cancel.
The default device profile is ~/.keewebx-headless. Pairing does not share a vault.`;

function options(args: string[]) {
    const { values } = parseArgs({ args, options: {
        out: { type: 'string', multiple: true },
        profile: { type: 'string', multiple: true }
    } });
    for (const value of [values.out, values.profile]) {
        if (value && (value.length !== 1 || !value[0].trim())) throw Error('invalid option');
    }
    return { out: values.out?.[0], profile: values.profile?.[0] ?? join(homedir(), '.keewebx-headless') };
}

export async function pairCommand(command: 'pair' | 'devices', args: string[]) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
        console.log(help);
        return 0;
    }
    let settings: ReturnType<typeof options>;
    try { settings = options(args); }
    catch { console.error(help); return 2; }

    if (command === 'devices') {
        if (settings.out !== undefined) { console.error(help); return 2; }
        try {
            const profile = await openProfile(settings.profile);
            console.log('Saved devices: %d.', (await profile.devices()).length);
            return 0;
        } catch {
            console.error('Could not read the device profile. Use the same profile directory as pair.');
            return 1;
        }
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
        const terminal = pairTerminal(settings.out);
        const profile = await openProfile(settings.profile, true);
        const result = await issueInvitation(headlessTransport, profile, terminal, controller.signal);
        if (result === 'paired') {
            console.log('Device paired. No vault was shared.');
            return 0;
        }
        console.error('Pairing stopped (%s).', result);
        return result === 'cancelled' ? 130 : 1;
    } catch {
        console.error('Could not pair. Check the profile directory and use a wide terminal or --out with a new file.');
        return 1;
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}
