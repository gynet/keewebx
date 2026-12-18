import type { Page } from '@playwright/test';
import { localReceiver } from '../core/queue-delivery';

export async function enableDelivery(page: Page, ...args: Parameters<typeof localReceiver>) {
    const { storeCopy, stats } = localReceiver(...args);
    await page.exposeFunction('storeFixtureCopy', storeCopy);
    return stats;
}

// An empty queue must not even ask the receiver for a copy. Record unexpected
// requests outside the page because the observer handles delivery failures.
export async function observeIdleReceiver(page: Page) {
    const requests: string[] = [];
    await page.exposeFunction('storeFixtureCopy', ({ revision }: { revision: { revisionId: string } }) => {
        requests.push(revision.revisionId);
        throw Error('unexpected delivery after restart');
    });
    return requests;
}
