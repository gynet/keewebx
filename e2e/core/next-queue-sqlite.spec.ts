import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkSaved, openSettings, reopen, stopControls } from './queue-editor';
import { completeFrom, editSeparateBranches, reviewBranches, showBranches, verifyCopy, type Saved } from './queue-forks';

test.use({ serviceWorkers: 'block' });

type StoredCopy = Pick<Saved, 'revision' | 'history'>;

function archive(root: string, vaultId: string) {
    const cli = resolve(__dirname, '../../companions/headless/src/cli.ts');
    const helper = resolve(__dirname, '../../companions/headless/tests/browser-copies.ts');
    const first = join(root, 'first'), second = join(root, 'second'), target = join(root, 'target');
    // Playwright forces terminal colors. The fixture compares the exact
    // plain-text CLI output, including the reason a write was refused.
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
    delete env.FORCE_COLOR;
    const options = { env, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 } as const;
    for (const directory of [first, second, target]) execFileSync('bun', [cli, 'init', directory], options);
    function stage(directory: string, ...versions: Saved[]) {
        const copies = versions.map(({ revision, history }) => ({ revision, history }));
        execFileSync('bun', [helper, 'stage', directory, vaultId], { ...options, input: JSON.stringify(copies) });
    }
    function apply(command: 'repair' | 'complete', destination: string, source: string, copied: number, heads: number) {
        const args = [cli, command, destination, source, '--vault', vaultId, '--apply'];
        const output = execFileSync('bun', args, options);
        expect(output.trim()).toBe(`Copied revisions: ${copied}. Complete heads: ${heads}.`);
    }
    function read(directory: string, ...expected: Saved[]): StoredCopy[] {
        const copies: StoredCopy[] = JSON.parse(execFileSync('bun', [helper, 'read', directory, vaultId], options));
        expect(copies).toHaveLength(expected.length);
        for (const { revision, history } of expected) expect(copies).toContainEqual({ revision, history });
        return copies;
    }
    function rejectMissingParent() {
        const result = spawnSync('bun', [cli, 'complete', target, second, '--vault', vaultId, '--apply'], options);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr.trim()).toBe('Storage operation failed (missing).');
        read(target);
    }
    function repairSecond(base: Saved, right: Saved) {
        apply('repair', second, first, 1, 1);
        apply('repair', second, first, 0, 1);
        return read(second, base, right);
    }
    function exportHeads(history: Saved[], tips: Saved[]) {
        const rebuilt = join(root, 'copy-' + history.length);
        execFileSync('bun', [cli, 'rebuild', target, rebuilt], options);
        // Recover using only the location of the rebuilt store. The expected
        // snapshots are for comparison, never inputs to the export commands.
        const list = [cli, 'list', rebuilt];
        const { vaults }: { vaults: string[] } = JSON.parse(execFileSync('bun', list, options));
        expect(vaults).toEqual([vaultId]);
        const selected = ['--vault', vaults[0]];
        const expectedIndex = {
            heads: tips.map(row => row.id).sort(), pending: [], missing: [],
            revisions: history.map(({ revision: { revisionId, parents, timestamp } }) =>
                ({ revisionId, parents, timestamp })).sort((a, b) => a.revisionId.localeCompare(b.revisionId))
        };
        const index: typeof expectedIndex = JSON.parse(execFileSync('bun', [...list, ...selected], options));
        expect(index).toEqual(expectedIndex);
        if (index.heads.length > 1) {
            const output = join(root, 'ambiguous.kdbx');
            const result = spawnSync('bun', [cli, 'export', rebuilt, output, ...selected], options);
            expect(result.status).toBe(1);
            expect(result.stderr.trim()).toBe('Storage operation failed (ambiguous).');
            expect(existsSync(output)).toBe(false);
        }
        return index.heads.map(id => {
            const output = join(root, id + '.kdbx');
            const choice = index.heads.length > 1 ? ['--revision', id] : [];
            execFileSync('bun', [cli, 'export', rebuilt, output, ...selected, ...choice], options);
            const bytes = readFileSync(output);
            const expected = tips.find(row => row.id === id);
            if (!expected) throw Error('Unrecognized branch');
            expect(bytes).toEqual(Buffer.from(expected.history));
            return bytes;
        });
    }
    return {
        first, second, stage, rejectMissingParent, repairSecond, exportHeads,
        complete: (source: string, copied: number, heads: number) => apply('complete', target, source, copied, heads),
        read: (...expected: Saved[]) => read(target, ...expected)
    };
}

test('offline edits survive separate SQLite processes and a stopped editor can adopt the reviewed result',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'queue-sqlite-'));
        try {
            const peer = await profile.newPage();
            const { first, second, base, left, right } = await editSeparateBranches(page, peer);
            const stopped = stopControls(peer);
            await stopped.stopSync(true);
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            const copies = archive(root, first.target.vaultId);
            copies.stage(copies.second, right);
            copies.rejectMissingParent();
            copies.stage(copies.first, base, left);
            copies.complete(copies.first, 2, 1);
            copies.complete(copies.second, 1, 2);
            copies.complete(copies.second, 0, 2);
            copies.exportHeads([base, left, right], [left, right]);
            // Fill the second store's missing base without bringing across
            // the first editor's independent changes.
            const repaired = copies.repairSecond(base, right);
            const branches = copies.read(base, left, right);
            const fork = { heads: [left.id, right.id].sort(), pending: [], missing: [] };
            expect(await completeFrom(first, repaired)).toEqual({
                ...fork, copied: [right.id], reads: [right.id]
            });
            expect(await completeFrom(first, branches)).toEqual({ ...fork, copied: [], reads: [] });
            await expect(stopControls(page).panel).toContainText('Complete branches · 2');
            const { dialog, save } = await reviewBranches(page);
            await save.click();
            await expect(dialog).toHaveCount(0);
            const merged = await checkSaved(first, 'First branch', 4);
            expect(merged.parents).toEqual([left.id, right.id].sort());

            // The first store still lacks the second branch. The target
            // already has that parent and can reuse it without another copy.
            copies.stage(copies.first, merged);
            copies.complete(copies.first, 1, 1);
            copies.complete(copies.first, 0, 1);
            const all = [base, left, right, merged];
            const [bytes] = copies.exportHeads(all, [merged]);
            const restoredEditor = await browser.newContext({ baseURL, serviceWorkers: 'block' });
            try {
                await openSettings(await restoredEditor.newPage(), { title: 'First branch', bytes: [...bytes] });
            } finally { await restoredEditor.close(); }
            const restored = copies.read(...all);
            const result = { heads: [merged.id], pending: [], missing: [] };
            const missing = [left.id, merged.id];
            expect(await completeFrom(second, restored)).toEqual({ ...result, copied: missing, reads: missing });
            await verifyCopy(second, right, all, []);
            await stopped.panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
            const adoption = peer.getByRole('dialog');
            await adoption.getByRole('button', { name: 'Use this version', exact: true }).click();
            await expect(adoption).toHaveCount(0);
            await Promise.all([reopen(page, first.password, 'First branch'), reopen(peer, second.password, 'First branch')]);
            await Promise.all([showBranches(page, 1), showBranches(peer, 1)]);
            expect(await completeFrom(second, restored)).toEqual({ ...result, copied: [], reads: [] });
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            // Moving snapshots in this fixture cannot acknowledge an upload.
            await expect(stopControls(page).panel).toContainText('Queued uploads · 3');
            await verifyCopy(first, merged, all, [base, left, merged]);
            await verifyCopy(second, merged, all, []);
        } finally {
            rmSync(root, { recursive: true });
            await profile.close();
        }
    });
