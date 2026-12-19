import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const udid = process.argv[2];
assert.match(udid, /^[0-9a-f-]{36}$/i);
const app = 'http://127.0.0.1:8085';
const page = await (await fetch(app + '/next.html')).text();
const sample = await Bun.file(new URL('../../core/db/resources/KDBX4.1.kdbx', import.meta.url)).arrayBuffer();
const done = Promise.withResolvers();
const phases = ['switch', 'resumed', 'locked'];
const simctl = (action, ...args) => execFileSync('xcrun', ['simctl', action, udid, ...args], { timeout: 30000 });
const capture = name => simctl('io', 'screenshot', `test-results/ios/${name}.png`);

// Add the test module only to a disposable loopback origin. The production
// build on disk and the WebDriver tests keep their original app document.
const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 90,
    async fetch(request) {
        const { pathname } = new URL(request.url);
        if (request.method === 'GET') {
            if (pathname === '/next.html') {
                return new Response(page.replace('</body>', '<script type="module" src="/resume-page.mjs"></script></body>'),
                    { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            }
            if (pathname === '/resume-page.mjs' || pathname === '/controls.mjs') {
                return new Response(Bun.file(import.meta.dir + pathname), { headers: { 'Content-Type': 'text/javascript' } });
            }
            if (pathname === '/ios/sample') return new Response(Buffer.from(sample).toString('base64'));
            return fetch(app + pathname);
        }
        if (request.method !== 'POST' || !pathname.startsWith('/ios/')) return new Response(null, { status: 404 });
        const phase = pathname.slice(5);
        if (phase !== phases[0]) {
            done.reject(Error('Unexpected Safari checkpoint before ' + phases[0] + ': ' + phase));
            return new Response(null, { status: 409 });
        }
        phases.shift();
        console.log('Safari Mesh', phase);
        if (phase === 'switch') {
            simctl('launch', 'com.apple.Preferences');
            await delay(3000);
            simctl('launch', 'com.apple.mobilesafari');
        } else if (phase === 'resumed') capture('06-mesh-resumed');
        else {
            capture('07-mesh-locked');
            done.resolve();
        }
        return new Response(null, { status: 204 });
    },
    error(cause) {
        done.reject(cause);
        return new Response(null, { status: 500 });
    }
});

const deadline = setTimeout(() => done.reject(Error('Waiting for Safari checkpoint ' + phases[0])), 90000);
try {
    simctl('openurl', new URL('/next.html', server.url).href);
    await done.promise;
} catch (cause) {
    try { capture('failure'); } catch (error) { console.warn(error.name); }
    throw cause;
} finally {
    clearTimeout(deadline);
    await server.stop();
}
