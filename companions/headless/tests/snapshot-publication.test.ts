import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
    chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storageError } from '../src/errors';
import { prepareDirectory } from '../src/files';

let root: string;
beforeEach(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'snapshot-publication-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

test('SQLite receives an unused name and only the normalized snapshot remains after publication', () => {
    const state = join(root, 'state'), data = join(root, 'data');
    const database = join(data, 'revisions.sqlite');
    const source = new Database(':memory:');
    try {
        source.exec('CREATE TABLE trial(value INTEGER); INSERT INTO trial VALUES (42)');
        const target = prepareDirectory({ state, data }, path => {
            // Some SQLite builds reject even an empty pre-existing output.
            expect(existsSync(path)).toBe(false);
            source.query('VACUUM INTO ?').run(path);
            chmodSync(path, 0o644);
            expect(existsSync(database)).toBe(false);
        });
        expect(target.database).toBe(database);
        target.assertCurrent();
    } finally { source.close(); }

    expect(readdirSync(state)).toEqual([]);
    expect(readdirSync(data)).toEqual(['revisions.sqlite']);
    const file = statSync(database);
    expect(file.mode & 0o777).toBe(0o600);
    expect(file.nlink).toBe(1);
    const copy = new Database(database, { readonly: true });
    try { expect(copy.query('SELECT value FROM trial').get()).toEqual({ value: 42 }); }
    finally { copy.close(); }
});

test('an output created during the snapshot survives and no configuration is published', () => {
    const destination = join(root, 'copy');
    const database = join(destination, 'revisions.sqlite');
    let failure: unknown;
    try {
        prepareDirectory(destination, path => {
            writeFileSync(path, 'snapshot', { flag: 'wx' });
            writeFileSync(database, 'other writer', { flag: 'wx', mode: 0o600 });
        });
    } catch (error) { failure = error; }
    expect(storageError(failure).code).toBe('already-exists');
    expect(readFileSync(database, 'utf8')).toBe('other writer');
    expect(existsSync(join(destination, 'config.json'))).toBe(false);
});
