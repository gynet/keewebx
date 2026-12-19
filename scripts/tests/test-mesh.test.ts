import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { testFiles } from '../test-isolated';
import { selectModules } from '../test-mesh';

const root = resolve(import.meta.dir, '../..');

test('Mesh defaults to all modules and runs requested modules once in order', () => {
    expect(selectModules([]).map(group => group.name))
        .toEqual(['pairing', 'members', 'versions', 'conflicts', 'sync', 'headless']);
    expect(selectModules(['sync', 'versions', 'sync']).map(group => group.name))
        .toEqual(['sync', 'versions']);
    expect(() => selectModules(['sync', 'typo'])).toThrow('Unknown Mesh test module: typo');
});

test('each selected suite exists and belongs to a single Mesh module', () => {
    const paths = selectModules([]).flatMap(group => group.files)
        .map(({ workspace, file }) => resolve(root, workspace, file));
    expect(paths.filter(path => !existsSync(path))).toEqual([]);
    expect(new Set(paths).size).toBe(paths.length);
});

for (const workspace of ['extensions/keewebx-mesh', 'shared/sync']) {
    test(`Mesh includes every test file in ${workspace}`, () => {
        const cwd = resolve(root, workspace);
        const registered = selectModules([]).flatMap(group => group.files)
            .filter(item => item.workspace === workspace)
            .map(item => resolve(cwd, item.file));
        expect(registered.sort()).toEqual(testFiles(cwd).map(file => resolve(cwd, file)).sort());
    });
}
