import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { normalizeDeviceName } from '@keewebx/p2p/session';
import { validateNetwork } from '@keewebx/p2p/transport';
import { pairingNetwork } from './pair-device';

function settingPath(base: string, value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error('Invalid path');
    return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(base, value);
}

interface Settings {
    name?: string;
    dir?: string;
    profile?: string;
    store?: string;
    invitationFile?: string;
    relay?: boolean;
    diagnostics?: boolean;
    stun?: string[];
}

function readSettings(file?: string): Settings {
    const path = file === undefined ? join(homedir(), '.keewebx-headless.json') : settingPath(process.cwd(), file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (file !== undefined && (!file.trim() || !stat)) throw Error('Missing configuration');
    if (stat && (!stat.isFile() || stat.size > 16_384)) throw Error('Invalid configuration file');
    const config: unknown = stat ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a JSON object');
    const settings: Settings = {};
    for (const [key, value] of Object.entries(config)) {
        if (key === 'name') {
            if (typeof value !== 'string') throw Error('Invalid device name');
            settings.name = normalizeDeviceName(value);
        } else if (key === 'relay' || key === 'diagnostics') {
            if (typeof value !== 'boolean') throw Error('Expected a boolean setting');
            settings[key] = value;
        } else if (key === 'stun') {
            if (!Array.isArray(value)) throw Error('Invalid STUN servers');
            settings.stun = validateNetwork({ ...pairingNetwork(), stun: value }).stun;
        } else if (key === 'dir' || key === 'profile' || key === 'store' || key === 'invitationFile') {
            settings[key] = settingPath(dirname(path), value);
        } else throw Error('Unknown setting');
    }
    return settings;
}

export function nodeConfig(args: string[] = []) {
    if (args.length && (args.length !== 2 || !['--dir', '--config'].includes(args[0]) || args[1].startsWith('-'))) {
        throw Error('Expected --dir or --config');
    }
    // An explicit directory is self-contained, even when a home config exists.
    const paths: Settings = args[0] === '--dir' ? { dir: settingPath(process.cwd(), args[1]) } : readSettings(args[1]);
    const { dir, invitationFile } = paths;
    if (dir && (paths.profile || paths.store)) throw Error('Ambiguous directory settings');
    const profile = dir ? join(dir, 'profile') : paths.profile ?? join(homedir(), '.keewebx-headless');
    const store = dir ? join(dir, 'store') : paths.store ?? join(homedir(), '.keewebx-headless-store');
    if (profile === store || store.startsWith(profile + sep) || profile.startsWith(store + sep)) {
        throw Error('Use separate directories');
    }
    return {
        dir, profile, store, invitationFile, name: paths.name ?? 'Headless', diagnostics: paths.diagnostics ?? true,
        relay: paths.relay ?? true, stun: paths.stun ?? pairingNetwork().stun
    };
}
