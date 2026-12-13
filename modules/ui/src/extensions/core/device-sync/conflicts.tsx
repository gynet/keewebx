import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { hash } from 'comp/device-sync/identity';
import { t } from '../../../i18n';
import { VaultConflicts, type VaultConflict } from '../../../vault-conflicts';
import { clean, eligible, reviewPlan } from './host';
import { saved, state } from './store';
import { runtime } from './runtime';
import { download } from './download';

export function DeviceSyncConflicts({ model }: { model: AppModel }) {
    const sync = runtime(model);
    const [issues, setIssues] = useState<VaultConflict[]>([]);
    useEffect(() => {
        let version = 0;
        const refresh = async () => {
            const token = ++version;
            const next: VaultConflict[] = [];
            if (sync.config.enabled) {
                for (const file of model.files) if (eligible(model, file)) {
                    const record = await state(file.id);
                    if (token !== version) return;
                    for (const peer of record.peers) {
                        const pending = peer.pending;
                        if (!pending || peer.paused) continue;
                        const ready = () => clean(model, file) && sync.config.enabled;
                        next.push({
                            id: [file.id, peer.key, peer.pendingHead, file.editSeq].join('/'),
                            file, device: peer.name || t('Device {}', peer.key.slice(-6)), ready,
                            async load() {
                                const bytes = await saved(file.id);
                                const head = await hash(bytes);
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
        run();
        return () => { version++; off(); };
    }, [model, sync]);
    if (!sync.config.enabled) return null;
    return <VaultConflicts model={model} issues={issues.filter(issue => eligible(model, issue.file))} />;
}
