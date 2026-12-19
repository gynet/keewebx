import { browserRevisionQueue } from '../../extensions/keewebx-mesh/revisions/queue';
import { observeOutbox as observe } from '../../extensions/keewebx-mesh/revisions/resume';
import { scheduleDestinationQueue } from '../../extensions/keewebx-mesh/revisions/schedule';
import { browserSnapshots } from '../../extensions/keewebx-mesh/revisions/snapshots';
import { localUpload } from '../../extensions/keewebx-mesh/tests/local-upload';
import { revisionQueue } from '../../shared/sync/src/revision-queue';

// The fixture replaces the delivery callback. Real client startup, reconnect,
// saves and cancellations drive the normal observer, locks and queue.
export const observeOutbox: typeof observe = (db, file, vault, signal) => {
    const current = () => signal.throwIfAborted();
    const records = browserRevisionQueue(db, file, vault, current);
    const snapshots = browserSnapshots(db, file, vault, current);

    async function drain(peer: string) {
        const store = window.storeFixtureCopy;
        if (!store) throw Error('missing local receiver');
        const rows = await records.list(vault, peer);
        if (!rows.length) return;
        const first = await snapshots.read(vault, rows[0].revisionId);
        if (!first) throw Error('missing queued snapshot');
        const outbox = revisionQueue(records, snapshots, first.revision.deviceId, () => rows[0].grantId);
        const upload = localUpload(peer, store);
        for (const row of rows) {
            current();
            await outbox.retry(row, upload);
        }
    }

    observe(db, file, vault, signal, peer => {
        const wake = scheduleDestinationQueue(db.name, file, vault, peer, signal,
            attempt => () => attempt(() => drain(peer)));
        return wake();
    });
};
