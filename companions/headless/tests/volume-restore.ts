import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { exportRevision, rebuildStore, StorageError } from '../src';
import { openDirectory } from '../src/files';
import { names, paths, prepareTrial, scenarios, verifyStore, verifyTrial, type Samples } from './volume-trial';

const format = 'keewebx-volume-kdbx-v1';
interface Fixture {
    save(title: string, parent?: ArrayBuffer): Promise<ArrayBuffer>;
    inspect(bytes: ArrayBuffer): Promise<{ id: string; title: string; history: string[] }>;
}

function title(label: string) {
    return label[0].toUpperCase() + label.slice(1);
}

async function prepare(root: string, fixture: Fixture) {
    const files: Samples = new Map();
    for (const name of names) {
        const [first, ...children] = scenarios[name];
        const parent = await fixture.save(title(first));
        files.set(first, new Uint8Array(parent));
        for (const label of children) {
            files.set(label, new Uint8Array(await fixture.save(title(label), parent.slice(0))));
        }
    }
    await prepareTrial(root, format, files);
    assert.deepEqual((await verifyTrial(root, format)).files, files);
}

type Trial = Awaited<ReturnType<typeof verifyTrial>>;

async function restore(root: string, output: string, trial: Trial, fixture: Fixture) {
    const restored = join(output, 'restored');
    await rebuildStore(paths(root).copy, restored);
    const { storeId } = openDirectory(restored);
    assert.ok(storeId !== trial.source && storeId !== trial.copy);
    assert.deepEqual(await verifyStore(restored, storeId, trial.rows), trial.files);

    const ambiguous = join(output, 'ambiguous.kdbx');
    await assert.rejects(exportRevision(restored, trial.rows.fork[0].vaultId, ambiguous), { code: 'ambiguous' });
    assert.equal(existsSync(ambiguous), false);
    for (const name of names) {
        const records = trial.rows[name];
        let original: string | undefined;
        for (const [index, label] of scenarios[name].entries()) {
            const { vaultId, revisionId } = records[index];
            const file = join(output, label + '.kdbx');
            // Require automatic selection of the single complete tip.
            await exportRevision(restored, vaultId, file, label === 'latest' ? undefined : revisionId);
            const bytes = Uint8Array.from(readFileSync(file));
            assert.deepEqual(bytes, trial.files.get(label));
            const entry = await fixture.inspect(bytes.buffer);
            if (index === 0) original = entry.id;
            assert.equal(entry.id, original);
            assert.equal(entry.title, title(label));
            assert.deepEqual(entry.history, index === 0 ? [] : [title(scenarios[name][0])]);
        }
    }
}

async function verify(root: string, keep: string | undefined, fixture: Fixture) {
    const trial = await verifyTrial(root, format);
    const parent = realpathSync(keep ?? tmpdir());
    assert.ok(parent !== root && !parent.startsWith(root + sep), 'Choose a separate output parent');
    const output = mkdtempSync(join(parent, 'keewebx-readback-'));
    try {
        await restore(root, output, trial, fixture);
        const report = {
            format, trial: basename(root), verifiedAt: new Date().toISOString(),
            platform: process.platform, arch: process.arch, bun: Bun.version,
            stores: ['original', 'backup', 'restored'], revisionsPerStore: trial.files.size,
            receiptsPerStore: trial.files.size, latest: title(scenarios.latest[1]),
            branches: scenarios.fork.slice(1).map(title), kdbx41Exports: trial.files.size,
            hostRestart: 'unverified', powerLoss: 'unverified',
            readbackDirectory: keep ? basename(output) : undefined
        };
        const json = JSON.stringify(report);
        if (keep) {
            writeFileSync(join(output, 'report.json'), json + '\n', { flag: 'wx', mode: 0o600 });
        }
        console.log(json);
    } finally {
        if (!keep) rmSync(output, { recursive: true, force: true });
    }
}

export async function runVolumeTrial(fixture: Fixture) {
    const [command, path, flag, parent, ...extra] = process.argv.slice(2);
    if (!path?.trim() || (command !== 'prepare' && command !== 'verify') || extra.length ||
        (flag !== undefined && (command !== 'verify' || flag !== '--keep' || !parent?.trim()))) {
        console.error('Usage: prepare <existing-parent> | verify <trial-directory> [--keep <existing-output-parent>]');
        process.exitCode = 2;
        return;
    }
    try {
        if (command === 'prepare') {
            const root = mkdtempSync(join(realpathSync(path), 'keewebx-volume-'));
            await prepare(root, fixture);
            console.log(root);
        } else {
            await verify(resolve(path), parent, fixture);
        }
    } catch (error) {
        const code = error instanceof StorageError ? error.code : 'invalid trial, output or file contents';
        console.error(`Volume trial ${command} failed (${code}).`);
        process.exitCode = 1;
    }
}
