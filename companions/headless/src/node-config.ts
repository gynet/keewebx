import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

function settingPath(base: string, value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error('Invalid path');
    return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(base, value);
}

type Paths = Partial<Record<'dir' | 'profile' | 'store' | 'invitationFile', string>>;

function readSettings(file?: string): Paths {
    const path = file === undefined ? join(homedir(), '.keewebx-headless.json') : settingPath(process.cwd(), file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (file !== undefined && (!file.trim() || !stat)) throw Error('Missing configuration');
    if (stat && (!stat.isFile() || stat.size > 16_384)) throw Error('Invalid configuration file');
    const config: unknown = stat ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a JSON object');
    const paths: Paths = {};
    for (const [key, value] of Object.entries(config)) {
        if (key !== 'dir' && key !== 'profile' && key !== 'store' && key !== 'invitationFile') throw Error('Unknown setting');
        paths[key] = settingPath(dirname(path), value);
    }
    return paths;
}

export function nodeConfig(args: string[] = []) {
    if (args.length && (args.length !== 2 || !['--dir', '--config'].includes(args[0]) || args[1].startsWith('-'))) {
        throw Error('Expected --dir or --config');
    }
    // An explicit directory is self-contained, even when a home config exists.
    const paths: Paths = args[0] === '--dir' ? { dir: settingPath(process.cwd(), args[1]) } : readSettings(args[1]);
    const { dir, invitationFile } = paths;
    if (dir && (paths.profile || paths.store)) throw Error('Ambiguous directory settings');
    const profile = dir ? join(dir, 'profile') : paths.profile ?? join(homedir(), '.keewebx-headless');
    const store = dir ? join(dir, 'store') : paths.store ?? join(homedir(), '.keewebx-headless-store');
    if (profile === store || store.startsWith(profile + sep) || profile.startsWith(store + sep)) {
        throw Error('Use separate directories');
    }
    return { dir, profile, store, invitationFile };
}
