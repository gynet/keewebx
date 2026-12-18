// Preload only in an isolated CLI process. Use the real writes and links,
// intervening at a precise publication boundary without polling or sleeps.
import { spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';

const [command, directory, file] = process.argv.slice(2);
const output = command === 'init' ? join(directory, 'config.json') : file;
const fault = process.env.PUBLICATION_FAULT;

function replace(path: string) {
    fs.renameSync(path, path + '.original');
    fs.writeFileSync(path, 'another writer', { flag: 'wx' });
}

function pendingPath() {
    if (command === 'init') return output + '.pending';
    const parent = dirname(output);
    const stage = fs.readdirSync(parent).find(name => name.startsWith('.keewebx-export-'));
    if (!stage) throw Error('export staging directory missing');
    return join(parent, stage, 'copy');
}

const sync = fs.fsyncSync;
spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory() && fs.existsSync(output)) {
        if (fault === 'flush-failure') throw Error('simulated directory flush failure');
        if (fault === 'replace-output') replace(output);
    }
    sync(fd);
    if (stat.isFile() && stat.size === 0 && fault === 'replace-database') {
        const path = join(directory, 'revisions.sqlite');
        fs.renameSync(path, path + '.original');
        fs.writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    }
    if (stat.isFile() && stat.size > 0 && fault === 'replace-pending') replace(pendingPath());
});

const link = fs.linkSync;
spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (fault === 'before-link') process.kill(process.pid, 'SIGKILL');
    link(from, to);
    if (fault === 'after-link') process.kill(process.pid, 'SIGKILL');
});
