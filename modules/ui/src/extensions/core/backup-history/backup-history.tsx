import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { backupHistoryPreviewUntil, captureBackupVersion, historyCaptureEnabled, historyPreviewActive, verifyBackupVersion } from 'comp/app/vault-history';
import { BackupHistoryError, listBackupVersions, removeBackupVersion, type BackupVersion } from 'storage/backup-history';
import { Icon } from 'ui-kit/mark';
import { hasPendingDrafts } from '../../../pending-drafts';
import { waitForPendingOperations } from '../../../pending-operations';
import { PromptDialog } from '../../../prompt-dialog';
import { t } from '../../../i18n';
import './backup-history.css';

function historyError(error: unknown): string {
    if (error instanceof BackupHistoryError) {
        switch (error.code) {
            case 'capacity': return t('Backup storage is full or this vault is too large. Download copies before removing any versions.');
            case 'integrity': return t('These backup bytes are missing or damaged.');
            case 'credentials': return t('Could not verify these credentials. Use the password and key file from this version.');
            case 'factors': return t('Backup history requires a vault protected by a password or key file.');
            case 'expired': return t('The preview has ended. Existing backups are still available.');
            case 'canceled': return t('The vault changed or has unapplied edits. Apply or discard edits and try again.');
            case 'disabled': return t('Browser storage or export is disabled for this app.');
            case 'key-file': return t('Could not read the key file. Select a local copy and try again.');
            case 'verification': return t('KeeWebX could not open this backup to verify it.');
        }
    }
    return t('Could not access backup history. Check this browser’s storage and try again.');
}

type VersionAction = { version: BackupVersion; kind: 'download' | 'remove' };
const versionDate = (version: BackupVersion) => new Date(version.savedAt).toLocaleString();
const versionSize = (version: BackupVersion) =>
    new Intl.NumberFormat(undefined, { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 1 }).format(version.byteLength / 1000);

export function BackupHistory({ model, heading }: {
    model: AppModel;
    heading: { current: HTMLHeadingElement | null };
}) {
    const [versions, setVersions] = useState<BackupVersion[]>();
    const [selectedId, setSelectedId] = useState('');
    const [action, setAction] = useState<VersionAction>();
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    const [clock, redraw] = useState(0);
    const pending = useRef<AbortController>(undefined);
    const chooserId = useId();
    const access = getSessionAccess(model);
    const files = model.files.filter(file => file.active && !file.demo);
    const selectedFile = files.find(file => file.id === selectedId) ?? files[0];
    const canCapture = historyCaptureEnabled(model);
    const canExport = model.settings.canSaveTo;
    const expired = !historyPreviewActive();

    const perform = async (work: (signal: AbortSignal) => Promise<void>) => {
        if (pending.current || access.state !== 'open') return;
        const controller = new AbortController();
        pending.current = controller;
        const timeout = setTimeout(() => controller.abort(new Error('Backup operation timed out')), 30_000);
        setBusy(true); setError(''); setMessage('');
        try { await work(controller.signal); }
        catch (error) {
            if (access.state === 'open' && pending.current === controller) setError(historyError(error));
        } finally {
            clearTimeout(timeout);
            if (pending.current === controller) {
                pending.current = undefined;
                setBusy(false);
            }
        }
    };
    const reload = async (signal: AbortSignal) => {
        const next = await listBackupVersions(signal);
        signal.throwIfAborted();
        setVersions(next);
    };
    useEffect(() => {
        const cancel = () => {
            pending.current?.abort();
            pending.current = undefined;
        };
        const off = access.subscribeInvalidation(() => {
            cancel();
            setAction(undefined);
            setBusy(false);
            setMessage('');
        });
        if (canExport) void perform(reload);
        return () => { cancel(); off(); };
    }, [canExport]);
    useEffect(() => {
        if (backupHistoryPreviewUntil === null || expired) return;
        const deadline = window.setTimeout(() => redraw(value => value + 1),
            Math.min(2 ** 31 - 1, backupHistoryPreviewUntil - Date.now() + 1));
        return () => window.clearTimeout(deadline);
    }, [expired, clock]);

    const capture = () => void perform(async signal => {
        if (!selectedFile) return;
        await waitForPendingOperations(model, signal, selectedFile.id);
        const saved = await captureBackupVersion(model, selectedFile, signal, () => hasPendingDrafts(selectedFile.id));
        signal.throwIfAborted();
        setVersions(before => [saved, ...(before ?? [])]);
        setMessage(t('Encrypted backup saved in this browser.'));
    });
    const remove = () => void perform(async signal => {
        if (!action || !model.settings.canSaveTo) return;
        await removeBackupVersion(action.version, signal);
        signal.throwIfAborted();
        setVersions(previous => previous?.filter(version => version.id !== action.version.id));
        setAction(undefined);
        setMessage(t('Backup removed.'));
    });

    return <>
        <div class="extensions__detail-heading">
            <div class="extensions__detail-icon"><Icon name="file-lock" size={23} /></div>
            <div>
                <h2 id="backup-history-heading" ref={heading} tabIndex={-1}>{t('Backup history')}</h2>
                <p class="muted">{t('Encrypted KDBX snapshots')}</p>
            </div>
        </div>
        <p class="backup-history__description">{t(canCapture
            ? 'Save a version in this browser. Download a copy to keep it outside browser storage.'
            : 'Verify a backup to download its KDBX file.')}</p>
        {expired && <p role="status" class="extensions__notice">{t('The preview has ended. Existing backups are still available.')}</p>}
        {!canExport ? <p>{t('Export is disabled by the host.')}</p> : <>
            {canCapture && (selectedFile
                ? <div class="backup-history__capture">
                    <label class="vault-form__field" for={chooserId}>{t('Database')}
                        <select id={chooserId} class="input" value={selectedFile.id} disabled={busy}
                            onChange={event => setSelectedId(event.currentTarget.value)}>
                            {files.map((file, index) => <option key={file.id} value={file.id}>
                                {files.filter(other => other.name === file.name).length === 1 ? file.name
                                    : t('{} (vault {})', file.name, String(index + 1))}
                            </option>)}
                        </select>
                    </label>
                    <button type="button" class="pill pill--primary" disabled={busy || !versions} onClick={capture}>{t('Create backup')}</button>
                </div> : <p class="muted">{t('Open a vault to create a backup.')}</p>)}
            {model.settings.disableOfflineStorage && !expired &&
                <p class="muted">{t('Browser storage is disabled. You can still download existing backups.')}</p>}
            {message && <p role="status">{message}</p>}
            {error && !action && <p class="extension-error" role="alert">{error}</p>}
            <h3 class="group-title">{t('Saved versions')}</h3>
            {versions?.length ? <ul class="backup-history__versions">
                {versions.map(version => {
                    const name = files.find(file => file.id === version.vaultId)?.name;
                    return <li key={version.id}>
                        <div class="backup-history__version">
                            <strong>{name || t('Encrypted backup')}</strong>
                            <small class="muted">{versionDate(version)} · {versionSize(version)}</small>
                        </div>
                        <div class="backup-history__version-actions">
                            <button type="button" class="pill" disabled={busy} onClick={() => setAction({ version, kind: 'download' })}>{t('Recover')}</button>
                            <button type="button" class="icon-btn" disabled={busy} aria-label={t('Remove backup from {}', versionDate(version))}
                                onClick={() => { setError(''); setAction({ version, kind: 'remove' }); }}><Icon name="trash" size={17} /></button>
                        </div>
                    </li>;
                })}
            </ul> : versions ? <p class="muted">{t('No backups in this browser.')}</p>
                : <button type="button" class="pill" disabled={busy} onClick={() => void perform(reload)}>{t('Load backups')}</button>}
        </>}
        {action?.kind === 'download' && canExport &&
            <RecoverBackup model={model} version={action.version} cancel={() => setAction(undefined)} />}
        {action?.kind === 'remove' && canExport && <PromptDialog title={t('Remove encrypted backup?')} icon="trash"
            confirmLabel={t('Remove backup')} cancel={() => setAction(undefined)} confirm={remove} disabled={busy}
            getReturnFocus={() => heading.current}>
            <p>{t('Remove the backup from {} from this browser? Download a copy if you want to keep this version.', versionDate(action.version))}</p>
            {error && <p class="extension-error" role="alert">{error}</p>}
        </PromptDialog>}
    </>;
}

function RecoverBackup({ model, version, cancel }: { model: AppModel; version: BackupVersion; cancel(): void }) {
    const [password, setPassword] = useState('');
    const [keyFile, setKeyFile] = useState<File>();
    const [verified, setVerified] = useState<ArrayBuffer>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const life = useRef(new AbortController());
    const access = getSessionAccess(model);
    const epoch = useRef(access.epoch);
    useEffect(() => () => life.current.abort(), []);
    const verify = async () => {
        if (busy) return;
        const signal = life.current.signal;
        let key: ArrayBuffer | undefined;
        setBusy(true); setError('');
        try {
            key = await keyFile?.arrayBuffer().catch(() => { throw new BackupHistoryError('key-file'); });
            const bytes = await verifyBackupVersion(model, version, password, key, signal);
            if (!signal.aborted) {
                setVerified(bytes);
                setPassword('');
                setKeyFile(undefined);
            }
        } catch (error) {
            if (!signal.aborted) setError(historyError(error));
        } finally {
            if (key) new Uint8Array(key).fill(0);
            if (!signal.aborted) setBusy(false);
        }
    };
    const download = () => {
        if (!verified || life.current.signal.aborted || !model.settings.canSaveTo ||
            access.state !== 'open' || !access.isCurrent(epoch.current)) return;
        const url = URL.createObjectURL(new Blob([verified], { type: 'application/octet-stream' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `vault-backup-${new Date(version.savedAt).toISOString().replace(/[:.]/g, '-')}.kdbx`;
        document.body.appendChild(link);
        try { link.click(); }
        finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); }
        cancel();
    };
    return <PromptDialog title={t('Recover an encrypted backup')} icon="file-lock" cancel={cancel}
        confirm={verified ? download : () => void verify()} confirmLabel={t(verified ? 'Download backup' : 'Verify backup')} disabled={busy}>
        <p class="muted">{versionDate(version)}</p>
        {verified ? <p role="status">{t('Backup verified. Download the KDBX and open it separately to recover its contents.')}</p> : <>
            <p>{t('Enter the password and key file used when this backup was created.')}</p>
            <fieldset class="backup-history__recovery" disabled={busy}>
                <label class="vault-form__field">{t('Master password')}
                    <input class="input" type="password" autoComplete="off" value={password}
                        onInput={event => setPassword(event.currentTarget.value)} />
                </label>
                <label class="vault-form__field">{t('Key file')}
                    <input type="file" onChange={event => setKeyFile(event.currentTarget.files?.[0])} />
                </label>
            </fieldset>
        </>}
        {error && <p class="extension-error" role="alert">{error}</p>}
    </PromptDialog>;
}
