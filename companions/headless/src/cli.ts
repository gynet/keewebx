import { parseArgs } from 'node:util';
import { isDigest } from '@keewebx/crypto';
import { version } from '../package.json';
import { StorageError } from './errors';
import { backupStore } from './backup';
import { runInbox } from './inbox';
import { followVaultHistory } from './follow';
import type { StoreLocation } from './files';
import {
    checkStore, initStore, recoverStore, rebuildStore, storeStatus, storeHistory, watchStore,
    copyHistory, exportRevision, previewHistory, storeReceipt, storeVaultIds, storeRevisionIndex, type StoreStatus
} from './store';

const usage = `Usage: keewebx-headless <command> [options]
       keewebx-headless <-h|--help|--version>

Commands
  <init|status|history|check|recover|watch> <directory>
  list <directory> [--vault <id>]
  receipt <directory> --vault <id> --revision <id>
  export <directory> <new-file> --vault <id> [--revision <id>]
  backup <directory> <name> --backup-dir <path>
  rebuild <directory> <new-directory> [--output-data-dir <path>]
  <repair|complete> <target> <source> --vault <id> [--source-data-dir <path>] [--apply]
  inbox <directory> --vault <id> (parent IPC only)

For split storage, add --data-dir <path> for the first directory.
Use watch to monitor a store. Both repair and complete preview changes by default.
Add --watch to complete --apply to keep copying new versions from a local source.`;

function printStatus({ vaults, revisions, bytes }: StoreStatus) {
    const vaultLabel = vaults === 1 ? 'vault' : 'vaults';
    const revisionLabel = revisions === 1 ? 'revision' : 'revisions';
    const byteLabel = bytes === 1 ? 'byte' : 'bytes';
    console.log(`Stored: ${vaults} ${vaultLabel}, ${revisions} ${revisionLabel}, ${bytes} ciphertext ${byteLabel}.`);
}

export async function untilStopped(run: (signal: AbortSignal) => Promise<void>) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
        await run(controller.signal);
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}

function printCompletion(copied: number, heads: number) {
    console.log(`Copied revisions: ${copied}. Complete heads: ${heads}.`);
}

function follow(directory: StoreLocation, source: StoreLocation, vault: string) {
    return untilStopped(async signal => {
        for await (const update of followVaultHistory(directory, source, vault, signal)) {
            if (update.state === 'complete') printCompletion(update.copied, update.heads);
            else if (update.state === 'waiting') console.log(`Waiting for missing ancestors: ${update.missing}.`);
            else console.log('Store busy. Retrying.');
        }
    });
}

function parseCommand(args: string[]) {
    const { values, positionals } = parseArgs({
        args, allowPositionals: true,
        options: {
            'data-dir': { type: 'string', multiple: true },
            'backup-dir': { type: 'string', multiple: true },
            'output-data-dir': { type: 'string', multiple: true },
            'source-data-dir': { type: 'string', multiple: true },
            vault: { type: 'string', multiple: true },
            revision: { type: 'string', multiple: true },
            apply: { type: 'boolean', multiple: true },
            watch: { type: 'boolean', multiple: true }
        }
    });
    const [operation, state, other] = positionals;
    // Older storage-only cli.js deployments use start for the local monitor.
    const command = operation === 'start' ? 'watch' : operation;
    if (Object.values(values).some(entries => entries.length > 1)) return;
    const watch = values.watch?.[0] === true;
    const apply = values.apply?.[0] === true;
    if (watch && (command !== 'complete' || !apply)) return;
    const data = values['data-dir']?.[0];
    const outputData = values['output-data-dir']?.[0];
    const sourceData = values['source-data-dir']?.[0];
    const backupDir = values['backup-dir']?.[0];
    const directories = [...positionals.slice(1), data, outputData, sourceData, backupDir];
    if (directories.some(path => path !== undefined && (!path.trim() || path.startsWith('-')))) return;
    const directory = data ? { state, data } : state;
    const vault = values.vault?.[0];
    if (command === 'backup') {
        if (positionals.length !== 3 || !backupDir || outputData || sourceData ||
            values.vault || values.revision || values.apply) return;
        return { command, directory, backupDir, name: other } as const;
    }
    if (backupDir !== undefined) return;
    if (vault !== undefined && !isDigest(vault)) return;
    if (command === 'export' || command === 'receipt') {
        const revision = values.revision?.[0];
        if (outputData !== undefined || sourceData !== undefined || values.apply ||
            !vault || (revision !== undefined && !isDigest(revision))) return;
        if (command === 'receipt') {
            if (positionals.length !== 2 || !revision) return;
            return { command, directory, vault, revision } as const;
        }
        if (positionals.length !== 3) return;
        return { command, directory, vault, revision, file: other } as const;
    }
    if (values.revision) return;
    if (command === 'complete' || command === 'repair') {
        if (positionals.length !== 3 || outputData !== undefined || !vault) return;
        const source = sourceData ? { state: other, data: sourceData } : other;
        return { command, directory, source, vault, apply, watch } as const;
    }
    if (values.apply || sourceData !== undefined) return;
    if (command === 'inbox' && positionals.length === 2 && outputData === undefined && vault) {
        return { command, directory, vault } as const;
    }
    if (command === 'list' && positionals.length === 2 && outputData === undefined) {
        return { command, directory, vault } as const;
    }
    if (vault !== undefined) return;
    if (command === 'rebuild' && positionals.length === 3) {
        const destination = outputData ? { state: other, data: outputData } : other;
        return { command, directory, destination } as const;
    }
    if (positionals.length !== 2 || outputData !== undefined) return;
    if (command === 'init' || command === 'check' || command === 'status' ||
        command === 'watch' || command === 'recover' || command === 'history') {
        return { command, directory } as const;
    }
}

export async function main(args: string[], invalidUsage = usage): Promise<number> {
    if (args.length === 1 && args[0] === '--version') {
        console.log(`keewebx-headless ${version}`);
        return 0;
    }
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
        console.log(usage);
        console.log(`
Examples
  keewebx-headless init ./store
  keewebx-headless list ./store
  keewebx-headless complete ./store ./source --vault "$VAULT_ID" --apply --watch`);
        return 0;
    }
    let request: ReturnType<typeof parseCommand>;
    try { request = parseCommand(args); }
    catch (error) {
        if (!(error instanceof TypeError)) throw error;
    }
    if (!request) {
        console.error(invalidUsage);
        return 2;
    }
    const { command, directory } = request;
    try {
        if (command === 'init') {
            initStore(directory);
            console.log('Initialized private revision storage.');
        } else if (command === 'status') {
            printStatus(storeStatus(directory));
        } else if (command === 'inbox') {
            await runInbox(directory, request.vault);
        } else if (command === 'list') {
            const result = request.vault
                ? await storeRevisionIndex(directory, request.vault)
                : { vaults: await storeVaultIds(directory) };
            console.log(JSON.stringify(result, null, 2));
        } else if (command === 'receipt') {
            console.log(JSON.stringify(await storeReceipt(directory, request.vault, request.revision), null, 2));
        } else if (command === 'history') {
            const { vaults, forkedVaults, heads, pending, missing } = await storeHistory(directory);
            console.log(`Vaults: ${vaults}. Forked vaults: ${forkedVaults}. Complete heads: ${heads}. ` +
                `Pending revisions: ${pending}. Missing parents: ${missing}.`);
        } else if (command === 'export') {
            const bytes = await exportRevision(directory, request.vault, request.file, request.revision);
            console.log(`Exported ${bytes} bytes.`);
        } else if (command === 'complete' || command === 'repair') {
            const { source, vault, apply } = request;
            const scope = command === 'repair' ? 'ancestors' : 'all-branches';
            if (request.watch) {
                await follow(directory, source, vault);
            } else if (apply) {
                const { copied, heads } = await copyHistory(directory, source, vault, () => {}, scope);
                printCompletion(copied.length, heads.length);
            } else {
                const { required, unavailable } = await previewHistory(directory, source, vault, scope);
                console.log(`Required revisions: ${required.length}. Unavailable ancestors: ${unavailable.length}.`);
            }
        } else if (command === 'backup') {
            const { revisions, bytes } = await backupStore(directory, request.backupDir, request.name);
            console.log(`Backed up and verified ${revisions} revisions and ${bytes} ciphertext bytes.`);
        } else if (command === 'rebuild') {
            const { revisions, bytes } = await rebuildStore(directory, request.destination);
            console.log(`Rebuilt and verified ${revisions} revisions and ${bytes} ciphertext bytes.`);
        } else if (command === 'watch') {
            await untilStopped(async signal => {
                for await (const status of watchStore(directory, signal)) printStatus(status);
            });
        } else {
            const { revisions, bytes } = await (command === 'recover' ? recoverStore : checkStore)(directory);
            console.log(`Verified ${revisions} signed revisions and ${bytes} ciphertext bytes.`);
        }
        return 0;
    } catch (error) {
        console.error('Storage operation failed (%s).', error instanceof StorageError ? error.code : 'io');
        if (error instanceof StorageError && error.code === 'recovery-required') {
            console.error('Stop writers and rerun this tool with recover <directory> and the same directory options before retrying.');
        }
        return 1;
    }
}

if (import.meta.main) {
    try { process.exitCode = await main(process.argv.slice(2)); }
    finally { if (process.connected) process.disconnect(); }
}
