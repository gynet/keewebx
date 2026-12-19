import { expect, test, type Page } from '@playwright/test';
import { checkSaved, editEntry, reopen, stopControls } from './queue-editor';
import { revisionFixture } from './revision-fixture';
import {
    completeFrom, forkEditors, localVersion, openCommonVersion, reviewBranches, showBranches, thirdBranch,
    verifyCopy, verifyDownload, type Saved
} from './queue-forks';

test.use({ serviceWorkers: 'block' });

test('an expanded branch review follows primary changes that do not add history',
    async ({ page, context, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const writer = await context.newPage();
        try {
            const { first, left, base, all } = await forkEditors(page, await profile.newPage());
            const { panel } = stopControls(page);
            const review = panel.getByRole('button', { name: 'Review branches', exact: true });
            await expect(review).toBeEnabled();
            await revisionFixture('state', new URL(page.url()).origin)(writer);
            const local = await writer.evaluateHandle(target =>
                window.revisionState.editor({ target, unobserved: true }), first.target);
            try {
                await local.evaluate((editor, bytes) => editor.commit(Uint8Array.from(bytes).buffer), base.primary);
                await expect(review).toHaveCount(0);
                await expect(panel).toContainText('Complete branches · 2');
                await expect(panel).not.toContainText('This device');
                await local.evaluate((editor, bytes) => editor.commit(Uint8Array.from(bytes).buffer), left.primary);
                await expect(review).toBeEnabled();
                await verifyCopy(first, left, all, [base, left]);
            } finally { await local.evaluate(editor => editor.dispose()); }
        } finally {
            await writer.close();
            await profile.close();
        }
    });

test('two offline editors retain their own version and queue after a fork, replay and a one-sided stop',
    async ({ page, browser, browserName, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, left, right, all } = await forkEditors(page, peer, browserName === 'chromium');
            await stopControls(page).stopSync(true);
            await expect(stopControls(page).panel).toContainText('Browser storage · Mesh off');
            await Promise.all([reopen(page, first.password, 'First branch'), reopen(peer, second.password, 'Second branch')]);
            await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
            await verifyCopy(first, left, all, []);
            await verifyCopy(second, right, all, [right]);

            await peer.getByRole('button', { name: 'Back to vault', exact: true }).click();
            await editEntry(peer, 'Second branch', 'Second branch continued');
            await expect(peer.getByText('Queued uploads · 2', { exact: true }).first()).toBeVisible();
            const next = await localVersion(second);
            expect(next.revision.parents).toEqual([right.id]);
            const extended = [...all, next];
            const stopped = stopControls(page);
            await expect(stopped.panel).toContainText('Saved versions · 3');
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await verifyCopy(first, left, all, []);
            await verifyCopy(second, next, extended, [right, next]);

            // Explicit local repair can add history to the stopped copy. It
            // must leave its primary branch in place and never queue a reply.
            const continued = { heads: [left.id, next.id].sort(), pending: [], missing: [] };
            expect(await completeFrom(first, [next, ...all])).toEqual({
                ...continued, copied: [next.id], reads: [next.id]
            });
            await expect(stopped.panel).toContainText('Saved versions · 4');
            await Promise.all([
                reopen(page, first.password, 'First branch'),
                reopen(peer, second.password, 'Second branch continued')
            ]);
            await Promise.all([showBranches(page, 2), showBranches(peer, 2)]);
            for (const app of [first, second]) {
                expect(await completeFrom(app, extended)).toEqual({ ...continued, copied: [], reads: [] });
            }
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await expect(stopped.panel).not.toContainText('Queued uploads');
            await expect(stopped.stop).toHaveCount(0);
            await expect(stopControls(peer).panel).toContainText('Queued uploads · 2');
            await verifyCopy(first, left, extended, []);
            await verifyCopy(second, next, extended, [right, next]);
        } finally { await profile.close(); }
    });

test('reviewing a local fork creates one merge and a stopped copy adopts its exact bytes without new tasks',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, base, left, right, all } = await forkEditors(page, peer);
            await verifyDownload(peer, left);
            await verifyDownload(peer, right);
            const cancelled = await reviewBranches(peer);
            await cancelled.dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(cancelled.dialog).toHaveCount(0);
            await verifyCopy(second, right, all, [right]);

            const review = await reviewBranches(peer);
            await review.save.click();
            await expect(review.dialog).toHaveCount(0);
            await expect(stopControls(peer).panel).toContainText('Queued uploads · 2');
            const merged = await checkSaved(second, 'Second branch', 4);
            expect(merged.parents).toEqual([left.id, right.id].sort());
            const versions = [...all, merged];
            await verifyCopy(second, merged, versions, [right, merged]);
            await verifyCopy(first, left, all, [base, left]);

            const complete = { heads: [merged.id], missing: [], pending: [] };
            expect(await completeFrom(first, [merged, ...all])).toEqual({
                ...complete, copied: [merged.id], reads: [merged.id]
            });
            const stopped = stopControls(page);
            await expect(stopped.panel).toContainText('Complete branches · 1');
            await stopped.stopSync(true);
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await verifyCopy(first, left, versions, []);

            await stopped.panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
            const dialog = page.getByRole('dialog');
            await dialog.getByRole('button', { name: 'Use this version', exact: true }).click();
            await expect(dialog).toHaveCount(0);
            await verifyCopy(first, merged, versions, []);
            await Promise.all([
                reopen(page, first.password, 'Second branch'),
                reopen(peer, second.password, 'Second branch')
            ]);
            await Promise.all([showBranches(page, 1), showBranches(peer, 1)]);
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await expect(stopControls(peer).panel).toContainText('Queued uploads · 2');
            for (const app of [first, second]) {
                expect(await completeFrom(app, versions)).toEqual({ ...complete, copied: [], reads: [] });
            }
            await verifyCopy(first, merged, versions, []);
            await verifyCopy(second, merged, versions, [right, merged]);
        } finally { await profile.close(); }
    });

test('stopping with history open allows cancelling a waiting merge and retrying it locally',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const { first, second, left, right, all } = await forkEditors(page, await profile.newPage());
            const stopped = stopControls(page);
            await stopped.stopSync(true);
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            const waiting = await reviewBranches(page);
            await expect(waiting.dialog).toContainText('Both branches will be kept in local history.');

            // Hold this vault's queue in the other tab until the pending
            // request disappears. Closing the dialog alone is not enough.
            const release = await first.other.evaluateHandle(async ({ id, vaultId }) => {
                const { scheduleVaultQueue } = window.revisionTest;
                let acquired!: () => void, unlock!: () => void;
                const ready = new Promise<void>(resolve => { acquired = resolve; });
                const hold = new Promise<void>(resolve => { unlock = resolve; });
                const wake = scheduleVaultQueue('FilesCache', id, vaultId, new AbortController().signal, async () => {
                    acquired();
                    await hold;
                });
                const done = wake();
                await Promise.race([ready, done]);
                return () => { unlock(); return done; };
            }, first.target);
            const pending = () => first.other.evaluate(async () => (await navigator.locks.query()).pending?.length);
            try {
                await waiting.save.click();
                await expect(waiting.dialog.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();
                await expect.poll(pending).toBe(1);
                await waiting.dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
                await expect(waiting.dialog).toHaveCount(0);
                await expect.poll(pending).toBe(0);
            } finally {
                await release.evaluate(unlock => unlock());
                await release.dispose();
            }
            await verifyCopy(first, left, all, []);

            const retry = await reviewBranches(page);
            await retry.dialog.getByRole('radio').nth(1).check();
            await retry.save.click();
            await expect(retry.dialog).toHaveCount(0);
            const merged = await checkSaved(first, 'Second branch', 4);
            expect(merged.parents).toEqual([left.id, right.id].sort());
            await expect(stopped.panel).toContainText('Complete branches · 1');
            await expect(stopped.panel).toContainText('Browser storage · Mesh off');
            await expect(stopped.panel).not.toContainText('Queued uploads');
            await expect(stopped.stop).toHaveCount(0);
            await verifyCopy(first, merged, [...all, merged], []);
            await verifyCopy(second, right, all, [right]);
        } finally { await profile.close(); }
    });

test('an editor at the common version can adopt a named descendant and merge the other after reopening',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const extra = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const peer = await profile.newPage();
            const { first, second, base } = await openCommonVersion(page, peer);
            await editEntry(peer, 'Common version', 'Second branch');
            await expect(peer.getByText('Queued uploads · 1', { exact: true }).first()).toBeVisible();
            const left = await checkSaved(second, 'Second branch', 2);
            expect(left.parents).toEqual([base.id]);
            const { third, incoming: right } = await thirdBranch(await extra.newPage(), base);
            const versions = [base, left, right];
            const parents = [left.id, right.id].sort();
            expect((await completeFrom(first, versions)).heads).toEqual(parents);

            await reopen(page, first.password, 'Common version');
            await showBranches(page, 2);
            const { panel } = stopControls(page);
            const use = (branch: Saved) => panel.getByRole('button', {
                name: 'Use branch ' + branch.id.slice(0, 12), exact: true
            });
            const dialog = page.getByRole('dialog');
            const confirm = dialog.getByRole('button', { name: 'Use this version', exact: true });
            await expect(panel.getByRole('button', { name: 'Use newer version', exact: true })).toHaveCount(0);
            await expect(use(right)).toBeVisible();
            await use(left).click();
            await expect(confirm).toBeEnabled();
            await expect(dialog).toContainText('Use branch ' + left.id.slice(0, 12));
            await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(dialog).toHaveCount(0);
            await verifyCopy(first, base, versions, [base]);

            await use(right).click();
            await expect(dialog).toContainText('Use branch ' + right.id.slice(0, 12));
            await confirm.click();
            await expect(dialog).toHaveCount(0);
            await verifyCopy(first, right, versions, [base]);
            await reopen(page, first.password, 'Third branch');
            await showBranches(page, 2);
            await expect(panel).toContainText('Queued uploads · 1');
            await expect(panel.getByRole('button', { name: /^Use branch / })).toHaveCount(0);
            const review = await reviewBranches(page);
            await review.save.click();
            await expect(review.dialog).toHaveCount(0);
            await expect(panel).toContainText('Queued uploads · 2');
            const merged = await checkSaved(first, 'Third branch', 4);
            expect(merged.parents).toEqual(parents);
            await verifyCopy(first, merged, [...versions, merged], [base, merged]);
            await verifyCopy(second, left, [base, left], [left]);
            await verifyCopy(third, right, [base, right], [right]);
        } finally { await Promise.all([profile.close(), extra.close()]); }
    });

test('three offline branches merge in the selected order across a restart without duplicate tasks',
    async ({ page, browser, baseURL }) => {
        test.slow();
        const profile = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const extra = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            const { first, second, base, left, right, all } = await forkEditors(page, await profile.newPage());
            const { third, incoming } = await thirdBranch(await extra.newPage(), base);
            expect(await completeFrom(first, [incoming, base])).toEqual({
                heads: [left.id, right.id, incoming.id].sort(), missing: [], pending: [],
                copied: [incoming.id], reads: [incoming.id]
            });

            const { panel } = stopControls(page);
            await expect(panel).toContainText('Complete branches · 3');
            const review = (branch: Saved) => panel.getByRole('button', {
                name: 'Review branch ' + branch.id.slice(0, 12), exact: true
            });
            await expect(panel.getByRole('button', { name: /^Review branch / })).toHaveCount(2);
            await expect(panel.getByRole('button', { name: 'Review branches', exact: true })).toHaveCount(0);
            await expect(review(left)).toHaveCount(0);
            await expect(review(right)).toBeVisible();
            await review(incoming).click();
            const dialog = page.getByRole('dialog');
            await dialog.getByRole('radio').nth(1).check();
            await dialog.getByRole('button', { name: 'Save merged version', exact: true }).click();
            await expect(dialog).toHaveCount(0);
            await expect(panel).toContainText('Complete branches · 2');
            const partial = await localVersion(first);
            expect(partial.revision.parents).toEqual([left.id, incoming.id].sort());
            const intermediate = [...all, incoming, partial];
            await verifyCopy(first, partial, intermediate, [base, left, partial]);
            expect(await completeFrom(first, intermediate)).toEqual({
                heads: [partial.id, right.id].sort(), missing: [], pending: [], copied: [], reads: []
            });

            await reopen(page, first.password, 'Third branch');
            await showBranches(page, 2);
            const remaining = await reviewBranches(page);
            await remaining.save.click();
            await expect(remaining.dialog).toHaveCount(0);
            await expect(panel).toContainText('Complete branches · 1');
            await expect(panel).toContainText('Queued uploads · 4');
            const merged = await checkSaved(first, 'Third branch', 6);
            expect(merged.parents).toEqual([partial.id, right.id].sort());
            const versions = [...intermediate, merged];
            const complete = { heads: [merged.id], missing: [], pending: [] };
            const missing = [incoming.id, partial.id, merged.id];
            expect(await completeFrom(second, versions)).toEqual({ ...complete, copied: missing, reads: missing });
            expect(await completeFrom(second, versions)).toEqual({ ...complete, copied: [], reads: [] });
            await verifyCopy(first, merged, versions, [base, left, partial, merged]);
            await verifyCopy(second, right, versions, [right]);
            await verifyCopy(third, incoming, [base, incoming], [incoming]);
        } finally { await Promise.all([profile.close(), extra.close()]); }
    });
