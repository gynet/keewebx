// Keep the storage-only script usable without loading any pairing dependencies.
import { main } from './cli';

const args = process.argv.slice(2);
if (args[0] === 'pair' || args[0] === 'devices') {
    const { pairCommand } = await import('./pair-command');
    process.exitCode = await pairCommand(args[0], args.slice(1));
} else {
    try {
        process.exitCode = await main(args);
        if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
            console.log('\nPair a device\n  keewebx-headless pair [--profile <directory>] [--out <new-file>]' +
                '\n  keewebx-headless devices [--profile <directory>]');
        }
    } finally { if (process.connected) process.disconnect(); }
}
