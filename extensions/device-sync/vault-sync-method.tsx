import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { runtime } from './runtime';
import { state } from './store';
import { hasSyncRecord } from 'app/extension-host/sync-history';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';

async function usesDeviceSync(id: string) {
    return (await state(id)).peers.some(peer => !peer.paused);
}

// A global pause keeps the vault's chosen sync method. Only releasing its
// per-device grants makes the browser copy available for a new file link.
export function useDeviceSelection(model: AppModel, id?: string, locked = false) {
    const [selection, setSelection] = useState<{ id: string; selected: boolean | 'error' }>();
    useEffect(() => {
        if (!id) return;
        let token = 0;
        const read = () => {
            const attempt = ++token;
            const done = (selected: boolean | 'error') => {
                if (attempt === token) setSelection({ id, selected });
            };
            void (locked ? hasSyncRecord(id) : usesDeviceSync(id)).then(done, () => done('error'));
        };
        read();
        const unsubscribe = !locked && runtime(model).subscribeSelection(read);
        return () => { token++; if (unsubscribe) unsubscribe(); };
    }, [model, id, locked]);
    return !id ? false : selection?.id === id ? selection.selected : undefined;
}

export async function checkLocalFileChange(model: AppModel, file: FileModel, linking: boolean,
    current: () => boolean) {
    const record = await state(file.id);
    const selected = record.peers.some(peer => !peer.paused);
    if (!current() || (!selected && !record.copyGrants?.length)) return;
    if (linking && selected) throw Error('Stop P2P for this vault before linking a local file.');
    // An older build may have linked a vault with grants still attached.
    // Unlinking must never silently reactivate them.
    await runtime(model).pauseVault(file);
}

export function PauseVaultSync({ model, file, includesStorage }: {
    model: AppModel; file: FileModel; includesStorage?: boolean;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function pause() {
        if (busy) return;
        const name = vaultDisplayName(model, file);
        // Every entry point stops the entire vault, even if another tab
        // changed its destinations after the last report.
        const message = t('Stop syncing {} with all devices and storage destinations?', name) + '\n\n' +
            t('This cancels queued uploads and clears local storage receipts. Saved files, version history and device pairings are kept.');
        if (!confirm(message)) return;
        setBusy(true);
        try { await runtime(model).pauseVault(file); }
        catch { setError(true); }
        finally { setBusy(false); }
    }
    return <>
        <button type="button" class="link" disabled={busy} onClick={() => void pause()}>
            {includesStorage ? t('Stop syncing this vault') : t('Stop P2P for this vault')}
        </button>
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </>;
}
