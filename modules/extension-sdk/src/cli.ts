#!/usr/bin/env node
import { constants } from 'node:fs';
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { extensionApiVersion, sdkVersion, serializeExtension, themePackSchemaVersion } from './index';
import { directoryEntry, signDirectory, stageDirectory } from './directory-tools';
import { validateThemePack, type ThemeColors, type ThemePack } from '../../extension-contract/src/theme-pack';

const usage = 'kwx --version | kwx init author.theme\n' +
    'kwx <check|preview|pack> [extension.mjs] [--host-version <version>]\n' +
    'kwx directory-entry <theme.kwx.json> <publisher> | kwx sign-directory <index.json> <key.pem> <catalog.json>\n' +
    'kwx stage-directory <catalog.json> <trusted-keys.json> <packages-dir> <output-dir>';
const exampleDark: ThemeColors = {
    bg: '#10212B', text: '#F1F8FA', muted: '#B3C6CE', accent: '#76DBCB', accentText: '#0D2524', error: '#FF9494'
};
const exampleLight: ThemeColors = {
    bg: '#F5FBFA', text: '#122F33', muted: '#465D65', accent: '#006A63', accentText: '#FFFFFF', error: '#A0202F'
};

function template(id: string): string {
    const pack = validateThemePack({
        schemaVersion: themePackSchemaVersion, apiVersion: extensionApiVersion, id, version: '1.0.0',
        name: 'My theme', author: 'Your name', license: 'MIT',
        contributes: [{ kind: 'theme.pair', id: 'main', name: 'My theme', dark: exampleDark, light: exampleLight }]
    });
    return "// @ts-check\nimport { defineExtension } from '@keewebx/sdk';\n\nexport default defineExtension(" +
        JSON.stringify(pack, null, 4) + ');\n';
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => entities[char]);

function preview(pack: ThemePack): string {
    const title = escapeHtml(pack.name);
    const previews = pack.contributes.map(pair => {
        const cards = (['light', 'dark'] as const).map(mode => {
            const { bg, text, muted, accent, accentText, error } = pair[mode];
            return '<article aria-label="' + mode + '" style="--bg:' + bg + ';--text:' + text + ';--muted:' + muted +
                ';--accent:' + accent + ';--accent-text:' + accentText + ';--error:' + error + '">' +
                '<h3>Example vault</h3><p>Work · 3 entries</p><p class="sample">Example account</p>' +
                '<p class="error">Sample error message</p><span class="button">Save entry</span></article>';
        });
        return '<section><h2>' + escapeHtml(pair.name) + '</h2><div class="pair">' + cards.join('') + '</div></section>';
    });
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
        '<title>' + title + ' · Theme preview</title><style>' +
        'body{font:16px/1.5 system-ui;margin:clamp(1rem,5vw,4rem) auto;padding:0 1rem;max-width:64rem;color:#29343a;background:#f6f8f9}' +
        '.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:1rem}' +
        'article{background:var(--bg);color:var(--text);border:1px solid var(--muted);border-radius:12px;padding:1.25rem}' +
        'p{color:var(--muted)}.sample{color:var(--text)}.error{color:var(--error)}' +
        '.button{display:inline-block;background:var(--accent);color:var(--accent-text);padding:.5rem .75rem;border-radius:.5rem}' +
        '</style><main><h1>' + title + '</h1><p>' + escapeHtml(pack.author) + ' · ' + escapeHtml(pack.version) +
        '</p>' + previews.join('') + '</main></html>\n';
}

async function writePack(filename: string, contents: string) {
    const directory = await mkdtemp('.kwx-pack-');
    const temporary = join(directory, 'extension.kwx.json');
    try {
        await writeFile(temporary, contents);
        try {
            await link(temporary, filename).catch(error => {
                // Some removable and network file systems do not support hard links.
                if (!['ENOSYS', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
                return copyFile(temporary, filename, constants.COPYFILE_EXCL);
            });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (!(await readFile(filename)).equals(Buffer.from(contents))) {
                throw new Error('A different pack already uses this version. Bump the pack version before packing again.');
            }
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function main(args: string[]) {
    const [command, input = 'extension.mjs'] = args;
    if (!command || command === '--help') {
        console.log(usage);
        return;
    }
    if (command === '--version' && args.length === 1) {
        console.log(sdkVersion);
        return;
    }
    if (command === 'directory-entry' && args.length === 3) {
        console.log(JSON.stringify(await directoryEntry(input, args[2]), null, 2));
        return;
    }
    if (command === 'sign-directory' && args.length === 4) {
        const publicKeys = await signDirectory(input, args[2], args[3]);
        console.log('KEEWEBX_THEME_DIRECTORY_KEYS=' + JSON.stringify(publicKeys));
        return;
    }
    if (command === 'stage-directory' && args.length === 5) {
        const keys = await stageDirectory(input, args[2], args[3], args[4]);
        console.log(JSON.stringify(keys));
        return;
    }
    if (command === 'init') {
        if (args.length !== 2) throw new Error(usage);
        await writeFile('extension.mjs', template(input), { flag: 'wx' });
        console.log('Created extension.mjs');
        return;
    }
    if (!['check', 'preview', 'pack'].includes(command)) throw new Error(usage);
    const { positionals, values } = parseArgs({
        args: args.slice(1), options: { 'host-version': { type: 'string' } }, allowPositionals: true
    });
    if (positionals.length > 1) throw new Error(usage);
    const source = await import(pathToFileURL(resolve(positionals[0] ?? 'extension.mjs')).href);
    const pack = validateThemePack(source.default, values['host-version']);
    if (command === 'check') {
        console.log('Valid theme pack ' + pack.id + ' ' + pack.version);
        return;
    }
    const basename = pack.id + '-' + pack.version;
    const filename = basename + (command === 'pack' ? '.kwx.json' : '.html');
    if (command === 'pack') await writePack(filename, serializeExtension(pack));
    else await writeFile(filename, preview(pack));
    console.log(filename);
}

main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Could not prepare the extension.');
    process.exitCode = 1;
});
