import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { expectStored, invoke, seed, snapshots } from './cli-fixture';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'publication-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

function interrupt(args: string[], fault: string) {
    const preload = join(import.meta.dir, 'interrupt-publication.ts');
    const cli = join(import.meta.dir, '../src/cli.ts');
    const result = Bun.spawnSync([process.execPath, '--no-install', '--preload', preload, cli, ...args], {
        cwd: root, timeout: 5000, env: { ...process.env, PUBLICATION_FAULT: fault }
    });
    expect(result.stdout.toString()).toBe('');
    if (fault === 'before-link' || fault === 'after-link') {
        expect(result.signalCode).toBe('SIGKILL');
        expect(result.stderr.toString()).toBe('');
    } else {
        const code = fault === 'flush-failure' ? 'io' : 'store-changed';
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toBe(`Storage operation failed (${code}).\n`);
    }
}

test('initialization does not populate a different empty database substituted during the first flush', () => {
    const directory = join(root, 'store');
    interrupt(['init', directory], 'replace-database');
    const database = join(directory, 'revisions.sqlite');
    expect(statSync(database).size).toBe(0);
    expect(statSync(database + '.original').size).toBe(0);
    expect(existsSync(join(directory, 'config.json'))).toBe(false);
});

for (const fault of ['before-link', 'after-link', 'replace-pending', 'replace-output', 'flush-failure']) {
    const staged = fault === 'before-link' || fault === 'after-link' || fault === 'replace-pending';
    const published = fault !== 'before-link' && fault !== 'replace-pending';

    test(`export preserves complete copies and withholds success on ${fault}`, async () => {
        const source = join(root, 'source');
        const vault = nonce();
        const create = await snapshots();
        const snapshot = await create(vault, 7, [], 65537);
        await seed(source, snapshot);
        const output = join(root, 'copy');
        const args = ['export', source, output, '--vault', vault];
        interrupt(args, fault);
        const stage = readdirSync(root).find(name => name.startsWith('.keewebx-export-'));
        expect(Boolean(stage)).toBe(staged);
        const expected = Buffer.from(snapshot.bytes);
        if (stage) {
            const pending = join(root, stage, 'copy');
            if (fault === 'replace-pending') {
                expect(readFileSync(pending, 'utf8')).toBe('another writer');
                expect(readFileSync(pending + '.original')).toEqual(expected);
            } else expect(readFileSync(pending)).toEqual(expected);
        }
        expect(existsSync(output)).toBe(published);
        expect(invoke(root, args).status).toBe(published ? 1 : 0);
        if (fault === 'replace-output') {
            expect(readFileSync(output, 'utf8')).toBe('another writer');
            expect(readFileSync(output + '.original')).toEqual(expected);
        } else expect(readFileSync(output)).toEqual(expected);
        await expectStored(source, snapshot);
    });

    test(`split initialization preserves the database and withholds success on ${fault}`, () => {
        const state = join(root, 'state');
        const data = join(root, 'data');
        const output = join(state, 'config.json');
        const pending = output + '.pending';
        const args = ['init', state, '--data-dir', data];
        interrupt(args, fault);
        expect(existsSync(pending)).toBe(staged);
        expect(existsSync(output)).toBe(published);
        const database = join(data, 'revisions.sqlite');
        const contents = readFileSync(database);
        expect(contents.length).toBeGreaterThan(0);
        expect(invoke(root, args).status).toBe(1);
        expect(readFileSync(database)).toEqual(contents);
        if (fault === 'after-link') expect(statSync(output).ino).toBe(statSync(pending).ino);
        const path = published ? output : pending;
        const replaced = fault === 'replace-pending' || fault === 'replace-output';
        if (replaced) expect(readFileSync(path, 'utf8')).toBe('another writer');
        expect(JSON.parse(readFileSync(replaced ? path + '.original' : path, 'utf8'))).toEqual({
            version: 1, storeId: expect.stringMatching(/^[a-f0-9]{64}$/)
        });
        // A two-link config is deliberately unusable until the interrupted
        // directory is inspected. An unacknowledged final flush may leave a valid store.
        expect(invoke(root, ['check', state, '--data-dir', data]).status).toBe(fault === 'flush-failure' ? 0 : 1);
    });
}
