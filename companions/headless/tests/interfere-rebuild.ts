// Preload only in an isolated rebuild CLI child.
import { spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { nonce } from '@keewebx/crypto';

const target = process.argv[4];
const changeId = basename(target) === 'changed-id';
const timestamp = 1_700_000_000;
let pending: string | undefined;
const open = fs.openSync;
spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
    if (changeId && typeof path === 'string' && basename(path) === 'copy') {
        // Model a restore that preserves both the size and the modification time.
        pending = path;
        fs.utimesSync(path, timestamp, timestamp);
    }
    return open(path, flags, mode);
});

const sync = fs.fsyncSync;
spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    sync(fd);
    if (!fs.fstatSync(fd).isFile()) return;
    if (pending) {
        const db = new Database(pending, { readwrite: true });
        try { db.query('UPDATE store SET id=?').run(nonce()); }
        finally { db.close(); }
        fs.utimesSync(pending, timestamp, timestamp);
        pending = undefined;
    } else if (!changeId && fs.existsSync(join(target, 'config.json.pending'))) {
        const db = new Database(join(target, 'revisions.sqlite'), { readwrite: true });
        try {
            db.exec('PRAGMA busy_timeout=0');
            db.query('UPDATE store SET id=?').run(nonce());
            console.error('competing write committed');
        } catch (error) {
            if (!(error instanceof Error)) throw error;
            const busy = 'code' in error && error.code === 'SQLITE_BUSY';
            const numericBusy = error.name === 'SQLiteError' && 'errno' in error &&
                typeof error.errno === 'number' && (error.errno & 0xff) === 5;
            if (!busy && !numericBusy) throw error;
            console.error('SQLITE_BUSY');
        } finally { db.close(); }
    }
});
