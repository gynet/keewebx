import type { RevisionReceipt } from '../../shared/sync/src/revision';
import type { QueuedRevision } from '../../shared/sync/src/revision-queue';
import { test as base, type Page, type PlaywrightWorkerArgs, type PlaywrightWorkerOptions,
    type TestInfo } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSavedEditor, simulateOffline, type EditorStorage, type OfflineEditor } from './queue-editor';
import { revisionFixture } from './revision-fixture';

type Engine = PlaywrightWorkerOptions['browserName'];

function persistentPair(playwright: PlaywrightWorkerArgs['playwright'], browserName: Engine,
    info: TestInfo, baseURL: string, root: string) {
    // CI shards may have just one browser installed. The mixed run exercises both directions.
    const peer = info.config.metadata.mixedBrowsers || process.env.KEEWEBX_E2E_MIXED_BROWSERS === '1'
        ? (browserName === 'firefox' ? 'chromium' : 'firefox') : browserName;

    async function withProfile<T>(role: 'left' | 'right', engine: Engine, work: (page: Page) => Promise<T>) {
        const project = engine === browserName ? info.project :
            info.config.projects.find(p => p.use.browserName === engine || p.name === engine);
        const { launchOptions, channel, headless } = project?.use ?? {};
        // Playwright also applies the primary project's defaults to a manually
        // launched peer. Reset its engine-specific path and channel explicitly.
        const context = await playwright[engine].launchPersistentContext(join(root, role), {
            ...launchOptions, executablePath: launchOptions?.executablePath,
            channel: channel ?? launchOptions?.channel, headless: headless ?? launchOptions?.headless ?? true,
            baseURL, serviceWorkers: 'block'
        });
        try {
            const pages = context.pages();
            if (pages.some(tab => tab.url() !== 'about:blank')) throw Error('Unexpected restored tab');
            const result = await work(pages[0] ?? await context.newPage());
            // Chromium may restore open tabs before the test can inspect the
            // database. Leave a blank tab so closing the last app tab is safe.
            const blank = await context.newPage();
            await Promise.all(context.pages().filter(tab => tab !== blank).map(tab => tab.close()));
            return result;
        } finally {
            await context.close();
        }
    }

    const withSender = <T>(work: (page: Page) => Promise<T>) => withProfile('left', browserName, work);
    function withReceiver<T>(work: (right: Page, startSender: typeof withSender) => Promise<T>) {
        return withProfile('right', peer, right => work(right, withSender));
    }
    function run<T>(work: (left: Page, right: Page) => Promise<T>) {
        return withSender(left => withProfile('right', peer, right => work(left, right)));
    }
    // Keep the receiving process alive while the editor exits and restarts.
    return Object.assign(run, { withReceiver, withSender });
}

export type BrowserPair = ReturnType<typeof persistentPair>;

export const test = base.extend<{ runPair: BrowserPair }>({
    runPair: async ({ playwright, browserName, baseURL }, use, info) => {
        if (!baseURL) throw Error('Browser restart tests need the local app URL');
        const root = await mkdtemp(join(tmpdir(), 'keewebx-restart-'));
        try {
            await use(persistentPair(playwright, browserName, info, baseURL, root));
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }
});

// Only the fixture description survives a restart. The actual files, history
// and queued work must come from the browser's own on-disk profile.
export function checkpoint({ other, target, password }: Pick<OfflineEditor, 'other' | 'target' | 'password'>) {
    return { origin: new URL(other.url()).origin, target, password };
}

export async function resumeStorage(page: Page, saved: ReturnType<typeof checkpoint>) {
    const other = await page.context().newPage();
    await revisionFixture('storage', saved.origin)(other);
    return { other, target: saved.target, password: saved.password };
}

export async function resumeEditor(page: Page, saved: Pick<OfflineEditor, 'password'>, title: string) {
    await simulateOffline(page);
    await page.bringToFront();
    await page.goto('/next.html');
    await openSavedEditor(page, saved.password, title);
}

export async function pendingTasks({ other, target }: EditorStorage) {
    return other.evaluate(async ({ id, vaultId, peer }) => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            return await cache.stores(id, vaultId).queue.list(vaultId, peer);
        } finally { cache.db.close(); }
    }, target);
}

export async function duplicateConfirmation(client: EditorStorage, row: QueuedRevision) {
    return client.other.evaluate(async ({ target: { id, vaultId, peer }, row }) => {
        const { open, allow, fileRecords } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const proofs = fileRecords(id, 'revisions', vaultId, 'stored');
            const [proof] = await cache.values(IDBKeyRange.only(proofs.key(peer, row.revisionId)));
            if (!proof) throw Error('missing persisted receipt');
            return await cache.stores(id, vaultId).queue.acknowledge(row, proof as RevisionReceipt, allow);
        } finally { cache.db.close(); }
    }, { target: client.target, row });
}
