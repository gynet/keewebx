import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

function ephemeralTls() {
    const dir = mkdtempSync(join(tmpdir(), 'dav-test-'));
    try {
        const key = join(dir, 'server.key'), cert = join(dir, 'server.pem');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
            '-keyout', key, '-out', cert], { stdio: 'ignore' });
        return { key: readFileSync(key), cert: readFileSync(cert) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function listen(server: Server) {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
}

/** A simulated login gate in front of the loopback DAV fixture. Browser TLS, cookie
 * selection, preflights and all KeeWebX code run normally. No Cloudflare or IdP calls. */
export async function accessGateway(app: string, vault: string, site: 'same-origin' | 'same-site' | 'cross-site') {
    const tls = ephemeralTls();
    const upstream = new URL(vault);
    const assets = new URL(app);
    if (![upstream, assets].every(url => ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('Local fixtures only');
    const calls: Array<{ method: string; origin?: string; cookie: boolean; basic: boolean; path: string; status: number }> = [];
    const state = { session: '', allowOrigin: '', allowCredentials: true, requireSession: true, challenge: 403, strict: false };
    const forward = (req: IncomingMessage, res: ServerResponse, dav: boolean) => {
        const target = dav ? upstream : assets;
        const headers = { ...req.headers, host: target.host };
        delete headers.cookie;
        if (!dav) delete headers.authorization;
        if (headers.destination) headers.destination = target.origin + new URL(headers.destination).pathname;
        const transport = request({ host: '127.0.0.1', port: target.port, path: req.url, method: req.method, headers }, response => {
            for (const [key, value] of Object.entries(response.headers)) {
                if (value && !/^(access-control-|set-cookie|www-authenticate|location|connection)/i.test(key)) res.setHeader(key, value);
            }
            res.writeHead(response.statusCode!);
            response.pipe(res);
        });
        transport.on('error', () => res.destroy());
        req.pipe(transport);
    };
    const web = createServer(tls, (req, res) => forward(req, res, false));
    const gateway = createServer(tls, (req, res) => {
        const path = new URL(req.url!, origin).pathname;
        res.setHeader('Cache-Control', 'no-store');
        if (path === '/sign-in' || path === '/') {
            if (req.headers.authorization || req.headers.referer) return res.writeHead(400).end();
            state.session = 'lab_session=' + randomUUID();
            res.setHeader('Set-Cookie', state.session + '; HttpOnly; Secure; Path=/; SameSite=' + (state.strict ? 'Strict' : 'None'));
            return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Simulated sign-in</title><h1>Test session started</h1>');
        }
        if (!path.includes('.kdbx')) return forward(req, res, false);
        const cookie = !!state.session && req.headers.cookie?.split(/;\s*/).includes(state.session) === true;
        const call = { method: req.method!, origin: req.headers.origin, path, cookie, basic: !!req.headers.authorization, status: 0 };
        calls.push(call);
        res.on('finish', () => { call.status = res.statusCode; });
        if (req.headers.origin === appOrigin) {
            res.setHeader('Access-Control-Allow-Origin', state.allowOrigin || appOrigin);
            if (state.allowCredentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, GET, HEAD, PUT, MOVE, DELETE');
            res.setHeader('Access-Control-Allow-Headers', 'Authorization, Cache-Control, Content-Type, Destination, Overwrite, If-Match, If-None-Match, If');
            res.setHeader('Access-Control-Expose-Headers', 'ETag, Last-Modified');
        }
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        if (state.requireSession && !cookie) {
            if (state.challenge === 302) res.setHeader('Location', '/sign-in');
            return res.writeHead(state.challenge, { 'Content-Type': 'text/html' }).end('<p>Sign in</p>');
        }
        forward(req, res, true);
    });
    const origin = await listen(gateway);
    const appOrigin = site === 'same-origin' ? origin : (await listen(web)).replace('127.0.0.1', site === 'same-site' ? '127.0.0.1' : 'localhost');
    return { appOrigin, origin, url: origin + upstream.pathname, state, calls,
        close: () => { for (const server of [web, gateway]) { server.closeAllConnections(); server.close(); } } };
}
