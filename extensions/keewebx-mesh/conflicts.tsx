import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { check } from '@keewebx/crypto';
import { VaultConflicts, type VaultConflict } from 'app/vault-conflicts';
import { clean, eligible, reviewPlan, vaultHost } from './host';
import { devices, state, type Device } from './store';
import { deviceName } from './vault-status';
import { memberName } from './member-state';
import { runtime } from './runtime';
import { download } from './download';

export function MeshConflicts({ model }: { model: AppModel }) {
    const sync = runtime(model);
    const access = getSessionAccess(model);
    const [issues, setIssues] = useState<VaultConflict[]>([]);
    useEffect(() => {
        let version = 0;
        const refresh = async () => {
            const token = ++version;
            const epoch = access.epoch;
            const next: VaultConflict[] = [];
            let paired: Device[] | undefined;
            if (sync.config.enabled) {
                for (const file of model.files) if (eligible(model, file)) {
                    const record = await state(file.id);
                    if (token !== version || !access.isCurrent(epoch)) return;
                    for (const peer of record.peers) {
                        const { pending, pendingHead } = peer;
                        if (!pending || peer.paused || peer.removed) continue;
                        // Missing labels must never hide an outstanding review.
                        paired ??= await devices().catch(() => []);
                        if (token !== version || !access.isCurrent(epoch)) return;
                        const noHistory = !peer.conflictBase && !peer.head && !peer.confirmed && !peer.base;
                        const ready = () => access.isCurrent(epoch) && sync.config.enabled && clean(model, file);
                        next.push({
                            id: [epoch, file.id, peer.key, peer.grantId, pendingHead, peer.conflictBase, file.editSeq, noHistory].join('/'),
                            file, device: deviceName({ key: peer.key, name: memberName(peer, paired) }), ready,
                            async load() {
                                const current = () => check(ready(), 'stale review');
                                const host = vaultHost(model, file, peer, current, true);
                                if (noHistory) {
                                    const head = await host.reviewFirstSync();
                                    return { keepLocal: () => sync.keepLocal(file, peer, head) };
                                }
                                const local = await host.read();
                                const { conflicts } = await reviewPlan(model, file, peer, local, current);
                                if (!conflicts.length) throw Error('manual recovery');
                                return { conflicts, head: local.head };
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
