import { expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import * as kdbx from '../../core/db/lib';
import {
    checkSaved, editEntry, historyRows, offlineEditor, openSyncPanel, reopen, stopControls, type EditorStorage
} from '../core/queue-editor';
import { completeFrom, localVersion, mergeDialog, showBranches, verifyCopy, type Saved } from '../core/queue-forks';
import { checkpoint, pendingTasks, resumeEditor, resumeStorage, test } from '../core/queue-restart';
import { groupChannel, sourceCommit } from './channel';

type Group = ReturnType<typeof groupChannel>;
type Snapshot = Pick<Saved, 'revision' | 'history'>;
const common = 'Common version';
const title = (index: number) => 'Editor ' + (index + 1);
const ids = (versions: Saved[]) => versions.map(version => version.id);

// Share only immutable snapshots. Each editor keeps its own primary and
// pending uploads, even after importing a descendant from a different editor.
const snapshot = ({ revision, history }: Saved): Snapshot => ({ revision, history });
const saved = ({ revision, history }: Snapshot): Saved =>
    ({ revision, history, id: revision.revisionId, primary: history });

async function gather<T>(wire: Group, stage: string, local: T) {
    await wire.send(stage, local);
    return Promise.all(Array.from({ length: wire.size }, (_, i) =>
        i === wire.index ? local : wire.receive<T>(i, stage)));
}

async function barrier(wire: Group, stage: string, value: unknown) {
    for (const remote of await gather(wire, stage, value)) expect(remote).toEqual(value);
}

async function importVersions(app: EditorStorage, versions: Saved[], heads: Saved[], incoming: Saved[]) {
    const { copied, reads, ...graph } = await completeFrom(app, versions);
    const expected = ids(incoming).sort();
    expect(graph).toEqual({ heads: ids(heads).sort(), missing: [], pending: [] });
    expect([...copied].sort()).toEqual(expected);
    expect(reads.sort()).toEqual(expected);
}

async function startEditor(page: Page, wire: Group) {
    if (wire.index === 0) {
        const app = await offlineEditor(page);
        await reopen(page, app.password, 'Travel');
        await editEntry(page, 'Travel', common);
        await expect.poll(() => pendingTasks(app)).toHaveLength(1);
        const base = await checkSaved(app, common, 1);
        await wire.send('base', snapshot(base));
        return { app, base };
    }
    const base = saved(await wire.receive<Snapshot>(0, 'base'));
    const app = await offlineEditor(page, { initial: { title: common, bytes: base.history } });
    expect(app.target.vaultId).toBe(base.revision.vaultId);
    await importVersions(app, [base], [base], [base]);
    await reopen(page, app.password, common);
    expect((await checkSaved(app, common, 1)).primary).toEqual(base.history);
    return { app, base };
}

async function editConcurrently(page: Page, wire: Group) {
    const { app, base } = await startEditor(page, wire);
    const commit = sourceCommit();
    await barrier(wire, 'ready', { commit, base: base.id });
    await editEntry(page, common, title(wire.index));
    await expect.poll(() => pendingTasks(app)).toHaveLength(wire.index === 0 ? 2 : 1);
    const own = await checkSaved(app, title(wire.index), 2);
    const branches = (await gather(wire, 'edited', snapshot(own))).map(saved);
    expect(new Set(ids(branches)).size).toBe(wire.size);
    expect(new Set(branches.map(branch => branch.revision.deviceId)).size).toBe(wire.size);
    expect(branches[0].revision.deviceId).toBe(base.revision.deviceId);
    for (const branch of branches) expect(branch.revision.parents).toEqual([base.id]);

    const versions = [base, ...branches];
    const tasks = wire.index === 0 ? [base, own] : [own];
    await importVersions(app, versions, branches, branches.filter(branch => branch.id !== own.id));
    await verifyCopy(app, own, versions, tasks);
    return { client: checkpoint(app), versions, branches, tasks };
}

async function mergeBranch(page: Page, app: EditorStorage, branches: Saved[], index: number) {
    const remaining = branches.length - index;
    const { dialog, save } = await mergeDialog(page, remaining === 1 ? 'Review branches' :
        `Review branch ${branches[index].id.slice(0, 12)}`);
    await dialog.getByRole('radio', { name: new RegExp(title(index) + '$') }).check();
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(stopControls(page).panel).toContainText('Complete branches · ' + remaining);
    return localVersion(app);
}

type EditorState = Awaited<ReturnType<typeof editConcurrently>>;

async function reopenBranches(page: Page, wire: Group, { client, branches, versions, tasks }: EditorState) {
    const app = await resumeStorage(page, client);
    await resumeEditor(page, app, title(wire.index));
    await verifyCopy(app, branches[wire.index], versions, tasks);
    await importVersions(app, versions, branches, []);
    await showBranches(page, wire.size);
    await barrier(wire, 'reopened', ids(versions));
    return app;
}

async function expectPending(page: Page, app: EditorStorage, state: EditorState, child: Saved) {
    const { panel } = stopControls(page);
    await expect(panel).toContainText('Versions waiting for ancestors · 1');
    await expect(panel).toContainText('Complete branches · ' + state.branches.length);
    await expect(panel.getByRole('button', { name: /^Download version / })).toHaveCount(1);
    await expect(panel.getByRole('button', {
        name: /^(Review branch|Use branch|Use newer version|Compare merge results)/
    })).toHaveCount(0);
    await verifyCopy(app, state.branches.at(-1)!, [...state.versions, child], state.tasks);
}

// The last editor receives the second merge before the first. Keep the
// missing parent outside its profile until that browser process has exited.
async function receiveChildFirst(page: Page, wire: Group, state: EditorState) {
    const app = await reopenBranches(page, wire, state);
    const child = saved(await wire.receive<Snapshot>(0, 'merge-2'));
    const missing = child.revision.parents.filter(id => id !== state.branches[2].id);
    expect(missing).toHaveLength(1);
    expect(await completeFrom(app, [child])).toEqual({
        copied: [child.id], reads: [child.id], heads: ids(state.branches).sort(), pending: [child.id], missing
    });
    await expectPending(page, app, state, child);
    return child;
}

async function converge(page: Page, wire: Group, state: EditorState, pending?: Saved) {
    const { client, branches } = state;
    const versions = [...state.versions];
    const tasks = [...state.tasks];
    const leader = wire.index === 0;
    const own = branches[wire.index];
    const app = pending ? await resumeStorage(page, client) : await reopenBranches(page, wire, state);
    if (pending) {
        await resumeEditor(page, app, title(wire.index));
        await openSyncPanel(page);
        const { panel } = stopControls(page);
        await panel.locator('summary').filter({ hasText: 'Local version history' }).click();
        await expectPending(page, app, state, pending);
        const parent = saved(await wire.receive<Snapshot>(0, 'merge-1'));
        expect(parent.revision.parents).toEqual([branches[0].id, branches[1].id].sort());
        expect(pending.revision.parents).toEqual([parent.id, branches[2].id].sort());
        for (const merge of [parent, pending]) expect(merge.revision.deviceId).toBe(branches[0].revision.deviceId);
        versions.push(parent, pending);
        const heads = [pending, ...branches.slice(3)];
        await importVersions(app, versions, heads, [parent]);
        await expect(panel).toContainText('Versions waiting for ancestors · 0');
        await expect(panel).toContainText('Complete branches · ' + heads.length);
        await importVersions(app, versions, heads, []);
        await verifyCopy(app, own, versions, tasks);
    }

    // Fold in one named branch at a time. Each intermediate result must
    // leave every unselected branch available for the next review.
    let tip = pending ?? branches[0];
    for (let i = pending ? 3 : 1; i < wire.size; i++) {
        const stage = 'merge-' + i;
        const merged = leader ? await mergeBranch(page, app, branches, i) :
            saved(await wire.receive<Snapshot>(0, stage));
        expect(merged.revision.parents).toEqual([tip.id, branches[i].id].sort());
        expect(merged.revision.deviceId).toBe(branches[0].revision.deviceId);
        versions.push(merged);
        if (leader) tasks.push(merged);
        await importVersions(app, versions, [merged, ...branches.slice(i + 1)], leader ? [] : [merged]);
        await verifyCopy(app, leader ? merged : own, versions, tasks);
        if (leader) await wire.send(stage, snapshot(merged));
        tip = merged;
    }
    if (!leader) {
        await stopControls(page).panel.getByRole('button', { name: 'Use newer version', exact: true }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('button', { name: 'Use this version', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await verifyCopy(app, tip, versions, tasks);
    }
    return { tip, versions, tasks };
}

test('concurrent offline editors retain every branch and converge across restarts', async ({ runPair }, info) => {
    const wire = groupChannel(info.outputPath('exchange'));
    const state = await runPair.withSender(page => editConcurrently(page, wire));
    const pending = wire.index === wire.size - 1 ?
        await runPair.withSender(page => receiveChildFirst(page, wire, state)) : undefined;
    const { tip, versions, tasks } = await runPair.withSender(page => converge(page, wire, state, pending));
    await runPair.withSender(async page => {
        const app = await resumeStorage(page, state.client);
        await resumeEditor(page, app, title(wire.size - 1));
        await showBranches(page, 1);
        await importVersions(app, versions, [tip], []);
        const copies = await verifyCopy(app, tip, versions, tasks);
        expect(await historyRows(app)).toEqual({ queued: tasks.length, receipts: 0, snapshots: 2 * wire.size });

        // Verify that the final file itself retained the conflicting titles,
        // in addition to retaining every snapshot in the local history.
        const bytes = Uint8Array.from(copies[copies.length - 1].history).buffer;
        const db = await kdbx.Kdbx.load(bytes, new kdbx.Credentials(kdbx.ProtectedValue.fromString(app.password)));
        const entry = db.getDefaultGroup().entries[0];
        expect(entry.fields.get('Title')).toBe(title(wire.size - 1));
        const history = entry.history.map(version => version.fields.get('Title'));
        for (let i = 0; i < wire.size; i++) expect(history).toContain(title(i));
    });
    const revisions = ids(versions);
    await barrier(wire, 'verified', revisions);
    console.log('Reopened history digest', createHash('sha256').update(JSON.stringify(revisions)).digest('hex'));
    console.log(`Multi-editor exchange verified ${wire.size} editors ${revisions.length} revisions`);
});
