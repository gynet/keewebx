import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';

declare global {
    interface Window {
        hasSelectedRelay?(): Promise<boolean>;
    }
}

const host = '127.0.0.1';

async function availablePort() {
    const socket = createServer();
    socket.listen(0, host);
    await once(socket, 'listening');
    const address = socket.address();
    socket.close();
    await once(socket, 'close');
    if (!address || typeof address === 'string') throw Error('No loopback port');
    return address.port;
}

async function listening(port: number) {
    const socket = connect(port, host);
    try {
        await once(socket, 'connect');
        return true;
    } catch {
        return false;
    } finally {
        socket.destroy();
    }
}

// Test-only. The server and all permitted peers are restricted to IPv4
// loopback. Keep the signing key out of arguments, logs and browser contexts.
export async function startLoopbackTurn(transport: 'udp' | 'tcp') {
    const port = await availablePort();
    const secret = randomBytes(32).toString('hex');
    const dir = await mkdtemp(join(tmpdir(), 'keewebx-turn-'));
    const config = join(dir, 'turnserver.conf');
    const cleanup = () => rm(dir, { recursive: true, force: true });
    try {
        await writeFile(config, [
            'listening-ip=' + host, 'relay-ip=' + host, 'listening-port=' + port,
            'no-tls', 'no-dtls', 'no-cli', 'no-multicast-peers', 'no-tcp-relay',
            'allow-loopback-peers', 'denied-peer-ip=0.0.0.0-255.255.255.255',
            'denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'allowed-peer-ip=' + host,
            'use-auth-secret', 'static-auth-secret=' + secret, 'realm=localhost', 'fingerprint',
            'relay-threads=1', 'no-stdout-log', 'log-file=/dev/null',
            'pidfile=' + join(dir, 'turn.pid'), 'userdb=' + join(dir, 'turn.db')
        ].join('\n') + '\n', { mode: 0o600 });
        const server = spawn('turnserver', ['-c', config], { cwd: dir, stdio: 'ignore' });
        await once(server, 'spawn');
        const exited = once(server, 'exit');
        const terminate = () => { server.kill(); };
        process.once('exit', terminate);
        const close = async () => {
            terminate();
            const force = setTimeout(() => server.kill('SIGKILL'), 3000);
            try {
                await exited;
            } finally {
                clearTimeout(force);
                process.off('exit', terminate);
                await cleanup();
            }
        };
        try {
            await expect.poll(async () => {
                if (server.exitCode !== null || server.signalCode) throw Error('Loopback coturn exited during startup');
                return listening(port);
            }).toBe(true);
        } catch (error) {
            await close();
            throw error;
        }
        return {
            close,
            async enable(page: Page) {
                const username = Math.floor(Date.now() / 1000 + 300) + ':' + randomBytes(12).toString('hex');
                const password = createHmac('sha1', secret).update(username).digest('base64');
                const mode = page.getByRole('group', { name: 'Connection mode for this tab' });
                await mode.getByRole('radio', { name: 'Allow self-hosted TURN' }).check();
                await mode.getByLabel('TURN URL', { exact: true }).fill('turn:' + host + ':' + port + '?transport=' + transport);
                await mode.getByLabel('TURN username', { exact: true }).fill(username);
                await mode.getByLabel('Temporary TURN password', { exact: true }).fill(password);
                await mode.getByRole('button', { name: 'Apply and allow TURN in this tab' }).click();
                await expect(page.locator('.device-sync__turn-status')).toBeVisible();
            }
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

// Force the actual WebRTC implementation through coturn. A successful sync
// with a host candidate would otherwise give a false positive on localhost.
export async function requireTurn(context: BrowserContext) {
    await context.addInitScript(() => {
        const native = window.RTCPeerConnection;
        const peers = new Set<RTCPeerConnection>();
        window.RTCPeerConnection = class extends native {
            constructor(options?: RTCConfiguration) {
                super({ ...options, iceTransportPolicy: 'relay' });
                peers.add(this);
            }
            override close() {
                peers.delete(this);
                super.close();
            }
        };
        Object.defineProperty(window, 'hasSelectedRelay', { value: async () => {
            for (const pc of peers) {
                if (pc.connectionState !== 'connected' || pc.getConfiguration().iceTransportPolicy !== 'relay') continue;
                const stats = await pc.getStats();
                for (const item of stats.values()) {
                    const pair = item.type === 'transport' ? stats.get(item.selectedCandidatePairId) :
                        item.type === 'candidate-pair' && item.selected ? item : undefined;
                    if (pair && stats.get(pair.localCandidateId)?.candidateType === 'relay') return true;
                }
            }
            return false;
        } });
    });
}

export async function expectTurn(page: Page) {
    await expect.poll(() => page.evaluate(() => window.hasSelectedRelay?.())).toBe(true);
}
