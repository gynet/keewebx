/**
 * Builds the prototype extension that carries the whole KeeWebX app, so no
 * separate app tab or website is needed. Output: dist/chrome-vault.
 * Requires a production build of core/ui (`bun run build` at the root).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { buildArgon2WorkerSource } from '../../../../core/vault/src/util/kdbxweb/argon2-worker-source';

const root = path.resolve(__dirname, '..');
const coreDist = path.join(root, '../../../dist');
const out = path.join(root, 'dist/chrome-vault');
const appDir = path.join(out, 'app');

if (!fs.existsSync(path.join(coreDist, 'js/next.js'))) {
    throw new Error('dist is missing: run `bun run build` at the repo root first');
}

const build = spawnSync('bunx', ['webpack', '--mode=production'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, KW_BROWSER: 'chrome', KW_VAULT: '1' }
});
if (build.status !== 0) {
    process.exit(build.status ?? 1);
}

fs.rmSync(appDir, { recursive: true, force: true });
fs.cpSync(coreDist, appDir, {
    recursive: true,
    // The extension package itself provides offline use.
    filter: (src) => !path.basename(src).startsWith('service-worker')
});

const loader = require.resolve('hash-wasm/dist/argon2.umd.min.js', { paths: [path.join(root, '../../../core/vault')] });
fs.writeFileSync(
    path.join(appDir, 'js/argon2-worker.js'),
    buildArgon2WorkerSource(fs.readFileSync(loader, 'utf8'))
);

// The page talks to the extension through the same bridge script that gets
// injected into website tabs.
for (const entry of ['index.html', 'next.html', 'classic.html', 'classic/index.html']) {
    const entryPath = path.join(appDir, entry);
    const html = fs.readFileSync(entryPath, 'utf8');
    const script = new RegExp(`<script[^>]*src="js/next\\.js[^\"]*"[^>]*><\\/script>`);
    if (!script.test(html)) throw new Error(`next.js script tag not found in ${entry}`);
    // The file-URL policy is unused on extension pages with a stricter inline-script policy.
    const embedded = html.replace(/<script id="kw-local-html-policy">[\s\S]*?<\/script>/, '');
    fs.writeFileSync(entryPath, embedded.replace(script, tag => `<script src="../js/content-keeweb.js"></script>${tag}`));
}

console.log(`Built ${path.relative(process.cwd(), out)}`);
