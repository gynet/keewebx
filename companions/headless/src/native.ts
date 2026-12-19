// Keep the storage-only script usable without loading any pairing dependencies.
import { main } from './cli';

const args = process.argv.slice(2);
if (args[0] === 'pair') {
    const { pairCommand } = await import('./pair-command');
    process.exitCode = await pairCommand(args.slice(1));
} else {
    try {
        process.exitCode = await main(args);
        if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
            console.log('\nPair a device\n  keewebx-headless pair [--profile <directory>] [--out <new-file>]');
        }
    } finally { if (process.connected) process.disconnect(); }
}
