import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { me } from '../../../shared/p2p/tests/link';
import { openStore, storeStatus } from '../src';
import { nodeConfig } from '../src/node-config';
import { openProfile } from '../src/profile';
import { expectStored, seed, snapshots } from './cli-fixture';

const cli = join(import.meta.dir, '../src/native.ts');
let root: string, home: string, profile: string, store: string, preload: string;

beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'node-command-'));
    home = join(root, 'home');
    mkdirSync(home);
    profile = join(home, '.keewebx-headless');
    store = join(home, '.keewebx-headless-store');
    // Exercise the real command and signal handlers in a fresh process. Stop
    // at the transport boundary, before any external discovery can occur.
    preload = join(root, 'offline.ts');
    writeFileSync(preload, `
        import { mock } from 'bun:test';
        const headlessTransport = {};
        mock.module(${JSON.stringify(require.resolve('@keewebx/p2p/headless'))}, () => ({
            createHeadlessTransport: () => headlessTransport
        }));
        let stopping = false;
        headlessTransport.open = () => {
            console.log('TEST_OPEN');
            if (!stopping) setImmediate(() => process.kill(process.pid, 'SIGTERM'));
            stopping = true;
            return { async close() { console.log('TEST_CLOSED'); } };
        };
    `);
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function run(...args: string[]) {
    const child = Bun.spawnSync([process.execPath, '--no-install', '--preload', preload, cli, ...args], {
        cwd: root, env: { ...process.env, HOME: home }, timeout: 5000, killSignal: 'SIGKILL'
    });
    expect(child.signalCode).toBeFalsy();
    const output = child.stdout.toString();
    const opened = output.match(/TEST_OPEN/g)?.length ?? 0;
    const closed = output.match(/TEST_CLOSED/g)?.length ?? 0;
    const help = args[0] === '--help' ? output : '';
    return { status: child.exitCode, help, error: child.stderr.toString(), opened, closed };
}

function diagnostics(directory = profile) {
    return readFileSync(join(directory, 'diagnostics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

async function paired(directory: string, count = 1) {
    const device = await openProfile(directory, true);
    for (let i = 0; i < count; i++) {
        await device.save({ key: (await me()).publicKey, secret: nonce() }, () => true);
    }
    return device;
}

test('native help focuses on starting and unpairing without initializing the node', () => {
    const { status, help, opened } = run('--help');
    expect(status).toBe(0);
    expect(help).toMatch(/\bstart\b/);
    expect(help).toMatch(/\bunpair\b/);
    expect(help).toContain('--config');
    expect(help).toContain('--dir');
    expect(help).not.toMatch(/\b(rebuild|inbox|repair|complete)\b/);
    expect(opened).toBe(0);
    expect(existsSync(profile) || existsSync(store)).toBe(false);
});

test('unattended first start explains how to obtain an invitation before discovery begins', () => {
    const { status, error, opened } = run('start');
    expect(status).toBe(1);
    expect(error).toContain('invitationFile');
    expect(opened).toBe(0);
    expect(diagnostics()).toContainEqual(expect.objectContaining({ event: 'pairing.failed', reason: 'terminal' }));
});

test('a configured name is a trimmed display label and a fresh profile has a generic default', () => {
    const path = join(root, 'node.json');
    function settings(name?: unknown) {
        writeFileSync(path, JSON.stringify({ dir: 'node data', name }));
        return nodeConfig(['--config', path]);
    }
    expect(settings().name).toBe('Headless');
    expect(settings('  书房备份  ').name).toBe('书房备份');
    expect(settings('a'.repeat(50)).name).toBe('a'.repeat(50));
    expect(nodeConfig(['--dir', join(root, 'node data')]).name).toBe('Headless');
    for (const value of [0, null, false, [], {}, '', '  ', 'a'.repeat(51), 'one\ntwo', 'node\u202eevil']) {
        expect(() => settings(value)).toThrow();
    }
});

test('device names stay out of diagnostics and invalid labels fail before starting discovery', async () => {
    await paired(profile);
    const path = join(home, '.keewebx-headless.json');
    const name = 'Example node label';
    writeFileSync(path, JSON.stringify({ name: name + '\ninvalid' }));
    expect(run('start')).toMatchObject({ status: 2, opened: 0 });
    writeFileSync(path, JSON.stringify({ name }));
    expect(run('start')).toMatchObject({ status: 0, opened: 1 });
    expect(JSON.stringify(diagnostics())).not.toContain(name);
});

test('diagnostics track restarts and unpair, without writing when disabled', async () => {
    await paired(profile);
    const path = join(home, '.keewebx-headless.json');
    writeFileSync(path, JSON.stringify({ diagnostics: false }));
    expect(run('start').status).toBe(0);
    expect(existsSync(join(profile, 'diagnostics.jsonl'))).toBe(false);
    writeFileSync(path, JSON.stringify({ diagnostics: 'false' }));
    expect(run('start').status).toBe(2);
    writeFileSync(path, '{}');
    for (let attempt = 0; attempt < 2; attempt++) expect(run('start').status).toBe(0);
    expect(run('unpair').status).toBe(0);
    const events = diagnostics().map(entry => entry.event).filter(event => /^(node|profile|storage)\./.test(event));
    const session = ['node.started', 'storage.opened', 'node.listening', 'node.stopped'];
    expect(events).toEqual([...session, ...session, 'profile.unpaired']);
});

test('start reuses the existing profile across restarts and exits cleanly on SIGTERM', async () => {
    const original = await paired(profile);
    expect(run('start')).toMatchObject({ status: 0, opened: 1, closed: 1 });
    expect(storeStatus(store)).toMatchObject({ vaults: 0, revisions: 0 });
    const record = await (await snapshots())(nonce(), 1);
    const writer = openStore(store);
    try { await writer.putIfAbsent(record, () => {}); }
    finally { writer.close(); }
    writeFileSync(join(home, '.keewebx-headless.json'), JSON.stringify({ invitationFile: 'new.kwx-pair' }), { mode: 0o600 });
    expect(run('start')).toMatchObject({ status: 0, opened: 1, closed: 1 });
    expect(existsSync(join(home, 'new.kwx-pair'))).toBe(false);
    const reopened = await openProfile(profile);
    expect(reopened.local.publicKey === original.local.publicKey).toBe(true);
    expect((await reopened.devices()).length).toBe(1);
    await expectStored(store, record);
});

test('first start resolves the profile, store and invitation relative to the selected configuration', async () => {
    const folder = join(root, 'config');
    mkdirSync(folder);
    writeFileSync(join(folder, 'node.json'), JSON.stringify({
        profile: 'device', store: 'history', invitationFile: 'invitation.kwx-pair'
    }), { mode: 0o600 });
    const result = run('start', '--config', 'config/node.json');
    expect(result.opened).toBeGreaterThan(0);
    expect(result.closed).toBe(result.opened);
    expect(statSync(join(folder, 'invitation.kwx-pair')).size).toBeGreaterThan(0);
    const entries = diagnostics(join(folder, 'device'));
    expect(entries).toContainEqual(expect.objectContaining({ event: 'pairing.started' }));
    expect(JSON.stringify(entries)).not.toContain(readFileSync(join(folder, 'invitation.kwx-pair'), 'utf8'));
    expect(storeStatus(join(folder, 'history')).revisions).toBe(0);
    expect((await (await openProfile(join(folder, 'device'))).devices()).length).toBe(0);
    expect(existsSync(profile) || existsSync(store)).toBe(false);
});

test('unpair removes only paired records and is safe to repeat', async () => {
    const selected = join(home, 'selected');
    const other = await paired(profile);
    const original = await paired(selected, 2);
    const record = await (await snapshots())(nonce(), 1);
    const directory = join(home, 'snapshots');
    await seed(directory, record);
    const note = join(selected, 'keep.txt');
    writeFileSync(note, 'preserved', { mode: 0o600 });
    writeFileSync(join(home, '.keewebx-headless.json'), JSON.stringify({
        profile: 'selected', store: 'snapshots'
    }), { mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt++) {
        const { status, opened } = run('unpair');
        expect(status).toBe(0);
        expect(opened).toBe(0);
        const reopened = await openProfile(selected);
        expect(reopened.local.publicKey === original.local.publicKey).toBe(true);
        expect((await reopened.devices()).length).toBe(0);
        expect((await other.devices()).length).toBe(1);
        expect(readFileSync(note, 'utf8')).toBe('preserved');
        await expectStored(directory, record);
    }
});

test('a directory works without settings and never falls back to a different pairing', async () => {
    const other = await paired(profile);
    const dir = join(root, 'node data');
    writeFileSync(join(home, '.keewebx-headless.json'), JSON.stringify({ profile }));
    expect(run('start', '--dir', 'node data').error).toContain('invitationFile');
    expect(diagnostics(join(dir, 'profile'))[0].event).toBe('node.started');
    expect(storeStatus(join(dir, 'store')).revisions).toBe(0);
    const saved = await paired(join(dir, 'profile'));
    expect(run('start', '--dir', dir)).toMatchObject({ status: 0, opened: 1 });
    writeFileSync(join(home, '.keewebx-headless.json'), JSON.stringify({ dir }));
    expect(run('start')).toMatchObject({ status: 0, opened: 1 });
    expect(run('unpair', '--dir', dir).status).toBe(0);
    expect(await saved.devices()).toHaveLength(0);
    expect(await other.devices()).toHaveLength(1);
    expect(storeStatus(join(dir, 'store')).revisions).toBe(0);
});

test('a second start cannot take over a running profile', async () => {
    await paired(profile);
    const db = new Database(join(profile, 'listener.lock'));
    try {
        db.exec('BEGIN IMMEDIATE');
        const duplicate = run('start');
        expect(duplicate).toMatchObject({ status: 1, opened: 0 });
        expect(duplicate.error).toContain('already in use');
        expect(diagnostics()).toContainEqual(expect.objectContaining({ event: 'storage.failed', reason: 'busy' }));
    } finally { db.close(); }
    expect(run('start')).toMatchObject({ status: 0, opened: 1 });
});

test('an explicit config can override just the profile using a home-relative path', async () => {
    const selected = await paired(join(home, 'selected'));
    const other = await paired(profile);
    writeFileSync(join(root, 'node.json'), JSON.stringify({ profile: '~/selected' }), { mode: 0o600 });
    expect(run('unpair', '--config', 'node.json').status).toBe(0);
    expect((await selected.devices()).length).toBe(0);
    expect((await other.devices()).length).toBe(1);
});

test('incomplete unpair arguments never clear the default profile', async () => {
    const device = await paired(profile);
    for (const args of [['--config'], ['--config', ''], ['--config', 'missing', '--config', 'other'],
        ['--dir'], ['--dir', ''], ['--dir', '--config'], ['--dir', 'a', '--config', 'b']]) {
        expect(run('unpair', ...args).status).toBe(2);
    }
    expect((await device.devices()).length).toBe(1);
});

test.each(['start', 'unpair'])('%s rejects bad configuration without falling back to defaults', async command => {
    const device = await paired(profile);
    const path = join(root, 'node.json');
    for (const contents of [undefined, '{', '[]', '{"unrecognized":true}', '{"profile":""}',
        '{"store":"  "}', '{"invitationFile":""}', '{"profile":false}']) {
        if (contents !== undefined) writeFileSync(path, contents, { mode: 0o600 });
        const { status, opened } = run(command, '--config', path);
        expect(status).toBe(2);
        expect(opened).toBe(0);
    }
    expect((await device.devices()).length).toBe(1);
    expect(existsSync(store)).toBe(false);
}, 15000);
