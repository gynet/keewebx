/// <reference lib="esnext.disposable" />
// Opt-in integration test. Build the CLI in each checkout before running:
// bun --no-install tests/compose.ts [--previous /path/to/older/companions/headless]
// For emulation add --arm64-image <local Bun image> --qemu <static qemu-aarch64>.
import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { nonce } from '@keewebx/crypto';
import type { RevisionSnapshot } from '@keewebx/sync/revision';
import type { StorageReceipt } from '../src';
import { snapshots } from './cli-fixture';

const current = resolve(import.meta.dir, '..');
const store = ['/state/store', '--data-dir', '/data/store'];
const monitor = ['start', ...store];
const cli = ['/usr/local/bin/bun', '/app/cli.js'];

function options() {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: { previous: { type: 'string' }, 'arm64-image': { type: 'string' }, qemu: { type: 'string' } }
    });
    for (const value of Object.values(values)) assert.ok(value?.trim(), 'Expected a nonempty option value');
    const image = values['arm64-image'];
    assert.equal(!!image, !!values.qemu, 'Supply --arm64-image and --qemu together');
    const emulator = image && values.qemu ? { image, qemu: realpathSync(values.qemu) } : undefined;
    return { previous: values.previous ? realpathSync(values.previous) : current, emulator };
}

// Seed each source with its own checkout's adapter, so that an older CLI
// never has to open a database created by a future version.
async function seed(checkout: string, path: string, records: RevisionSnapshot[]) {
    const adapter: typeof import('../src') = await import(join(checkout, 'src/index.ts'));
    adapter.initStore(path);
    const writer = adapter.openStore(path);
    try {
        for (const row of records) await writer.putIfAbsent(row, () => {});
    } finally { writer.close(); }
}

function format(path: string) {
    using db = new Database(path, { readonly: true });
    return db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version;
}

function deployment(cleanup: DisposableStack, emulator: ReturnType<typeof options>['emulator']) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'compose-'));
    cleanup.defer(() => rmSync(root, { recursive: true }));
    const project = 'monitor-' + crypto.randomUUID();
    const override = join(root, 'override.json');
    const state = join(root, 'state'), data = join(root, 'data'), backups = join(root, 'backups');
    for (const path of [state, data, backups]) mkdirSync(path, { mode: 0o700 });
    const env = {
        ...process.env, STORE_STATE: state, STORE_DATA: data, STORE_BACKUPS: backups,
        STORE_UID: String(process.getuid!()), STORE_GID: String(process.getgid!()), COMPOSE_BAKE: 'false'
    };
    function docker(...args: string[]) {
        const result = Bun.spawnSync(['docker', ...args], { cwd: root, env, timeout: 90000 });
        if (result.exitCode !== 0) throw Error(result.stderr.toString() || result.stdout.toString() || 'Docker failed');
        return result.stdout.toString().trim();
    }
    function compose(...args: string[]) {
        return docker('compose', '-p', project, '-f', join(current, 'compose.yaml'), '-f', override, ...args);
    }
    const platform = (image: string) => docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image);
    const host = docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}');
    console.log(project, host, 'Compose', docker('compose', 'version', '--short'), emulator ? 'ARM64 QEMU' : 'native');
    assert.equal(docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project), '');
    // Unwind in reverse order even if setup, a command or another cleanup fails.
    const images: string[] = [];
    cleanup.defer(() => { if (images.length) docker('image', 'rm', ...images); });
    cleanup.defer(() => { if (existsSync(override)) compose('down', '--timeout', '15'); });
    const entrypoint = emulator ? ['/qemu', ...cli] : cli;
    function prepare(checkout: string, stage: string) {
        const bundle = join(checkout, 'dist/cli.js');
        const bytes = readFileSync(bundle);
        console.log(stage, 'CLI SHA-256', new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
        if (emulator) {
            // The runtime and emulator are both preinstalled locally. This path
            // tests the ARM64 process, not an ARM64 image build or hardware.
            assert.equal(platform(emulator.image), 'linux/arm64');
            const service = {
                image: emulator.image, platform: 'linux/arm64', entrypoint, command: monitor,
                volumes: [emulator.qemu + ':/qemu:ro', bundle + ':/app/cli.js:ro']
            };
            writeFileSync(override, JSON.stringify({ services: { monitor: service } }));
        } else {
            const base = /^FROM (\S+)$/m.exec(readFileSync(join(checkout, 'Dockerfile'), 'utf8'))?.[1];
            assert.ok(base, 'Cannot determine the required local base image');
            assert.equal(platform(base), host);
            const image = project + '-' + stage;
            assert.equal(docker('image', 'ls', '-q', image), '');
            const service = { image, platform: host, build: { context: checkout } };
            writeFileSync(override, JSON.stringify({ services: { monitor: service } }));
            compose('build', '--pull=false', 'monitor');
            images.push(image);
            assert.equal(platform(image), host);
        }
        return bytes;
    }
    function start(bundle: Buffer) {
        compose('up', '--detach', '--no-build', '--pull', 'never', '--force-recreate', 'monitor');
        const id = compose('ps', '--quiet', 'monitor');
        assert.ok(id);
        const [info] = JSON.parse(docker('inspect', id));
        assert.equal(info.State.Status, 'running');
        assert.equal(info.HostConfig.ReadonlyRootfs, true);
        assert.equal(info.HostConfig.NetworkMode, 'none');
        assert.deepEqual(info.Config.Cmd, monitor);
        for (const [target, path] of Object.entries({ state, data, backups })) {
            const mount = info.Mounts.find((item: { Destination: string }) => item.Destination === '/' + target);
            assert.equal(mount.Type, 'bind');
            assert.equal(mount.Source, path);
        }
        const running = join(root, 'running.js');
        docker('cp', id + ':/app/cli.js', running);
        assert.deepEqual(readFileSync(running), bundle);
        return id;
    }
    function stop(id: string) {
        compose('stop', '--timeout', '15', 'monitor');
        assert.equal(docker('inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', id), 'exited 0');
    }
    async function observed(count: number, occurrences = 1) {
        const until = Date.now() + 30000;
        do {
            const lines = compose('logs', '--no-color', '--no-log-prefix', 'monitor').split('\n');
            const matches = lines.filter(line => line.startsWith(`Stored: 1 vault, ${count} revisions,`));
            if (matches.length >= occurrences) {
                console.log(matches.at(-1));
                return;
            }
            await Bun.sleep(250);
        } while (Date.now() < until);
        throw Error('Monitor did not report expected counts. ' + compose('logs', '--no-color', 'monitor'));
    }
    function restart(id: string) {
        const started = () => docker('inspect', '--format', '{{.State.StartedAt}}', id);
        const initial = started();
        compose('restart', '--timeout', '15', 'monitor');
        assert.equal(compose('ps', '--quiet', 'monitor'), id);
        assert.notEqual(started(), initial);
    }
    const run = (...args: string[]) => compose('run', '--pull', 'never', '--rm', '-T', 'monitor', ...args);
    const exec = (...args: string[]) => compose('exec', '-T', 'monitor', ...entrypoint, ...args);
    return { state, data, backups, prepare, start, stop, observed, restart, run, exec };
}

export async function verifyDeployment(base: RevisionSnapshot, left: RevisionSnapshot, right: RevisionSnapshot) {
    const { previous, emulator } = options();
    using cleanup = new DisposableStack();
    const { vaultId } = base.revision;
    const vault = ['--vault', vaultId];
    const app = deployment(cleanup, emulator);
    const config = () => readFileSync(join(app.state, 'store/config.json'));
    const path = join(app.data, 'store/revisions.sqlite');
    const database = () => readFileSync(path);
    const copy = (side: string) =>
        app.exec('complete', ...store, '/backups/' + side, ...vault, '--apply');
    function receipt(row: RevisionSnapshot, location = store): StorageReceipt {
        const { revisionId } = row.revision;
        const result = JSON.parse(app.exec('receipt', ...location, ...vault, '--revision', revisionId));
        assert.deepEqual(result, { vaultId, revisionId, bytes: row.bytes.byteLength, recordedAt: result.recordedAt });
        return result;
    }

    await seed(previous, join(app.backups, 'left'), [base, left]);
    await seed(current, join(app.backups, 'right'), [base, right]);
    const first = app.prepare(previous, 'initial');
    app.run('init', ...store);
    const before = config();
    const old = app.start(first);
    assert.equal(copy('left'), 'Copied revisions: 2. Complete heads: 1.');
    await app.observed(2);
    app.stop(old);
    const initial = database();
    const version = format(path);
    assert.ok(version === 1 || version === 2);

    const next = app.prepare(current, 'replacement');
    if (previous !== current) assert.ok(!first.equals(next), 'Expected two different CLI bundles');
    app.run('check', ...store);
    const id = app.start(next);
    assert.notEqual(id, old);
    await app.observed(2);
    app.exec('export', ...store, '/backups/latest', ...vault);
    assert.deepEqual(readFileSync(join(app.backups, 'latest')), Buffer.from(left.bytes));
    if (version === 1) assert.throws(() => receipt(left), /\(receipt-unavailable\)/);
    assert.deepEqual(database(), initial);
    assert.equal(copy('right'), 'Copied revisions: 1. Complete heads: 2.');
    await app.observed(3);
    assert.equal(format(path), 2);
    const legacy = receipt(left);
    if (version === 1) assert.equal(legacy.recordedAt, null);
    else assert.ok(Number.isSafeInteger(legacy.recordedAt));
    const saved = receipt(right);
    assert.ok(Number.isSafeInteger(saved.recordedAt));
    console.log('SQLite format', version, '→ 2. Verified both receipt timestamps.');
    const final = database();
    assert.equal(copy('right'), 'Copied revisions: 0. Complete heads: 2.');
    app.exec('backup', ...store, 'copy', '--backup-dir', '/backups');
    app.restart(id);
    await app.observed(3, 2);
    assert.equal(app.exec('check', '/backups/copy'), app.exec('check', ...store));
    assert.deepEqual(receipt(right), saved);
    assert.deepEqual(receipt(right, ['/backups/copy']), saved);
    assert.throws(() => app.exec('export', ...store, '/backups/ambiguous', ...vault), /\(ambiguous\)/);
    assert.equal(existsSync(join(app.backups, 'ambiguous')), false);
    const index = JSON.parse(app.exec('list', ...store, ...vault));
    assert.deepEqual(index.heads, [left.revision.revisionId, right.revision.revisionId].sort());
    assert.equal(index.revisions.length, 3);
    const exported = [base, left, right].map((record, i) => {
        const file = 'record-' + i;
        app.exec('export', ...store, '/backups/' + file, ...vault, '--revision', record.revision.revisionId);
        const bytes = readFileSync(join(app.backups, file));
        assert.deepEqual(bytes, Buffer.from(record.bytes));
        return bytes;
    });
    app.stop(id);
    assert.deepEqual(database(), final);
    assert.deepEqual(config(), before);
    console.log('Verified redeployment, restart, two branch tips, receipt, backup and three exact exports.');
    return exported;
}

if (import.meta.main) {
    const snapshot = await snapshots();
    const vaultId = nonce();
    const base = await snapshot(vaultId, 1);
    const parents = [base.revision.revisionId];
    await verifyDeployment(base, await snapshot(vaultId, 2, parents), await snapshot(vaultId, 3, parents));
}
