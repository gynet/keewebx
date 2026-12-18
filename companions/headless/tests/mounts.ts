// Run after building dist/cli.js, with BUN_IMAGE set to a local Bun image.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { openStore } from '../src';
import { snapshots } from './cli-fixture';

function localImage() {
    const dockerfile = join(import.meta.dir, '../Dockerfile');
    const image = process.env.BUN_IMAGE ?? /^FROM (\S+)$/m.exec(readFileSync(dockerfile, 'utf8'))?.[1];
    assert.ok(image, 'Set BUN_IMAGE to a local Bun image');
    return image;
}

const image = localImage();
const cli = realpathSync(join(import.meta.dir, '../dist/cli.js'));
const root = mkdtempSync(join(realpathSync(tmpdir()), 'mounts-'));
const store = ['/state/store', '--data-dir', '/data/store'];
const backup = ['backup', ...store, 'trial', '--backup-dir', '/backups'];

// Different container paths can still refer to the same host directory.
function run(args: string[], conflict?: { data: string } | { backups: string }) {
    const mounts = { state: 'state', data: 'data', backups: 'backups', ...conflict };
    const bindings = Object.entries(mounts).flatMap(([target, source]) =>
        ['--mount', `type=bind,src=${join(root, source)},dst=/${target}`]);
    const result = Bun.spawnSync([
        'docker', 'run', '--rm', '--pull', 'never', '--read-only', '--network', 'none',
        '--user', `${process.getuid!()}:${process.getgid!()}`, '--mount', `type=bind,src=${cli},dst=/cli.js,readonly`,
        ...bindings, image, 'bun', '/cli.js', ...args
    ], { timeout: 30000 });
    const error = result.stderr.toString().trim();
    assert.equal(result.exitCode, conflict ? 1 : 0, error || result.stdout.toString());
    assert.equal(error, conflict ? 'Storage operation failed (unsafe-path).' : '');
    if (conflict) assert.equal(result.stdout.length, 0);
    console.log('PASS', args[0], args[1], 'data=' + mounts.data, 'backups=' + mounts.backups);
    return result.stdout.toString().trim();
}

function originals() {
    return ['state', 'data'].flatMap(name => {
        const directory = join(root, name, 'store');
        return readdirSync(directory).sort().map(file => [name, file, readFileSync(join(directory, file))]);
    });
}

try {
    for (const dir of ['state', 'data', 'backups']) mkdirSync(join(root, dir), { mode: 0o700 });
    run(['init', ...store], { data: 'state' });
    assert.deepEqual(readdirSync(join(root, 'state')), []);
    run(['init', ...store]);
    const record = await (await snapshots())(nonce(), 1);
    const writer = openStore({ state: join(root, 'state/store'), data: join(root, 'data/store') });
    try { await writer.putIfAbsent(record, () => {}); }
    finally { writer.close(); }

    const before = originals();
    run(['check', ...store], { data: 'state' });
    for (const backups of ['state', 'state/store', 'data', 'data/store']) {
        run(backup, { backups });
        assert.equal(existsSync(join(root, backups, 'trial')), false);
    }
    run(backup);
    const checked = run(['check', '/backups/trial']);
    assert.equal(checked, run(['check', ...store]));
    const copy = openStore(join(root, 'backups/trial'));
    const { vaultId, revisionId } = record.revision;
    try { assert.deepEqual(await copy.read(vaultId, revisionId), record); }
    finally { copy.close(); }
    assert.deepEqual(originals(), before);
    console.log('Verified six conflicting mounts, an independent backup and unchanged originals.');
} finally { rmSync(root, { recursive: true }); }
