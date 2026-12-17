import { checkStore, initStore, StorageError } from './index';

async function main(args: string[]): Promise<number> {
    const [command, directory] = args;
    if (args.length !== 2 || !directory || directory.startsWith('-') || (command !== 'init' && command !== 'check')) {
        console.error('Usage: bun src/cli.ts <init|check> <directory>');
        return 2;
    }
    try {
        if (command === 'init') {
            initStore(directory);
            console.log('Initialized private revision storage.');
        } else {
            const { revisions, bytes } = await checkStore(directory);
            console.log(`Verified ${revisions} signed revisions and ${bytes} ciphertext bytes.`);
        }
        return 0;
    } catch (error) {
        console.error('Storage operation failed (%s).', error instanceof StorageError ? error.code : 'io');
        return 1;
    }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
