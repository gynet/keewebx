import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// These npm releases omit their root LICENSE. Their upstream MIT terms match
// the project's MIT text. Pin each copyright line to the published gitHead.
const upstream = new Map([
    ['qrcode-generator@2.0.4', {
        copyright: 'Copyright (c) 2009 Kazuhiko Arase',
        source: 'https://github.com/kazuhikoarase/qrcode-generator/blob/83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8/LICENSE'
    }],
    ['werift@0.29.4', {
        copyright: 'Copyright (c) 2020 shinyoshiaki',
        source: 'https://github.com/shinyoshiaki/werift-webrtc/blob/9d821491371cfac409bce57d607f5481d2bc3407/LICENSE'
    }]
]);

function notice(directory: string) {
    const read = (file: string) => readFileSync(join(directory, file), 'utf8').trim();
    const { name, version, license } = JSON.parse(read('package.json'));
    const id = `${name}@${version}`;
    const files = readdirSync(directory).sort();
    const primary = files.filter(file => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(file));
    const parts = primary.map(read);
    if (!parts.length) {
        const release = upstream.get(id);
        const terms = readFileSync('../../LICENSE', 'utf8').match(/^Permission is hereby granted,[\s\S]+/m);
        if (!release || license !== 'MIT' || !terms) throw Error(`Missing license for ${id}`);
        parts.push(`${release.source}\n\nMIT License\n\n${release.copyright}\n\n${terms[0].trim()}`);
    }
    for (const file of files) {
        if (/^notice(\.(txt|md))?$/i.test(file)) parts.push(read(file));
    }
    if (name === 'werift') parts.push(read('THIRD_PARTY_LICENSES_LIBWEBRTC.txt'));
    if (parts.some(text => !text)) throw Error(`Empty notice for ${id}`);
    return [`## ${id}`, ...parts].join('\n\n');
}

// Without an outdir Bun builds in memory. Include import targets because
// re-export-only packages such as trystero can disappear from the input list.
const { metafile } = await Bun.build({ entrypoints: ['src/native.ts'], target: 'bun', metafile: true });
if (!metafile) throw Error('Missing native bundle metadata');
const directories = new Set<string>();
function collect(file: string) {
    // The last node_modules segment handles both flat and isolated Bun installs.
    const root = resolve(file).match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (root) directories.add(root[1]);
}
for (const [file, input] of Object.entries(metafile.inputs)) {
    collect(file);
    for (const dep of input.imports) if (!dep.external) collect(dep.path);
}
const notices = new Set([...directories].map(notice));
if (!notices.size) throw Error('No third-party dependencies found for the native CLI');
console.log(['KeeWebX Headless third-party notices', ...[...notices].sort()].join('\n\n'));
