// Local two-process rehearsal. Keep the editors, reports and browser profiles
// separate. Only the throwaway fixture directory is shared between sides.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JSONReport } from '@playwright/test/reporter';

type Direction = 'forward' | 'reverse';
type Side = 'host' | 'runner';

async function ports() {
    // Reserve both at once so the OS cannot recycle the first for the peer.
    const servers = [createServer(), createServer()];
    try {
        const result: number[] = [];
        for (const server of servers) {
            await new Promise<void>((ready, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', ready);
            });
            const address = server.address();
            assert.ok(address && typeof address !== 'string');
            result.push(address.port);
        }
        return result;
    } finally {
        for (const server of servers) if (server.listening) server.close();
    }
}

function digest(path: string, direction: Direction, side: Side) {
    const report: JSONReport = JSON.parse(readFileSync(path, 'utf8'));
    const chromiumSide = direction === 'forward' ? 'host' : 'runner';
    const engine = side === chromiumSide ? 'chromium' : 'firefox';
    const label = [direction, side, engine].join(' / ');
    assert.deepEqual(report.errors, [], label);
    assert.equal(report.stats.expected, 1, label);
    assert.equal(report.stats.skipped + report.stats.flaky + report.stats.unexpected, 0, label);
    assert.equal(report.suites.length, 1, label);
    const [suite] = report.suites;
    assert.equal(suite.file, 'exchange.spec.ts', label);
    assert.equal(suite.specs.length, 1, label);
    const [spec] = suite.specs;
    assert.equal(spec.tests.length, 1, label);
    const [test] = spec.tests;
    assert.equal(test.projectName, engine, label);
    assert.equal(test.expectedStatus, 'passed', label);
    assert.equal(test.status, 'expected', label);
    assert.equal(test.results.length, 1, label);
    const [result] = test.results;
    assert.equal(result.retry, 0, label);
    assert.equal(result.status, 'passed', label);
    const log = result.stdout.map(row => 'text' in row ? row.text : Buffer.from(row.buffer, 'base64').toString()).join('');
    const hashes = [...log.matchAll(/^Reopened history digest ([a-f0-9]{64})$/gm)];
    assert.equal(hashes.length, 1, label + ' must report exactly one reopened history');
    assert.match(log, /^Restart confirmed local removal and retention on the other machine$/m, label);
    return hashes[0][1];
}

async function run(direction: Direction) {
    const [hostPort, runnerPort] = await ports();
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'exchange-'));
    const local = join(root, 'messages');
    const children: Bun.Subprocess[] = [];
    let stopping: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
        if (stopping) return;
        // Let Playwright shut down its workers, browsers and web server.
        for (const child of children) if (child.exitCode === null) child.kill('SIGINT');
        stopping = setTimeout(() => {
            for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
        }, 10_000);
    };
    async function start(side: Side, port: number) {
        const report = join(root, side + '.json');
        const child = Bun.spawn(['node', 'node_modules/@playwright/test/cli.js', 'test',
            '-c', 'e2e/exchange/playwright.config.ts', '--reporter=list,json', '--output', join(root, side)], {
            cwd: resolve(import.meta.dir, '../..'), stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
            env: {
                ...process.env, TMPDIR: root, EXCHANGE_LOCAL: local, EXCHANGE_RUN: 'local', EXCHANGE_ATTEMPT: '1',
                EXCHANGE_SIDE: side, EXCHANGE_PAIR: direction, PLAYWRIGHT_JSON_OUTPUT_FILE: report,
                KEEWEBX_E2E_PORT: String(port), KEEWEBX_E2E_MIXED_BROWSERS: '0'
            }
        });
        children.push(child);
        const status = await child.exited;
        assert.equal(status, 0, `${direction} / ${side} failed (${child.signalCode ?? status})`);
        return digest(report, direction, side);
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
        mkdirSync(local);
        console.log('Starting local exchange', direction, hostPort, runnerPort);
        const [host, runner] = await Promise.all([start('host', hostPort), start('runner', runnerPort)]);
        if (stopping) throw Error('Local exchange interrupted');
        assert.equal(host, runner, 'The two editors reopened different histories');
        console.log('Verified local exchange', direction, host);
    } finally {
        stop();
        await Promise.allSettled(children.map(child => child.exited));
        clearTimeout(stopping);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        rmSync(root, { recursive: true, force: true });
    }
}

await run('forward');
await run('reverse');
