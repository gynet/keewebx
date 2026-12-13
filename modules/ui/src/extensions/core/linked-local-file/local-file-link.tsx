import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { saveVault } from 'comp/app/vault-files';
import { canOpenProvider } from 'comp/app/vault-policy';
import { Storage } from 'storage';
import { linkedFileStorage } from 'storage/linked-local-file';
import type { LocalFileDestination } from 'storage/impl/storage-local-file';
import { credentialChangeVersion } from 'util/kdbxweb/credential-changes';
import { beginPendingOperation } from '../../../pending-operations';
import { savePendingDrafts } from '../../../pending-drafts';
import { confirmDatabasePassword } from '../../../confirm-database-password';
import { t } from '../../../i18n';
import { checkLocalFileChange, PauseVaultSync, useDeviceSelection } from '../device-sync/vault-sync-method';

const storage = Storage[linkedFileStorage];
const linkErrors = new WeakMap<FileModel, string>();

function canSaveBrowserCopy(model: AppModel): boolean {
    return model.settings.canSaveTo && !model.settings.disableOfflineStorage && Storage.cache.enabled;
}

export function canLinkLocalFile(model: AppModel): boolean {
    return canSaveBrowserCopy(model) && storage.canCreateLink && canOpenProvider(linkedFileStorage);
}

export function selectLocalFile(model: AppModel, name: string, current: () => boolean): Promise<LocalFileDestination> {
    const paths = model.fileInfos.flatMap(info => info.storage === linkedFileStorage && info.path ? [info.path] : []);
    return storage.chooseDestination(name, paths, current);
}

export function localFileChangeGuard(model: AppModel, file: FileModel, current: () => boolean): () => boolean {
    const access = getSessionAccess(model), epoch = access.epoch;
    const previousStorage = file.storage;
    const db = file.db, credentials = db.credentials, version = credentialChangeVersion(credentials);
    return () => current() && access.state === 'open' && access.isCurrent(epoch) && file.active &&
        model.files.get(file.id) === file && file.storage === previousStorage && file.db === db &&
        db.credentials === credentials && credentialChangeVersion(credentials) === version;
}

export async function changeLocalFileLink(model: AppModel, file: FileModel, destination: LocalFileDestination | undefined,
    current: () => boolean): Promise<void> {
    const finish = beginPendingOperation(model, file.id);
    try {
        await checkLocalFileChange(model, file, !!destination, current);
        if (!current()) return;
        await saveVault(model, file, {
            localFileChange: destination ? { kind: 'link', id: destination.id, rev: destination.rev } : { kind: 'unlink' },
            canContinue: current
        });
    } finally { finish(); }
}

export function reportLocalFileLinkFailure(file: FileModel, error: unknown): void {
    linkErrors.set(file, t('Could not link the local file. {}', t(error instanceof Error ? error.message : String(error))));
    Events.emit('file-changed', file);
}

function dismissLinkError(file: FileModel): void {
    if (linkErrors.delete(file)) Events.emit('file-changed', file);
}

export function LocalFileLinkNotice({ model }: { model: AppModel }) {
    return <>{model.files.map(file => {
        const error = file.active && !file.storage && linkErrors.get(file);
        return error ? <section key={file.id} class="webdav-sync-alert" role="alert">
            <strong>{file.name}</strong>
            <p>{error}</p>
            <button type="button" class="link" onClick={() => dismissLinkError(file)}>{t('Dismiss')}</button>
        </section> : null;
    })}</>;
}

export function LocalFileCheckbox({ checked, busy, disabled, description, error, onChange }: {
    checked: boolean; busy: boolean; disabled?: boolean; description?: string; error?: string; onChange(checked: boolean): void;
}) {
    const descriptionId = useId();
    return <span class="vault-file-link" aria-busy={busy}>
        <label>
            <input type="checkbox" checked={checked} disabled={busy || disabled}
                aria-describedby={description ? descriptionId : undefined} onChange={event => {
                    const requested = event.currentTarget.checked;
                    event.currentTarget.checked = checked;
                    onChange(requested);
                }} />
            {t('Link to local file')}
        </label>
        {description && <span id={descriptionId} class="vault-file-link__description">{description}</span>}
        {error && <span class="error" role="alert">{error}</span>}
    </span>;
}

export function LocalFileLink({ model, file, showDeviceStatus }: {
    model: AppModel; file: FileModel; showDeviceStatus?: boolean;
}) {
    const [busy, setBusy] = useState(false), [error, setError] = useState('');
    const running = useRef(false), mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const linked = file.storage === linkedFileStorage;
    const allowed = () => !(file as FileModel & { readOnly?: boolean }).readOnly &&
        (linked ? canSaveBrowserCopy(model) : canLinkLocalFile(model));
    const available = !file.demo && (linked || (!file.storage && allowed()));
    const selected = useDeviceSelection(model, available && !linked ? file.id : undefined);
    if (!available || selected === undefined) return null;
    if (selected === 'error') return <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>;
    if (selected) return showDeviceStatus ? null : <span class="vault-file-link">
        <span>{t('Stop P2P for this vault before linking a local file.')}</span>
        <PauseVaultSync model={model} file={file} />
    </span>;

    const change = async (link: boolean) => {
        if (running.current || link === linked || !allowed()) return;
        const access = getSessionAccess(model), epoch = access.epoch;
        const active = () => mounted.current && access.state === 'open' && access.isCurrent(epoch) &&
            model.files.get(file.id) === file && file.active && allowed();
        if (!active()) return;
        running.current = true;
        setBusy(true);
        setError('');
        dismissLinkError(file);
        let destination: LocalFileDestination | undefined;
        try {
            savePendingDrafts(file.id);
            if (link && !confirmDatabasePassword(model, file, active)) return;
            const current = localFileChangeGuard(model, file, active);
            if (link) destination = await selectLocalFile(model, file.name, current);
            if (!current()) return;
            await changeLocalFileLink(model, file, destination, current);
        } catch (err) {
            if (active() && !(err instanceof DOMException && err.name === 'AbortError')) {
                setError(t(err instanceof Error ? err.message : String(err)));
            }
        } finally {
            if (destination) storage.abandon(destination.id);
            running.current = false;
            if (mounted.current) setBusy(false);
        }
    };

    return <LocalFileCheckbox checked={linked} busy={busy} disabled={file.syncing || !allowed()}
        error={error} onChange={checked => void change(checked)} />;
}
