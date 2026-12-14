import { useEffect, useState } from 'preact/hooks';
import { Kdbx } from 'kdbxweb';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { mergePlan } from 'comp/app/vault-merge';
import { check, hash } from 'comp/device-sync/identity';
import { maxBytes } from 'comp/device-sync/transport';
import { t } from '../../../i18n';
import { VaultConflicts, type VaultConflict } from '../../../vault-conflicts';
import { clean, eligible, reviewPlan } from './host';
import { saved, state } from './store';
import { runtime } from './runtime';
import { download } from './download';

export function DeviceSyncConflicts({ model }: { model: AppModel }) {
    const sync = runtime(model);
    const access = getSessionAccess(model);
    const [issues, setIssues] = useState<VaultConflict[]>([]);
    useEffect(() => {
        let version = 0;
        const refresh = async () => {
            const token = ++version;
            const epoch = access.epoch;
            const next: VaultConflict[] = [];
            if (sync.config.enabled) {
                for (const file of model.files) if (eligible(model, file)) {
                    const record = await state(file.id);
                    if (token !== version || !access.isCurrent(epoch)) return;
                    for (const peer of record.peers) {
                        const { pending, pendingHead } = peer;
                        if (!pending || peer.paused) continue;
                        const noHistory = !peer.conflictBase && !peer.head && !peer.confirmed && !peer.base;
                        const ready = () => access.isCurrent(epoch) && sync.config.enabled && clean(model, file);
                        next.push({
                            id: [epoch, file.id, peer.key, pendingHead, file.editSeq, noHistory].join('/'),
                            file, device: peer.name || t('Device {}', peer.key.slice(-6)), ready,
                            async load() {
                                check(ready(), 'stale review');
                                const bytes = await saved(file.id);
                                const head = await hash(bytes);
                                if (noHistory) {
                                    // A missing baseline alone says nothing about whether either copy can be opened.
                                    check(bytes.byteLength <= maxBytes && pending.byteLength <= maxBytes &&
                                        head !== pendingHead && await hash(pending) === pendingHead && ready(), 'invalid snapshots');
                                    const { credentials } = file.db;
                                    const here = await Kdbx.load(bytes.slice(0), credentials);
                                    check(ready(), 'stale review');
                                    const there = await Kdbx.load(pending.slice(0), credentials);
                                    check(ready() && here.getDefaultGroup().uuid.id === file.db.getDefaultGroup().uuid.id &&
                                        mergePlan(undefined, here, there) === 'review', 'invalid snapshots');
                                    return { keepLocal: () => sync.keepLocal(file, peer, head) };
                                }
                                check(ready(), 'stale review');
                                const { conflicts } = await reviewPlan(file, peer, { head, bytes, base: peer.head || '' });
                                if (!conflicts.length) throw Error('manual recovery');
                                return { conflicts, head };
                            },
                            resolve: (head, picks) => sync.resolve(file, peer, head, picks),
                            backup() { if (ready()) download(file.name + '-incoming.kdbx', pending); },
                            pause: () => sync.pause(file, peer)
                        });
                    }
                }
            }
            if (token === version) setIssues(next);
        };
        const run = () => { void refresh().catch(() => setIssues([])); };
        const off = sync.subscribe(run);
        const clear = access.subscribeInvalidation(() => setIssues([]));
        run();
        return () => { version++; off(); clear(); };
    }, [model, sync, access]);
    if (!sync.config.enabled || access.state !== 'open') return null;
    return <VaultConflicts model={model} issues={issues.filter(issue => eligible(model, issue.file))} />;
}
