import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseArchives, releasePlan, verifyArchives } from '../release.mjs';

const source = 'a'.repeat(40);
const version = '0.5.0-beta.1';
const tag = 'v' + version;
const versions = { app: version, ui: version, cli: version };
const candidate = { source, versions };

test('manual builds are artifacts only unless a Beta is explicitly requested', () => {
    expect(releasePlan(candidate)).toEqual({
        source, version: tag, title: 'KeeWebX 0.5.0 Beta 1', web: 'keewebx-web-' + tag,
        beta: true, publish: false
    });
    const plan = releasePlan({ ...candidate, publishBeta: true });
    expect(plan.publish).toBe(true);
    expect(releasePlan({ ...candidate, tag })).toEqual(plan);
    expect(() => releasePlan({ ...candidate, publishBeta: true, tag })).toThrow();
    expect(() => releasePlan({ ...candidate, manualTag: tag })).toThrow();
    expect(() => releasePlan({ ...candidate, manualTag: 'v0.5.0' })).toThrow();
});

test('stable tags and existing stable archives retain their names', () => {
    const stable = { source, versions: { app: '0.4.19', ui: '0.4.19' } };
    const plan = releasePlan({ ...stable, tag: 'v0.4.19' });
    expect(plan.beta).toBe(false);
    expect(plan.publish).toBe(true);
    expect(plan.web).toBe('keewebx-new-v0.4.19');
    expect(releasePlan({ ...stable, manualTag: 'v0.4.19' })).toEqual(plan);
    expect(releasePlan(stable).version).toBe('dev-aaaaaaa');
    expect(releasePlan(stable).publish).toBe(false);
    expect(() => releasePlan({ ...stable, publishBeta: true })).toThrow();
    expect(releaseArchives('v0.4.19')).toHaveLength(2);
});

test('reject mismatched app, UI and native versions and unrelated tags', () => {
    for (const bad of ['v0.5.0', 'v0.5.0-beta.2', 'v0.5.0-beta.01', 'v0.5.0-beta.0',
        'v0.5.0-rc.1', 'v0.5.0-extension', 'v0.5.0-beta.1-extra']) {
        expect(() => releasePlan({ ...candidate, tag: bad })).toThrow();
    }
    for (const key of ['app', 'ui', 'cli']) {
        expect(() => releasePlan({ source, tag, versions: { ...versions, [key]: '0.4.19' } })).toThrow();
    }
});

test('Beta requires both Web formats and each native target with an exact checksum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keewebx-release-'));
    const archives = ['keewebx-web-' + tag + '.zip', 'keewebx-web-' + tag + '.tar.gz',
        ...['linux-x64', 'linux-arm64', 'macos-x64', 'macos-arm64']
            .map(platform => 'keewebx-headless-' + tag + '-' + platform + '.tar.gz')];
    try {
        const checksum = createHash('sha256').update('test').digest('hex');
        expect(() => verifyArchives(dir, tag)).toThrow();
        for (const file of archives) {
            writeFileSync(join(dir, file), 'test');
            writeFileSync(join(dir, file + '.sha256'), checksum + '  ' + file + '\n');
        }
        expect(verifyArchives(dir, tag).sort()).toEqual(archives.sort());
        writeFileSync(join(dir, 'old.tar.gz'), 'test');
        expect(() => verifyArchives(dir, tag)).toThrow();
        rmSync(join(dir, 'old.tar.gz'));
        writeFileSync(join(dir, archives[0]), 'changed');
        expect(() => verifyArchives(dir, tag)).toThrow();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
