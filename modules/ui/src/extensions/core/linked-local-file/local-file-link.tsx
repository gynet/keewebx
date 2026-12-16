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
import { useLinkedFileName } from '../../../database-details';
import { checkLocalFileChange, vaultSync, PauseVaultSync, useDeviceSelection } from '../../vault-sync';

const storage = Storage[linkedFileStorage];
const linkErrors = new WeakMap<FileModel, string>();

function canSaveBrowserCopy(model: AppModel): boolean {
    return model.settings.canSaveTo && !model.settings.disableOfflineStorage && Storage.cache.enabled;
}

export function canLinkLocalFile(model: AppModel): boolean {
    return canSaveBrowserCopy(model) && storage.canCreateLink && canOpenProvider(linkedFileStorage);
}

export function selectLocalFile(model: AppModel, current: () => boolean): Promise<LocalFileDestination> {
    const paths = model.fileInfos.flatMap(info => info.storage === linkedFileStorage && info.path ? [info.path] : []);
    return storage.chooseDestination(paths, current);
}

export function localFileChangeGuard(model: AppModel, file: FileModel, current: () => boolean): () => boolean {
    const access = getSessionAccess(model), epoch = access.epoch;
    const previousStorage = file.storage, previousPath = file.path;
    const db = file.db, credentials = db.credentials, version = credentialChangeVersion(credentials);
    // Only the lock immediately following admission may drain this operation.
    // Timeout, recovery and reopening all advance the session again.
    return () => current() && ((access.state === 'open' && access.isCurrent(epoch)) ||
        (access.state === 'securing' && access.isCurrent(epoch + 1))) &&
        file.active && model.files.get(file.id) === file && file.storage === previousStorage &&
        file.path === previousPath && file.db === db &&
        db.credentials === credentials && credentialChangeVersion(credentials) === version;
}

const changingLinks = new WeakMap<FileModel, 'link' | 'unlink'>();
// Reopening creates a new FileModel. Keep only the id for a retry notice, never the handle or error.
const interruptedLinks = new Set<string>();

export async function changeLocalFileLink(model: AppModel, file: FileModel,
    target: LocalFileDestination | (() => Promise<LocalFileDestination>) | undefined, current: () => boolean): Promise<void> {
    const access = getSessionAccess(model), lockEpoch = access.epoch + 1;
    access.assertOpen();
    const check = () => {
        if (!current()) throw new Error('The linked file operation was canceled.');
    };
    if (changingLinks.has(file)) throw new Error('Sync in progress');
    check();
    // The vault owns the operation from the picker through handle persistence.
    // Locking hides the UI immediately and waits on this same registration.
    const finish = beginPendingOperation(model, file.id);
    changingLinks.set(file, target ? 'link' : 'unlink');
    let destination: LocalFileDestination | undefined;
    try {
        Events.emit('file-changed', file);
        destination = typeof target === 'function' ? await target() : target;
        check();
        if (destination) await storage.checkDestination(file.db, destination);
        check();
        await checkLocalFileChange(model, file, !!destination, current);
        check();
        await saveVault(model, file, {
            localFileChange: destination ? { kind: 'link', id: destination.id, rev: destination.rev } : { kind: 'unlink' },
            sessionEpoch: lockEpoch, canContinue: current
        });
    } catch (error) {
        if (typeof target === 'function' && !destination && error instanceof DOMException && error.name === 'AbortError') return;
        if (target && access.state === 'securing' && access.isCurrent(lockEpoch)) interruptedLinks.add(file.id);
        throw error;
    } finally {
        if (typeof target === 'function' && destination) storage.abandon(destination.id);
        changingLinks.delete(file);
        finish();
        Events.emit('file-changed', file);
    }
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

export function LocalFileCheckbox({ checked, progress, disabled, description, error, onChange }: {
    checked: boolean; progress?: string; disabled?: boolean; description?: string; error?: string; onChange(checked: boolean): void;
}) {
    const descriptionId = useId();
    const busy = !!progress;
    return <span class="vault-file-link">
        <label>
            <input type="checkbox" checked={checked} disabled={busy || disabled} aria-busy={busy}
                aria-describedby={descriptionId} onChange={event => {
                    const requested = event.currentTarget.checked;
                    event.currentTarget.checked = checked;
                    onChange(requested);
                }} />
            {t('Link to local file')}
        </label>
        <span id={descriptionId} class="vault-file-link__description" aria-live="polite">
            {busy && <span class="vault-file-link__spinner" aria-hidden="true" />}
            {progress ?? description}
        </span>
        {error && <span class="error" role="alert">{error}</span>}
    </span>;
}

export function LocalFileLink({ model, file, showDeviceStatus }: {
    model: AppModel; file: FileModel; showDeviceStatus?: boolean;
}) {
    const operation = changingLinks.get(file);
    const [error, setError] = useState('');
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        if (interruptedLinks.delete(file.id) && !file.storage) {
            reportLocalFileLinkFailure(file, 'Check the file and any pending edits before retrying.');
        }
        return () => { mounted.current = false; };
    }, [file]);
    const linked = file.storage === linkedFileStorage;
    const linkedName = useLinkedFileName(file);
    const allowed = () => !(file as FileModel & { readOnly?: boolean }).readOnly &&
        (linked ? canSaveBrowserCopy(model) : canLinkLocalFile(model));
    const available = !file.demo && (linked || (!file.storage && allowed()));
    const selected = useDeviceSelection(model, available && !linked ? file.id : undefined);
    if (!available || selected === undefined) return null;
    if (selected === 'error') return <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>;
    if (selected && !vaultSync) return <small class="muted">{t('Open this vault in a build with Device Sync to change its storage.')}</small>;
    if (selected) return showDeviceStatus ? null : <span class="vault-file-link">
        <span>{t('Stop P2P for this vault before linking a local file.')}</span>
        <PauseVaultSync model={model} file={file} />
    </span>;

    const change = async (link: boolean) => {
        if (changingLinks.has(file) || link === linked || !allowed()) return;
        const access = getSessionAccess(model), epoch = access.epoch;
        const active = () => mounted.current && access.state === 'open' && access.isCurrent(epoch) &&
            model.files.get(file.id) === file && file.active && allowed();
        if (!active()) return;
        setError('');
        dismissLinkError(file);
        try {
            savePendingDrafts(file.id);
            if (link && !confirmDatabasePassword(model, file, active)) return;
            const current = localFileChangeGuard(model, file, allowed);
            await changeLocalFileLink(model, file, link ? () => selectLocalFile(model, current) : undefined, current);
        } catch (err) {
            if (access.state === 'open' && access.isCurrent(epoch) && file.active && model.files.get(file.id) === file) {
                if (mounted.current) setError(t(err instanceof Error ? err.message : String(err)));
                else if (link) reportLocalFileLinkFailure(file, err);
            }
        }
    };

    return <LocalFileCheckbox checked={linked} disabled={file.syncing || !allowed()}
        progress={operation === 'link' ? t('Linking file…') : operation === 'unlink' ? t('Unlinking file…') : undefined}
        description={linked ? linkedName : t('Choose the original file or a fresh KDBX download.')}
        error={error} onChange={checked => void change(checked)} />;
}
