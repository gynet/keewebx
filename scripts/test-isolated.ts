import { basename, resolve } from 'node:path';

export function testFiles(cwd: string): string[] {
    return Array.from(new Bun.Glob('tests/**').scanSync({ cwd, onlyFiles: true }))
        .filter((file) => /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/.test(file))
        .sort();
}

/** Bun module mocks are process-wide, so each file gets its own process. */
export async function runTestFile(cwd: string, file: string, quiet = false): Promise<boolean> {
    const output = quiet ? 'pipe' : 'inherit';
    const child = Bun.spawn([process.execPath, 'test', `./${file}`], {
        cwd, stdin: 'inherit', stdout: output, stderr: output
    });
    if (!quiet) return (await child.exited) === 0;

    // Drain both streams while the suite runs, including large assertion diffs.
    const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()
    ]);
    if (exitCode !== 0) {
        console.error(`Failed: ${resolve(cwd, file)}`);
        process.stderr.write(stdout);
        process.stderr.write(stderr);
    }
    return exitCode === 0;
}

export async function runIsolatedTests(cwd: string): Promise<void> {
    const files = testFiles(cwd);
    if (!files.length) throw new Error(`No test files found in ${cwd}`);

    const failed: string[] = [];
    for (const file of files) {
        if (!await runTestFile(cwd, file)) failed.push(file);
    }
    console.log(`${basename(cwd)} test files: ${files.length - failed.length} passed, ${failed.length} failed`);
    for (const file of failed) console.error(`Failed: ${file}`);
    if (failed.length) process.exitCode = 1;
}

if (import.meta.main) await runIsolatedTests(resolve(process.argv[2] || process.cwd()));
