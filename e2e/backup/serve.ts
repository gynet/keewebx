import { createRequire } from 'node:module';
import path from 'node:path';
const root = path.resolve(import.meta.dir, '../..');
const require = createRequire(path.join(root, 'modules/ui/package.json'));
const webpack = require('webpack');
const configFile = require.resolve('../../modules/ui/webpack.config.js');
const previewBuild = path.resolve(process.env.KEEWEBX_BACKUP_BUILD_DIR || path.join(root, '.cache/backup/site'));
const retiredBuild = previewBuild + '-retired';

async function build(output: string, preview: boolean) {
    process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW = preview ? '1' : '0';
    process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW_UNTIL = preview ? '2040-01-01T00:00:00.000Z' : '';
    delete require.cache[configFile];
    const config = require(configFile)({}, { mode: 'development' });
    config.context = path.join(root, 'modules/ui');
    config.entry = { next: path.join(import.meta.dir, 'fixture.ts') };
    config.output = { path: output, filename: 'js/[name].js', clean: true };
    config.resolveLoader = { modules: [path.join(root, 'modules/ui/node_modules'), path.join(root, 'node_modules')] };
    await new Promise<void>((resolve, reject) => webpack(config, (error: Error | null, stats: { hasErrors(): boolean; toString(): string }) => {
        if (error || stats.hasErrors()) reject(error || new Error(stats.toString())); else resolve();
    }));
}

if (!process.env.KEEWEBX_BACKUP_REUSE_BUILD) {
    await build(previewBuild, true);
    await build(retiredBuild, false);
}
let fail = false, hold = false;
let uploads: { path: string; data: string; options: string | null; account: string | null; failed: boolean }[] = [];
const pending: (() => void)[] = [];
const port = Number(process.env.KEEWEBX_E2E_PORT || 8155);
Bun.serve({ hostname: '127.0.0.1', port, async fetch(request) {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/backup-control') {
        if (request.method === 'POST') {
            const body = await request.json();
            if (body.release || body.reset) { hold = false; pending.splice(0).forEach(resolve => resolve()); }
            if (body.reset) { uploads = []; fail = false; }
            if (typeof body.fail === 'boolean') fail = body.fail;
            if (typeof body.hold === 'boolean') hold = body.hold;
        }
        return Response.json({ uploads });
    }
    if (pathname.startsWith('/backup-api/')) {
        if (request.method === 'HEAD') return new Response(null, { status: 200 });
        if (request.method !== 'PUT') return new Response(null, { status: 405 });
        const failed = fail;
        uploads.push({ path: decodeURIComponent(pathname.slice('/backup-api/'.length)),
            data: Buffer.from(await request.arrayBuffer()).toString('base64'), options: request.headers.get('X-Backup-Options'),
            account: request.headers.get('X-Backup-Account'), failed });
        if (hold) await new Promise<void>(resolve => pending.push(resolve));
        return new Response(null, { status: failed ? 503 : 201 });
    }
    const retired = pathname.startsWith('/retired/');
    const directory = retired ? retiredBuild : previewBuild;
    const asset = retired ? pathname.slice('/retired'.length) : pathname;
    const target = path.resolve(directory, '.' + (asset === '/' ? '/next.html' : asset));
    if (!target.startsWith(directory + path.sep)) return new Response('', { status: 403 });
    const file = Bun.file(target);
    return await file.exists() ? new Response(file, { headers: { 'Cache-Control': 'no-store' } }) : new Response('', { status: 404 });
} });
console.log(`Backup fixture listening on http://127.0.0.1:${port}`);
