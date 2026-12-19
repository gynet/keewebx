import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export function nodeConfig(file?: string) {
    const home = homedir();
    const path = resolve(file ?? join(home, '.keewebx-headless.json'));
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (file !== undefined && (!file.trim() || !stat)) throw Error('Missing configuration');
    if (stat && (!stat.isFile() || stat.size > 16_384)) throw Error('Invalid configuration file');
    const config: unknown = stat ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a JSON object');
    const paths: Partial<Record<'profile' | 'store' | 'invitationFile', string>> = {};
    for (const [key, value] of Object.entries(config)) {
        if (key !== 'profile' && key !== 'store' && key !== 'invitationFile') throw Error('Unknown setting');
        if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error('Invalid path');
        paths[key] = value.startsWith('~/') ? resolve(home, value.slice(2)) : resolve(dirname(path), value);
    }
    const profile = paths.profile ?? join(home, '.keewebx-headless');
    const store = paths.store ?? join(home, '.keewebx-headless-store');
    if (profile === store || store.startsWith(profile + sep) || profile.startsWith(store + sep)) {
        throw Error('Use separate directories');
    }
    return { profile, store, invitationFile: paths.invitationFile };
}
