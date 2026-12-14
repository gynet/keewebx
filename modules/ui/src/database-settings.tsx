import { Storage } from 'storage';
import { linkedFileStorage } from 'storage/linked-local-file';
import { vaultDisplayName } from './vault-location';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { applyDatabaseSettings, readDatabaseSettings } from 'comp/app/database-settings';
import { exportVault, saveVault } from 'comp/app/vault-files';
import { getSessionAccess } from 'comp/app/session-access';
import { DatabaseSettingsFields } from './database-settings-fields';
import { DatabaseCredentialsEditor } from './database-credentials';
import { runCredentialOperation } from './credential-operations';
import { hasPendingDrafts, savePendingDrafts, usePendingDraft } from './pending-drafts';
import { t } from './i18n';
import { PlaintextExport } from './plaintext-export';
import { DatabasePasskey } from './database-passkey';
import { WebDavSaveAs } from './extensions/core/webdav/webdav-save-as';
import { RegisteredStorageSettings } from './storage-extensions';
import { DatabaseBackup } from './database-backup';
import { DatabaseDetails } from './database-details';
import { confirmDatabasePassword } from './confirm-database-password';

export function DatabaseSettingsEditor({ model, file, onCancel, onClose }: { model: AppModel; file: FileModel; onCancel: () => void; onClose?: () => void }) {
    const name = vaultDisplayName(model, file);
    const [draft, setDraft] = useState(() => readDatabaseSettings(file));
    const [baseline, setBaseline] = useState(() => JSON.stringify(draft));
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    const [credentialBusy, setCredentialBusy] = useState(false);
    const credentialDraft = useRef(false);
    const form = useRef<HTMLFormElement>(null);
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const available = () => mounted.current && model.files.get(file.id) === file && file.active &&
        !(file as unknown as { readOnly?: boolean }).readOnly;
    const reset = () => {
        const current = readDatabaseSettings(file);
        setDraft(current); setBaseline(JSON.stringify(current)); setMessage('');
    };
    const apply = () => {
        try {
            if (!available()) throw new Error('The vault is no longer available for this change.');
            if (!form.current?.checkValidity()) throw new Error('Please correct the invalid settings.');
            if (JSON.stringify(readDatabaseSettings(file)) !== baseline) {
                throw new Error('This database changed while you were editing. Cancel to reload its settings before editing again.');
            }
            applyDatabaseSettings(file, draft);
            const saved = readDatabaseSettings(file);
            setDraft(saved); setBaseline(JSON.stringify(saved));
            return true;
        } catch (error) { setMessage((error as Error).message); return false; }
    };
    usePendingDraft(JSON.stringify(draft) !== baseline, apply, reset, 'database', file.id);
    const download = async () => {
        if (busy || credentialBusy || !model.settings.canSaveTo) return;
        const readable = () => mounted.current && model.files.get(file.id) === file && file.active && getSessionAccess(model).state === 'open';
        if (!readable()) return;
        if (!available() && hasPendingDrafts(file.id)) {
            setMessage(t('Cancel read-only drafts before downloading the saved database.')); return;
        }
        if (credentialDraft.current) {
            setMessage(t('Apply or discard credential edits before downloading.')); return;
        }
        // Validate before taking the snapshot; a download must include visible edits.
        if (!form.current?.reportValidity()) {
            setMessage(t('Resolve invalid settings before downloading.'));
            return;
        }
        if (!confirmDatabasePassword(model, file, readable)) return;
        try { savePendingDrafts(file.id); }
        catch { setMessage(t('Resolve invalid or conflicting edits before downloading.')); return; }
        setBusy(true); setMessage('');
        try {
            const access = getSessionAccess(model);
            const epoch = access.epoch;
            access.assertOpen(epoch);
            const db = file.db;
            const data = await exportVault(file);
            access.assertOpen(epoch);
            if (!model.settings.canSaveTo) throw new Error('Export is disabled by the host.');
            if (!file.storage && db === file.db) Storage[linkedFileStorage].rememberRevision(db, data, 'downloaded');
            const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = `${file.name.replace(/\.kdbx$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'vault'}.kdbx`;
            document.body.appendChild(link);
            try { link.click(); }
            finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); }
            setMessage(t('Encrypted download started. This does not confirm remote synchronization.'));
        } catch {
            setMessage(t('Could not export the database. Keep the vault open and retry.'));
        } finally { setBusy(false); }
    };
    return <><form ref={form} class="database-settings cardlist" data-vault-id={file.id} aria-label={t('Database settings: {}', name)}
        onSubmit={async (event) => {
            event.preventDefault();
            if (busy || credentialBusy) return;
            if (!available() || getSessionAccess(model).state !== 'open') return;
            if (credentialDraft.current) {
                setMessage(t('Apply or discard credential edits before saving.')); return;
            }
            if (!confirmDatabasePassword(model, file, available) || !apply()) return;
            setBusy(true); setMessage('');
            try {
                await saveVault(model, file);
                setMessage(file.modified || file.dirty
                    ? t('Changes are still pending. Keep the vault open and retry saving.')
                    : file.storage ? t('Database settings saved.')
                        : t('Saved in browser storage. Download KDBX to update your external copy.'));
            }
            catch { setMessage(t('Changes are pending. Keep the vault open and retry saving.')); }
            finally { setBusy(false); }
        }}>
        <h3 style={{ overflowWrap: 'anywhere' }}>{name}</h3>
        <DatabaseDetails model={model} file={file} />
        <fieldset disabled={busy || credentialBusy}>
            <DatabaseCredentialsEditor file={file} onBusyChange={setCredentialBusy}
                onDraftChange={(dirty) => { credentialDraft.current = dirty; }}
                canApply={available}
                canDownload={() => available() && getSessionAccess(model).state === 'open'}
                runOperation={(operation) => runCredentialOperation(model, file, () => mounted.current, operation)} />
            <DatabaseSettingsFields value={draft} onChange={setDraft} />
            <div class="database-settings__actions">
                <button type="submit" class="pill pill--primary" disabled={file.syncing}>{t('Save database settings')}</button>
                <button hidden={!model.settings.canSaveTo} type="button" class="pill" onClick={download}>{t('Download KDBX')}</button>
                {onClose && <button type="button" class="pill" onClick={onClose}>{t('Close vault')}</button>}
                <button type="button" class="pill" onClick={onCancel}>{t('Cancel')}</button>
            </div>
        </fieldset>
        <PlaintextExport model={model} file={file} disabled={busy || credentialBusy} />
        <DatabasePasskey key={file.id} model={model} file={file} />
        {message && <p role="status">{message}</p>}
    </form><DatabaseBackup key={file.id} model={model} file={file} disabled={busy || credentialBusy} />
        <WebDavSaveAs model={model} file={file} /><RegisteredStorageSettings model={model} file={file} /></>;
}
