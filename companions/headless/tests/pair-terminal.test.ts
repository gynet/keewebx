import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { invitationTerminal } from '@keewebx/p2p/qr';

const source = join(import.meta.dir, '../src/pair-terminal.ts');
const invitation = 'Synthetic invitation 测试';
const qr = invitationTerminal(invitation);
const width = stripVTControlCharacters(qr.split('\n')[0]).length;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pair-terminal-')); });
afterEach(() => { rmSync(root, { recursive: true }); });

// Only override the child terminal dimensions. Keep stdin, stdout and stderr
// as independent OS pipes so the parent's test runner is never paused.
function command(body: string, columns?: number) {
    return [process.execPath, '--no-install', '-e', `
        import { pairTerminal } from ${JSON.stringify(source)};
        const invitation = ${JSON.stringify(invitation)};
        const columns = ${columns};
        if (columns !== undefined) Object.defineProperties(process.stdout, {
            isTTY: { value: true }, columns: { value: columns }
        });
        try { ${body} }
        catch (error) { console.error(error.message); process.exitCode = 1; }
    `];
}

function run(body: string, columns?: number, input = '') {
    const child = Bun.spawnSync(command(body, columns), {
        cwd: root, stdin: Buffer.from(input), timeout: 3000
    });
    return { status: child.exitCode, out: child.stdout.toString(), error: child.stderr.toString() };
}

test('a QR that fits displays on a terminal, saving only with an explicit output file', () => {
    const display = run('pairTerminal().invite(invitation)', width);
    expect(display.status).toBe(0);
    expect(display.out).toContain(qr);
    expect(display.out).not.toContain(invitation);
    expect(readdirSync(root)).toEqual([]);
    const both = run('pairTerminal("invite").invite(invitation)', width);
    expect(both.status).toBe(0);
    expect(both.out).toContain(qr);
    expect(readFileSync(join(root, 'invite'), 'utf8')).toBe(invitation);
});

for (const columns of [undefined, width - 1]) {
    test(`${columns ? 'narrow' : 'redirected'} output requires a file and emits no invitation`, () => {
        const missing = run('pairTerminal().invite(invitation)', columns);
        expect(missing.status).toBe(1);
        expect(missing.error).toContain('invitationFile');
        expect(missing.out).toBe('');
        expect(readdirSync(root)).toEqual([]);
        const saved = run('pairTerminal("invite").invite(invitation)', columns);
        expect(saved.status).toBe(0);
        expect(saved.error).toBe('');
        expect(saved.out).toMatch(/^Invitation saved\.[^\n]*\n$/);
        expect(saved.out).not.toContain(invitation);
        const file = join(root, 'invite');
        expect(readFileSync(file)).toEqual(Buffer.from(invitation));
        if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    });
}

test('invalid destinations fail at setup, and a file created during pairing is never replaced', () => {
    writeFileSync(join(root, 'existing'), 'original');
    for (const file of ['existing', 'missing/file']) {
        const result = run(`pairTerminal("${file}")`);
        expect(result.status).toBe(1);
        expect(result.error).toContain('invitationFile');
    }
    const result = run(`
        const terminal = pairTerminal('invite');
        require('node:fs').writeFileSync('invite', 'preserved');
        terminal.invite(invitation);
    `, width);
    expect(result.status).toBe(1);
    expect(result.out).toBe('');
    expect(result.error).not.toContain(invitation);
    expect(readFileSync(join(root, 'invite'), 'utf8')).toBe('preserved');
});

const confirm = `
    const controller = new AbortController();
    const confirmed = pairTerminal('invite').confirm('ABCDE12345', controller.signal);
`;

test('a pipe must explicitly confirm on its first complete line', () => {
    for (const input of ['yes\n', 'yes\r\n', 'no\nyes\n', 'y\n', '\n', 'yes', 'yes \n', '']) {
        const result = run(`${confirm} console.log(await confirmed)`, undefined, input);
        expect(result.status).toBe(0);
        expect(result.error).toBe('');
        expect(result.out.split('\n')).toEqual([
            'Compare code: ABCDE 12345', expect.stringContaining('Type yes'),
            String(input === 'yes\n' || input === 'yes\r\n'), ''
        ]);
    }
});

test('a split answer waits for a full line before confirming', () => {
    const result = run(`
        process.stdin.unshift(Buffer.from('ye'));
        ${confirm}
        console.log(await confirmed);
    `, undefined, 's\n');
    expect(result.status).toBe(0);
    expect(result.out).toEndWith('\ntrue\n');
});

test('an already cancelled command cannot prompt or confirm', () => {
    const result = run(`
        const confirmed = await pairTerminal('invite').confirm('ABCDE12345', AbortSignal.abort());
        console.log(confirmed);
    `, undefined, 'yes\n');
    expect(result).toEqual({ status: 0, out: 'false\n', error: '' });
});

test('cancellation releases a partial answer without waiting for the pipe to close', async () => {
    const child = Bun.spawn(command(`
        ${confirm}
        process.stdin.once('data', () => controller.abort());
        console.log(await confirmed);
    `), { cwd: root, stdin: 'pipe', stdout: 'pipe', timeout: 3000 });
    try {
        child.stdin.write('ye');
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stdout).text()).toEndWith('\nfalse\n');
    } finally { child.stdin.end(); }
});
