import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBoundaries } from '../check-boundaries';

const project = fileURLToPath(new URL('../../', import.meta.url));
const patterns: string[] = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')).workspaces;

// Exercise real package names, export maps and symlink resolution without writing
// test imports into any application's source tree.
function check(sources: Record<string, string>) {
    const root = mkdtempSync(path.join(project, 'scripts/tests/.boundaries-'));
    function write(file: string, contents = '') {
        const target = path.join(root, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, contents);
    }
    const config = JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'bundler' } });
    try {
        mkdirSync(path.join(root, 'node_modules/@keewebx'), { recursive: true });
        for (const pattern of patterns) {
            for (const file of new Bun.Glob(pattern + '/package.json').scanSync({ cwd: project })) {
                const dir = path.dirname(file);
                const manifest = readFileSync(path.join(project, file), 'utf8');
                const pkg = JSON.parse(manifest);
                write(file, manifest);
                symlinkSync(path.join(root, dir), path.join(root, 'node_modules', pkg.name), 'junction');
                for (const target of Object.values(pkg.exports ?? {})) {
                    if (typeof target === 'string') write(path.join(dir, target));
                    else if (target && typeof target === 'object') {
                        for (const file of Object.values(target)) {
                            if (typeof file === 'string') write(path.join(dir, file));
                        }
                    }
                }
                if (pkg.exports?.['.'] !== './index.ts') {
                    write(dir + '/tsconfig.json', config);
                    write(dir + (dir === 'core/db' ? '/lib' : '/src') + '/index.ts');
                }
            }
        }
        write('extensions/tsconfig.json', JSON.stringify({ compilerOptions: {
            module: 'ESNext', moduleResolution: 'bundler', paths: { 'app/*': ['../core/ui/src/*'] }
        } }));
        write('extensions/connect/client/userscript/tsconfig.json', config);
        write('extensions/connect/client/userscript/src/index.ts');
        write('core/ui/src/extension-host/vault-sync.ts');
        write('core/vault/src/extension-host/registry.ts');
        write('core/vault/src/extension-host/storage.ts');
        write('core/ui/src/i18n.ts');
        for (const [file, text] of Object.entries(sources)) write(file, text);
        return checkBoundaries(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test('workspace exports resolve to the right owner and nested packages are visited once', () => {
    const result = check({
        'core/ui/src/extension-host/vault-sync.ts': "require('@keewebx/mesh-extension')",
        'core/vault/src/extension-host/storage.ts': "import '@keewebx/webdav/storage'",
        'extensions/keewebx-mesh/index.ts': "import '@keewebx/p2p/browser'; import '@keewebx/linked-local-file/contract'",
        'extensions/keewebx-mesh/backup/storage.ts': "import '@keewebx/backup'",
        'extensions/webdav/storage.ts': "import '@keewebx/browser-auth'",
        'extensions/connect/index.ts': "import './server'; import 'app/i18n'",
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/diagnostics'",
        'shared/sync/src/index.ts': "import type { Guard } from '@keewebx/mesh'; export { type Guard } from '@keewebx/mesh'",
        'shared/mesh/src/index.ts': "import '@keewebx/crypto'",
        'shared/backup/src/index.ts': "import '@keewebx/crypto'",
        'companions/headless/src/index.ts': "import '@keewebx/sync/revision'; import 'bun:sqlite'; import '@keewebx/p2p/headless'",
        'extensions/connect/tests/ignored.ts': "import '@keewebx/missing'",
        'extensions/webdav/ignored.spec.ts': "import '@keewebx/missing'",
        'extensions/themes/node_modules/ignored/index.ts': "import '@keewebx/missing'"
    });
    expect(result).toEqual({ errors: [], checked: 16 });
});

test('the browser extension cannot import the native WebRTC implementation', () => {
    const { errors } = check({ 'extensions/keewebx-mesh/index.ts': "import '@keewebx/p2p/headless'" });
    expect(errors).toEqual([
        'extensions/keewebx-mesh/index.ts:1: Only the headless companion may use the native transport (@keewebx/p2p/headless)'
    ]);
});

test('a parent cannot lend its permissions to a nested workspace', () => {
    const { errors } = check({
        'extensions/keewebx-mesh/backup/index.ts': "import '@keewebx/p2p/browser'",
        'extensions/webdav/browser-auth/index.ts': "import '../storage'",
        'extensions/connect/client/src/index.ts': "import '../../server'",
        'extensions/connect/diagnostics/src/index.ts': "import '@keewebx/crypto'",
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/connect'"
    });
    expect(errors.sort()).toEqual([
        'extensions/keewebx-mesh/backup/index.ts:1: Only KeeWebX Mesh may use the browser transport (@keewebx/p2p/browser)',
        'extensions/webdav/browser-auth/index.ts:1: Use the public extension package entry point (../storage)',
        'extensions/connect/client/src/index.ts:1: Use the public extension package entry point (../../server)',
        'extensions/connect/diagnostics/src/index.ts:1: diagnostics must not import crypto (@keewebx/crypto)',
        'extensions/connect/client/userscript/src/index.ts:1: client-extension must not import connect (@keewebx/connect)'
    ].sort());
});

test('shared services stay independent and Mesh grants cannot enter Sync at runtime', () => {
    const { errors } = check({
        'shared/sync/src/index.ts': [
            "import { type Guard, Permissions } from '@keewebx/mesh';",
            "export * from '@keewebx/mesh';",
            "import('@keewebx/mesh');",
            "import { type Guard } from '@keewebx/mesh';",
            "type Guard = import('@keewebx/mesh').Guard;"
        ].join('\n'),
        'shared/mesh/src/index.ts': "import '@keewebx/sync'",
        'shared/backup/src/index.ts': "import '@keewebx/mesh'",
        'companions/headless/src/index.ts': "import '@keewebx/p2p/browser';\nimport '../../../core/vault/src'"
    });
    expect(errors.sort()).toEqual([
        ...[1, 2, 3].map(line => `shared/sync/src/index.ts:${line}: Sync may only import types from Mesh (@keewebx/mesh)`),
        'shared/mesh/src/index.ts:1: mesh must not import sync (@keewebx/sync)',
        'shared/backup/src/index.ts:1: backup must not import mesh (@keewebx/mesh)',
        'companions/headless/src/index.ts:1: Only KeeWebX Mesh may use the browser transport (@keewebx/p2p/browser)',
        'companions/headless/src/index.ts:2: headless must not import vault (../../../core/vault/src)'
    ].sort());
});

test('bare libraries and nested dependencies cannot impersonate a permitted workspace', () => {
    const { errors } = check({
        'shared/mesh/src/index.ts': "import 'node:fs'",
        'shared/backup/src/index.ts': "import 'unlisted-library'",
        'companions/headless/src/index.ts': "import 'node:path';\nimport 'local-library'",
        'companions/headless/node_modules/local-library/index.ts': ''
    });
    expect(errors.sort()).toEqual([
        'shared/mesh/src/index.ts:1: Expected a local or shared import (node:fs)',
        'shared/backup/src/index.ts:1: Expected a local or shared import (unlisted-library)',
        'companions/headless/src/index.ts:2: Expected a local or shared import (local-library)'
    ].sort());
});

test('private implementations, incorrect hosts and unresolved aliases fail with a location', () => {
    const { errors } = check({
        'core/ui/src/index.ts': [
            "export * from '@keewebx/mesh-extension';", "import '@keewebx/connect/server';",
            "import '@keewebx/themes/private';", "require('vault/extensions/core/connect');",
            "import '../../../extensions/themes/private';"
        ].join('\n'),
        'extensions/themes/private.ts': '',
        'extensions/connect/index.ts': "import './server/internal'",
        'extensions/connect/server/internal.ts': '',
        'extensions/webdav/storage.ts': "import './helper'",
        'extensions/webdav/helper.ts': "import './storage'; import 'app/i18n'"
    });
    expect(errors.sort()).toEqual([
        'core/ui/src/index.ts:1: Use the registered KeeWebX Mesh contribution (@keewebx/mesh-extension)',
        'core/ui/src/index.ts:2: Only the Connect frontend may import the Connect server (@keewebx/connect/server)',
        'core/ui/src/index.ts:3: Unresolved or mismatched workspace import (@keewebx/themes/private)',
        'core/ui/src/index.ts:4: Unresolved internal import (vault/extensions/core/connect)',
        'core/ui/src/index.ts:5: Use the public extension package entry point (../../../extensions/themes/private)',
        'extensions/connect/index.ts:1: Import the Connect server through server/index.ts (./server/internal)',
        'extensions/webdav/helper.ts:1: Vault-side adapters must not import UI (app/i18n)'
    ].sort());
});

test('reject the old tree and obsolete extension roots even when empty of code', () => {
    const old = ['modules', 'core/ui/src/extensions', 'core/vault/src/extensions', 'core/vault/src/comp/device-sync'];
    const { errors } = check(Object.fromEntries(old.map(dir => [dir + '/README.md', ''])));
    expect(errors.sort()).toEqual(old.map(dir => 'Remove obsolete ' + dir).sort());
});

test('reject unowned packages and redirects to private entry points', () => {
    const { errors } = check({
        'extensions/browser-auth/index.ts': '',
        'extensions/connect/package.json': JSON.stringify({
            name: '@keewebx/connect', exports: { '.': './index.ts', './server': './server/private.ts' }
        }),
        'extensions/connect/server/private.ts': ''
    });
    expect(errors.sort()).toEqual([
        '@keewebx/connect/server must export ./server/index.ts',
        'Unregistered workspace extensions/browser-auth'
    ]);
});
