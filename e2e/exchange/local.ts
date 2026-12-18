// Each local editor has its own server, report and temporary browser profiles.
// Only the throwaway fixture directory is shared.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JSONReport } from '@playwright/test/reporter';
import { headlessBrowser, headlessBrowsers } from './channel';

type Scenario = 'forward' | 'reverse' | 3 | 4 | `headless-${typeof headlessBrowsers[number]}`;

async function ports(count: number) {
    // Hold all listeners until the OS has assigned a distinct port to each.
    const servers = Array.from({ length: count }, () => createServer());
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

function participant(scenario: Scenario, index: number) {
    const env = { ...process.env };
    const chromium = scenario === 'reverse' ? index === 1 : index % 2 === 0;
    const engine = chromium ? 'chromium' : 'firefox';
    if (typeof scenario === 'number') {
        delete env.EXCHANGE_SIDE;
        delete env.EXCHANGE_PAIR;
        env.EXCHANGE_SIZE = String(scenario);
        env.EXCHANGE_INDEX = String(index);
        return { name: 'editor-' + index, engine, env, file: 'multi.spec.ts' };
    }
    delete env.EXCHANGE_SIZE;
    delete env.EXCHANGE_INDEX;
    const name = index === 0 ? 'host' : 'runner';
    env.EXCHANGE_SIDE = name;
    env.EXCHANGE_PAIR = scenario;
    const browser = headlessBrowser(scenario);
    if (browser) {
        if (name === 'host') return { name, engine: browser, env, file: 'headless.spec.ts' };
        env.KEEWEBX_KEEPASSXC_CLI ??= Bun.which('keepassxc-cli') ?? undefined;
        return { name, engine: 'bun', env, file: 'companions/headless/tests/receive-browser.ts' };
    }
    return { name, engine, env, file: 'exchange.spec.ts' };
}

function checkReport(path: string, { engine, file, env }: ReturnType<typeof participant>, label: string) {
    const report: JSONReport = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(report.errors, [], label);
    assert.equal(report.stats.expected, 1, label);
    assert.equal(report.stats.skipped + report.stats.flaky + report.stats.unexpected, 0, label);
    assert.equal(report.suites.length, 1, label);
    const [suite] = report.suites;
    assert.equal(suite.file, file, label);
    assert.equal(suite.suites?.length ?? 0, 0, label);
    assert.equal(suite.specs.length, 1, label);
    const [spec] = suite.specs;
    assert.equal(spec.file, file, label);
    assert.equal(spec.ok, true, label);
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
    // The browser and the SQLite receiver compare all three IDs in the test.
    if (file === 'headless.spec.ts') {
        assert.match(log, /^PASS three editor restarts, two fresh confirmations, no repeated upload$/m, label);
        return;
    }
    const hashes = [...log.matchAll(/^Reopened history digest (.*)$/gm)];
    assert.equal(hashes.length, 1, label + ' must report exactly one reopened history');
    assert.match(hashes[0][1], /^[a-f0-9]{64}$/, label);
    if (file === 'exchange.spec.ts') {
        assert.match(log, /^Restart confirmed local removal and retention on the other machine$/m, label);
    } else {
        const size = Number(env.EXCHANGE_SIZE);
        assert.ok(log.includes(`Multi-editor exchange verified ${size} editors ${2 * size} revisions`), label);
    }
    return hashes[0][1];
}

async function run(scenario: Scenario) {
    const assigned = await ports(typeof scenario === 'number' ? scenario : 2);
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
    async function start(port: number, index: number) {
        const worker = participant(scenario, index);
        const label = [scenario, worker.name, worker.engine].join(' / ');
        const directory = join(root, worker.name);
        mkdirSync(directory);
        const report = join(directory, 'report.json');
        const command = worker.engine === 'bun'
            ? [process.execPath, '--no-install', worker.file]
            : ['node', 'node_modules/@playwright/test/cli.js', 'test', '-c', 'e2e/exchange/playwright.config.ts',
                '--reporter=list,json', '--output', join(directory, 'results')];
        const child = Bun.spawn(command, {
            cwd: resolve(import.meta.dir, '../..'), stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
            env: {
                ...worker.env, TMPDIR: directory, TMP: directory, TEMP: directory, PLAYWRIGHT_JSON_OUTPUT_FILE: report,
                EXCHANGE_LOCAL: local, EXCHANGE_RUN: 'local', EXCHANGE_ATTEMPT: '1',
                KEEWEBX_E2E_PORT: String(port), KEEWEBX_E2E_MIXED_BROWSERS: '0'
            }
        });
        children.push(child);
        const status = await child.exited;
        assert.equal(status, 0, `${label} failed (${child.signalCode ?? status})`);
        if (worker.engine !== 'bun') return checkReport(report, worker, label);
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
        mkdirSync(local);
        console.log('Starting local exchange', scenario, ...assigned);
        const histories = await Promise.all(assigned.map(start));
        if (stopping) throw Error('Local exchange interrupted');
        if (typeof scenario === 'number' || !headlessBrowser(scenario)) {
            assert.ok(histories[0], 'Missing reopened history');
            assert.equal(new Set(histories).size, 1, 'The editors reopened different histories');
        }
        console.log('Verified local exchange', scenario, histories[0] ?? '');
    } finally {
        stop();
        await Promise.allSettled(children.map(child => child.exited));
        clearTimeout(stopping);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        rmSync(root, { recursive: true, force: true });
    }
}

const [size, ...extra] = process.argv.slice(2);
if (extra.length || (size !== undefined && !['all', 'headless', '3', '4'].includes(size))) {
    throw Error('Usage: bun --no-install e2e/exchange/local.ts [all|headless|3|4]');
}
if (size === undefined || size === 'all') {
    await run('forward');
    await run('reverse');
}
if (size === '3' || size === 'all') await run(3);
if (size === '4' || size === 'all') await run(4);
if (size === 'headless' || size === 'all') {
    for (const browser of headlessBrowsers) await run(`headless-${browser}`);
}
