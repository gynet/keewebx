import { main } from './cli';

async function run(args: string[]) {
    const [command, ...rest] = args;
    if (!command || command === '-h' || command === '--help' || command === 'start' || command === 'unpair') {
        const { help, nodeCommand } = await import('./node-command');
        if (command === 'start' || command === 'unpair') return nodeCommand(command, rest);
        console.log(help);
        return 0;
    }
    if (command === 'pair' || command === 'serve') {
        console.error('Use keewebx-headless start. It pairs on first use and stays online.');
        return 2;
    }
    // Keep the read-only Beta 1 diagnostic for existing scripts.
    if (command === 'devices') {
        if (rest.length && (rest.length !== 2 || rest[0] !== '--profile' || !rest[1].trim())) return 2;
        try {
            const { openProfile } = await import('./profile');
            const { nodeConfig } = await import('./node-config');
            const profile = await openProfile(rest[1] ?? nodeConfig().profile);
            console.log('Saved devices: %d.', (await profile.devices()).length);
            return 0;
        } catch {
            console.error('Could not read the device profile.');
            return 1;
        }
    }
    // Existing storage scripts and the internal IPC worker use the same binary.
    return main(args, 'Use keewebx-headless start or keewebx-headless unpair. See --help.');
}

try { process.exitCode = await run(process.argv.slice(2)); }
finally { if (process.connected) process.disconnect(); }
