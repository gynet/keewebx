// Keep both directions of each scenario together. A continuation after a
// restart belongs to the same Playwright test and cannot move to another job.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { JSONReport, JSONReportSuite } from '@playwright/test/reporter';

const suites = {
    delivery: { delivery: 4 },
    history: { catalog: 4, conflict: 1 },
    controls: { removal: 2, stop: 1, tabs: 1 }
};
const editors = ['chromium', 'firefox'];
const root = resolve(import.meta.dir, '../..');

function specs(suite: JSONReportSuite): JSONReportSuite['specs'] {
    return [...suite.specs, ...(suite.suites ?? []).flatMap(specs)];
}

export function verifyReport(report: JSONReport, counts: Record<string, number>) {
    assert.equal(report.config.metadata.mixedBrowsers, true, 'Missing mixed-browser fixture');
    assert.deepEqual(report.errors, [], 'Playwright reported errors outside a test');
    const cases = report.suites.flatMap(specs);
    let total = 0;
    for (const [name, count] of Object.entries(counts)) {
        const file = name + '.spec.ts';
        const selected = cases.filter(test => test.file === file);
        // Playwright may report one spec per project or combine them.
        const titles = new Set(selected.map(test => test.title));
        assert.equal(titles.size, count, 'Wrong scenario count for ' + file);
        for (const title of titles) {
            const tests = selected.filter(test => test.title === title).flatMap(test => test.tests);
            assert.deepEqual(tests.map(test => test.projectName).sort(), editors, 'Missing direction for ' + title);
            for (const test of tests) {
                const label = test.projectName + ' / ' + title;
                assert.equal(test.expectedStatus, 'passed', label);
                assert.equal(test.status, 'expected', label);
                assert.equal(test.results.length, 1, label);
                assert.equal(test.results[0].retry, 0, label);
                assert.equal(test.results[0].status, 'passed', label);
                total++;
            }
        }
    }
    assert.equal(cases.flatMap(test => test.tests).length, total, 'Unexpected scenarios');
    assert.equal(report.stats.expected, total);
    return total;
}

function verifyExports(output: string) {
    const cli = process.env.KEEWEBX_KEEPASSXC_CLI || 'keepassxc-cli';
    const dirs = readdirSync(output, { withFileTypes: true }).filter(entry => entry.isDirectory());
    let checked = 0;
    for (const editor of editors) {
        for (const [name, count, allowed] of [
            ['independent.kdbx', 2, ['Common version']],
            ['uncommitted.kdbx', 1, ['Main tab', 'Second tab']]
        ] as const) {
            const files = dirs.filter(dir => dir.name.endsWith('-' + editor))
                .map(dir => join(output, dir.name, name)).filter(existsSync);
            assert.equal(files.length, count, editor + ' / ' + name);
            for (const file of files) {
                const lines = execFileSync(cli, ['ls', '-q', file], {
                    encoding: 'utf8', input: 'disposable fixture\n', timeout: 15_000
                }).trim().split(/\r?\n/);
                const titles = lines.filter(title => !title.endsWith('/'));
                assert.equal(titles.length, 1, file);
                assert.ok(allowed.some(title => title === titles[0]), 'Unexpected entry in ' + file);
                checked++;
            }
        }
    }
    return checked;
}

function run(name: keyof typeof suites) {
    const inventory = Object.values(suites).flatMap(group => Object.keys(group).map(key => key + '.spec.ts'));
    const files = readdirSync(import.meta.dir).filter(file => file.endsWith('.spec.ts'));
    assert.deepEqual(inventory.sort(), files.sort(), 'Assign each pair spec to exactly one CI job');
    const counts = suites[name];
    const filters = Object.keys(counts).map(file => '/' + file + '\\.spec\\.ts$');
    const output = join(root, 'test-results', 'pair-' + name);
    const report = join(output, 'report.json');
    execFileSync('node', ['node_modules/@playwright/test/cli.js', 'test', '-c', 'e2e/offline/pair.config.ts',
        '--forbid-only', '--retries=0', '--reporter=list,json', '--output', output, ...filters], {
        cwd: root, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report }
    });
    const total = verifyReport(JSON.parse(readFileSync(report, 'utf8')), counts);
    let summary = `Two-browser simulation (${name}) passed ${total} tests across both directions.`;
    if (name === 'controls') summary += ' KeePassXC verified ' + verifyExports(output) + ' synthetic exports.';
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
}

if (import.meta.main) {
    const [suite, ...extra] = process.argv.slice(2);
    const names = Object.keys(suites) as (keyof typeof suites)[];
    const selected = names.filter(name => suite === 'all' || suite === name);
    if (extra.length || !selected.length) {
        throw Error('Usage: bun e2e/pair/ci.ts <all|delivery|history|controls>');
    }
    for (const name of selected) run(name);
}
