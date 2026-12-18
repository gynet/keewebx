import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import {
    lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { openDirectory } from '../src/files';
import { paths, verifyStore } from './volume-trial';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'volume-command-'));
const kdbx = join(root, 'volume-kdbx.js');
const text = join(root, 'volume.js');

beforeAll(() => {
    for (const [entry, file] of [['volume-kdbx.mjs', kdbx], ['volume.ts', text]]) {
        execFileSync(process.execPath, ['--no-install', 'build', join(import.meta.dir, entry),
            '--target=bun', '--outfile=' + file], { timeout: 10000 });
    }
});
afterAll(() => { rmSync(root, { recursive: true }); });

function run(file: string, ...args: string[]) {
    const child = Bun.spawnSync([process.execPath, '--no-install', file, ...args], {
        cwd: root, env: { ...process.env, TMPDIR: root }, timeout: 10000
    });
    return { status: child.exitCode, out: child.stdout.toString().trim(), error: child.stderr.toString() };
}

function prepare() {
    const result = run(kdbx, 'prepare', root);
    expect(result).toMatchObject({ status: 0, error: '' });
    expect(result.out).toStartWith(join(root, 'keewebx-volume-'));
    return result.out;
}

function files(directory: string) {
    return readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort().map(name => {
        const path = join(directory, name);
        return [name, lstatSync(path).isFile() ? readFileSync(path) : null];
    });
}

test('a standalone volume trial survives separate processes and restores every KDBX and receipt', async () => {
    const trial = prepare();
    const before = files(trial);
    const existing = readdirSync(root).sort();
    const first = run(kdbx, 'verify', trial);
    expect(first).toMatchObject({ status: 0, error: '' });
    expect(JSON.parse(first.out)).toMatchObject({
        trial: basename(trial), stores: ['original', 'backup', 'restored'], revisionsPerStore: 5,
        receiptsPerStore: 5, latest: 'Latest', branches: ['Left', 'Right'], kdbx41Exports: 5,
        hostRestart: 'unverified', powerLoss: 'unverified'
    });
    expect(first.out).not.toContain(root);
    expect(readdirSync(root).sort()).toEqual(existing);

    const second = run(kdbx, 'verify', trial, '--keep', root);
    expect(second).toMatchObject({ status: 0, error: '' });
    const { readbackDirectory } = JSON.parse(second.out);
    expect(readbackDirectory).toMatch(/^keewebx-readback-[A-Za-z0-9]{6}$/);
    const output = join(root, readbackDirectory);
    expect(readFileSync(join(output, 'report.json'), 'utf8').trim()).toBe(second.out);
    const restored = join(output, 'restored');
    const { source, copy, rows } = JSON.parse(readFileSync(paths(trial).marker, 'utf8'));
    const { storeId } = openDirectory(restored);
    expect([source, copy]).not.toContain(storeId);
    const versions = await verifyStore(restored, storeId, rows);
    expect(versions.size).toBe(5);
    for (const [label, bytes] of versions) {
        expect(readFileSync(join(output, label + '.kdbx'))).toEqual(Buffer.from(bytes));
    }
    expect(files(trial)).toEqual(before);
}, 20000);

test('verification refuses nested output, malformed options and mismatched receipts without writing', () => {
    const trial = prepare();
    const before = files(trial);
    const nested = join(root, 'alias');
    symlinkSync(paths(trial).backups, nested);
    for (const parent of [trial, nested]) {
        expect(run(kdbx, 'verify', trial, '--keep', parent)).toMatchObject({ status: 1, out: '' });
    }
    for (const args of [['prepare', root, '--keep', root], ['verify', trial, '--keep'], ['verify', trial, '--other']]) {
        expect(run(kdbx, ...args)).toMatchObject({ status: 2, out: '' });
    }
    expect(files(trial)).toEqual(before);
    const { marker } = paths(trial);
    const record = JSON.parse(readFileSync(marker, 'utf8'));
    record.rows.fork[1].recordedAt++;
    writeFileSync(marker, JSON.stringify(record));
    const changed = files(trial);
    expect(run(kdbx, 'verify', trial)).toMatchObject({ status: 1, out: '' });
    expect(files(trial)).toEqual(changed);
}, 20000);

test.each(['original', 'backup'])('a damaged %s cannot pass using the intact peer', which => {
    const trial = prepare();
    const { source, copy } = paths(trial);
    const db = new Database(openDirectory(which === 'original' ? source : copy).database, { readwrite: true });
    try { db.exec('DELETE FROM receipts'); }
    finally { db.close(); }
    const before = files(trial);
    expect(run(kdbx, 'verify', trial)).toMatchObject({ status: 1, out: '' });
    expect(files(trial)).toEqual(before);
});

test('the original text-only trial still works and cannot be mistaken for KDBX verification', () => {
    const prepared = run(text, 'prepare', root);
    expect(prepared.status).toBe(0);
    const trial = /^Trial directory: (.+)$/m.exec(prepared.out)?.[1];
    if (!trial) throw Error('Missing trial path');
    const before = files(trial);
    expect(run(text, 'verify', trial)).toMatchObject({ status: 0, error: '' });
    expect(run(kdbx, 'verify', trial)).toMatchObject({ status: 1, out: '' });
    expect(files(trial)).toEqual(before);
});
