import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { readFile } from 'node:fs/promises';

const { POC_CERT, POC_KEY, POC_HOST = '127.0.0.1', POC_PUBLIC_ORIGINS } = process.env;
if (Boolean(POC_CERT) !== Boolean(POC_KEY)) throw new Error('Set both POC_CERT and POC_KEY.');
if (!/^[\w.-]+$/.test(POC_HOST)) throw new Error('POC_HOST must be an IPv4 address or hostname.');
if (!POC_CERT && !['localhost', '127.0.0.1'].includes(POC_HOST)) {
    throw new Error('A LAN hostname requires trusted HTTPS for the Service Worker.');
}
const tls = POC_CERT && { cert: await readFile(POC_CERT), key: await readFile(POC_KEY) };
const protocol = tls ? 'https' : 'http';
const [appPort, ...sitePorts] = [8780, 8781, 8782, 8783];
const publicOrigins = POC_PUBLIC_ORIGINS?.split(',').map(value => {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || value.trim() !== url.origin) throw new Error('Use bare HTTPS origins.');
    return url.origin;
});
if (publicOrigins && new Set(publicOrigins).size !== 4) throw new Error('Provide four distinct public origins.');
const [app, ...sites] = publicOrigins ?? [appPort, ...sitePorts].map(port => `${protocol}://${POC_HOST}:${port}`);
const matches = [...new Set(sites.map(origin => {
    const url = new URL(origin);
    return `// @match        ${url.protocol}//${url.hostname}/*`;
}))].join('\n');

async function start(port, files) {
    const assets = new Map(await Promise.all(Object.entries(files).map(async ([path, file]) => {
        const content = (await readFile(new URL(file, import.meta.url), 'utf8'))
            .replaceAll('__APP_ORIGIN__', app)
            .replaceAll('__SITE_ORIGINS__', JSON.stringify(sites))
            .replace('// @match        __MATCH_HOST__/*', matches);
        return [path, { content, type: file.endsWith('.html') ? 'text/html' : 'text/javascript' }];
    })));
    const handle = (request, response) => {
        const asset = request.method === 'GET' && assets.get(request.url.split('?')[0]);
        if (!asset) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8`, 'Cache-Control': 'no-store' });
        response.end(asset.content);
    };
    const server = tls ? https(tls, handle) : http(handle);
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, POC_HOST, resolve));
}

const siteFiles = { '/': 'site.html', '/no-gm-connect.user.js': 'no-gm-connect.user.js' };
await Promise.all([
    start(appPort, { '/': 'app.html', '/app.js': 'app.js', '/relay.html': 'relay.html', '/worker.js': 'worker.js' }),
    ...sitePorts.map(port => start(port, siteFiles))
]);
console.log(`Test App: ${app}/\nMatching sites: ${sites[0]}/ and ${sites[1]}/\nUnmatched site: ${sites[2]}/\nInstall: ${sites[0]}/no-gm-connect.user.js`);
