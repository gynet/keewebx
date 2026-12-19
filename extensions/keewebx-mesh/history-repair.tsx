import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import type { AppModel } from 'models/app-model';
import { canManageDevices } from './host';
import { existingRegistry } from './network/registry';
import { runtime } from './runtime';
import { cacheDb } from './store';

interface Counts {
    repaired: number;
    missing: number;
    unresolved: number;
    skipped: number;
}

type Status = 'hidden' | 'idle' | 'busy' | 'failed' | Counts;

/** Older pairings and storage destinations have no editor catalog. Opening
 * the panel only checks local membership. Both editors start repair explicitly. */
export function HistoryRepair({ model, peer, offline }: { model: AppModel; peer: string; offline: boolean }) {
    const sync = runtime(model);
    const [status, setStatus] = useState<Status>('hidden');
    const running = useRef<AbortController | undefined>(undefined);
    const version = sync.catalogVersion();
    const membership = sync.membershipVersion;

    useEffect(() => {
        const view = new AbortController();
        const current = () => view.signal.throwIfAborted();
        setStatus('hidden');
        async function inspect() {
            if (!canManageDevices(model)) return;
            const network = await existingRegistry(await cacheDb(), current);
            if (!network) return;
            try {
                current();
                const { roster, deviceId } = network;
                if (peer !== deviceId && roster.member(deviceId)?.role === 'member' &&
                    roster.member(peer)?.role === 'member') setStatus('idle');
            } finally { network.close(); }
        }
        // Failure to open a local registry cannot enable a new action.
        void inspect().catch(() => { if (!view.signal.aborted) setStatus('hidden'); });
        return () => {
            view.abort();
            running.current?.abort();
            running.current = undefined;
        };
    }, [model, peer, version, membership, offline]);

    function cancel() {
        running.current?.abort();
        running.current = undefined;
        setStatus('idle');
    }

    async function run() {
        if (running.current || offline || sync.catalogBusy) return;
        const job = new AbortController();
        running.current = job;
        setStatus('busy');
        try {
            const result = await sync.repairHistory(peer, job.signal);
            if (!job.signal.aborted) setStatus(result ?? 'failed');
        } catch {
            if (!job.signal.aborted) setStatus('failed');
        } finally {
            if (running.current === job) running.current = undefined;
        }
    }

    if (status === 'hidden') return null;
    return <div>
        <small class="muted">{t('Start repair on both devices to recover missing versions of shared vaults.')}</small>
        <div class="device-sync__actions">
            {status === 'busy' ? <>
                <small role="status">{t('Syncing…')}</small>
                <button type="button" class="link" onClick={cancel}>{t('Cancel')}</button>
            </> : <button type="button" class="pill" disabled={offline || sync.catalogBusy} onClick={() => void run()}>
                {t('Repair version history')}
            </button>}
        </div>
        {status === 'failed' && <small role="alert">{t('Could not finish repair. Keep both devices online and try again.')}</small>}
        {typeof status === 'object' && <small role="status">
            {t('Versions restored · {}', String(status.repaired))}
            {(status.unresolved > 0 || status.missing > 0) && <> · {t('Some versions are still unavailable.')}</>}
            {status.skipped > 0 && <> · {t('Vaults skipped · {}. Finish saving and try again.', String(status.skipped))}</>}
        </small>}
    </div>;
}
