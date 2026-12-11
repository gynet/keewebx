import { useEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { saveVault } from 'comp/app/vault-files';
import { canOpenProvider } from 'comp/app/vault-policy';
import { Storage } from 'storage';
import { linkedFileStorage } from 'storage/linked-local-file';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { beginPendingOperation } from './pending-operations';
import { savePendingDrafts } from './pending-drafts';
import { confirmDatabasePassword } from './confirm-database-password';
import { t } from './i18n';

export function LocalFileLink({ model, file }: { model: AppModel; file: FileModel }) {
    const [busy, setBusy] = useState(false), [error, setError] = useState('');
    const running = useRef(false), mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const storage = Storage[linkedFileStorage];
    const linked = file.storage === linkedFileStorage;
    const allowed = () => model.settings.canSaveTo && !model.settings.disableOfflineStorage && Storage.cache.enabled &&
        !(file as FileModel & { readOnly?: boolean }).readOnly &&
        (linked || (storage.canCreateLink && canOpenProvider(linkedFileStorage)));
    if (file.demo || (file.storage && !linked) || (!linked && !allowed())) return null;

    const change = async (link: boolean) => {
        if (running.current || link === linked || !allowed()) return;
        const access = getSessionAccess(model), epoch = access.epoch;
        const active = () => mounted.current && access.state === 'open' && access.isCurrent(epoch) &&
            model.files.get(file.id) === file && file.active && allowed();
        if (!active()) return;
        running.current = true;
        setBusy(true);
        setError('');
        let destination: Awaited<ReturnType<typeof storage.chooseDestination>> | undefined;
        let finish: (() => void) | undefined;
        try {
            savePendingDrafts(file.id);
            if (link && !confirmDatabasePassword(model, file, active)) return;
            const db = file.db, credentials = db.credentials, version = credentialChangeVersion(credentials);
            const previousStorage = file.storage;
            const current = () => active() && file.storage === previousStorage && file.db === db &&
                db.credentials === credentials && credentialChangeVersion(credentials) === version;
            if (link) {
                const paths = model.fileInfos.flatMap(info => info.storage === linkedFileStorage && info.path ? [info.path] : []);
                destination = await storage.chooseDestination(file.name, paths, current);
            }
            if (!current()) return;
            finish = beginPendingOperation(model, file.id);
            await saveVault(model, file, {
                localFileChange: destination ? { kind: 'link', ...destination } : { kind: 'unlink' },
                canContinue: current
            });
        } catch (err) {
            if (active() && !(err instanceof DOMException && err.name === 'AbortError')) {
                setError(t(err instanceof Error ? err.message : String(err)));
            }
        } finally {
            if (destination) storage.abandon(destination.id);
            finish?.();
            running.current = false;
            if (mounted.current) setBusy(false);
        }
    };

    return <span class="vault-file-link" aria-busy={busy}>
        <label>
            <input type="checkbox" checked={linked} disabled={busy || !allowed()} onChange={event => {
                const requested = event.currentTarget.checked;
                event.currentTarget.checked = linked;
                void change(requested);
            }} />
            {t('Link to local file')}
        </label>
        {error && <span class="error" role="alert">{error}</span>}
    </span>;
}
