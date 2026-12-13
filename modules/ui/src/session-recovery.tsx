import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from './i18n';
import { WebDavSyncAlert, type WebDavSyncNotice } from './extensions/core/webdav/webdav-sync-alert';
import './session-recovery.css';

export interface RecoveryVault { id: string; name: string; }

/** This surface protects access while unsaved models and editor drafts remain in memory. */
export function SessionRecovery({ files, ready, preparing, error, reason, notices, verify, resume, retry, discard = false, cancelDiscard }: {
    files: RecoveryVault[];
    ready: boolean;
    preparing: boolean;
    error: string;
    reason?: string;
    notices: readonly WebDavSyncNotice[];
    verify: (id: string, password: string, keyFile?: ArrayBuffer) => Promise<void>;
    resume: () => void;
    retry: () => void;
    discard?: boolean;
    cancelDiscard?: () => void;
}) {
    const root = useRef<HTMLElement>(null);
    const returnButton = useRef<HTMLButtonElement>(null);
    const [verified, setVerified] = useState<string[]>([]);
    const allVerified = !!files.length && files.every(file => verified.includes(file.id));
    useLayoutEffect(() => { root.current?.focus(); }, [ready]);
    useLayoutEffect(() => {
        if (!verified.length) return;
        const nextPassword = root.current?.querySelector<HTMLInputElement>('input[type="password"]');
        (nextPassword ?? returnButton.current)?.focus();
    }, [verified]);
    return <main ref={root} tabIndex={-1} class="session-recovery" aria-labelledby="recovery-title" aria-describedby="recovery-description">
        <section class="session-recovery__panel">
            <header>
                <h1 id="recovery-title">{t(ready ? discard ? 'Verify to discard unsaved changes' : 'Verify to recover editing' : 'Securing your vaults')}</h1>
                <p id="recovery-description">{t('Keep this tab open to preserve any unsaved changes.')}</p>
            </header>
            <WebDavSyncAlert notices={notices} />
            {reason && <p role="status">{reason}</p>}
            {ready && !error && files.length > 0 && <p>{discard
                ? t('After verifying every vault, confirm discarding changes still in memory. Saved copies and recent records are kept. An unsaved new vault may be lost.')
                : t('Verify each vault to return to editing. Use its current password and key file if required.')}</p>}
            {error && <p role="alert" class="error">{error}</p>}
            {ready && !files.length && <button class="pill" type="button" onClick={retry}>{t('Retry verification setup')}</button>}
            {!ready && <p role="status">{t(preparing ? 'Preparing verification to recover your changes…' : 'Waiting for saving and sync to finish…')}</p>}
            {ready && files.map((file, index) => <RecoveryForm key={file.id} file={{ ...file, name: files.filter(item => item.name === file.name).length > 1
                ? t('{} (vault {})', file.name, String(index + 1)) : file.name }}
                verified={verified.includes(file.id)} verify={verify}
                onVerified={() => setVerified((current) => [...current, file.id])} />)}
            {ready && (!!files.length || discard) && <footer class="session-recovery__actions">
                {!!files.length && <button ref={returnButton} type="button" class={allVerified ? 'pill pill--primary' : 'pill'}
                    disabled={!allVerified} onClick={resume}>
                    {t(discard ? 'Discard changes and lock' : 'Return to unsaved changes')}
                </button>}
                {discard && cancelDiscard && <button type="button" class="pill" onClick={cancelDiscard}>{t('Keep changes')}</button>}
            </footer>}
        </section>
    </main>;
}

function RecoveryForm({ file, verified, verify, onVerified }: {
    file: RecoveryVault;
    verified: boolean;
    verify: (id: string, password: string, keyFile?: ArrayBuffer) => Promise<void>;
    onVerified: () => void;
}) {
    const [password, setPassword] = useState('');
    const [keyFile, setKeyFile] = useState<File>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef<HTMLInputElement>(null);
    const passwordInput = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        if (!busy && error) passwordInput.current?.focus();
    }, [busy, error]);
    return <form class="session-recovery__vault" aria-label={t('Verify database: {}', file.name)} onSubmit={async (event) => {
        event.preventDefault();
        if (busy || verified) return;
        setBusy(true); setError('');
        let data: ArrayBuffer | undefined;
        try {
            data = await keyFile?.arrayBuffer();
            await verify(file.id, password, data);
            setPassword(''); setKeyFile(undefined);
            if (input.current) input.current.value = '';
            onVerified();
        } catch {
            setError(t('Verification failed. Use the current password and key file for this database.'));
        } finally {
            if (data) new Uint8Array(data).fill(0);
            setBusy(false);
        }
    }}>
        <h2>{file.name}</h2>
        {verified ? <p role="status">{t('Verified')}</p> : <fieldset disabled={busy}>
            <label class="vault-form__field">{t('Master password')}
                <input ref={passwordInput} type="password" class="input" autoComplete="current-password" value={password}
                    onInput={(event) => setPassword(event.currentTarget.value)} />
            </label>
            <label class="vault-form__field">{t('Key file')}
                <input ref={input} type="file" class="session-recovery__key-file"
                    onChange={(event) => setKeyFile(event.currentTarget.files?.[0])} />
            </label>
            {keyFile && <button type="button" class="pill" onClick={() => {
                setKeyFile(undefined); if (input.current) input.current.value = '';
            }}>{t('Remove key file')}</button>}
            <button type="submit" class="pill pill--primary">{t(busy ? 'Verifying…' : 'Verify')}</button>
        </fieldset>}
        {error && <p role="alert" class="error">{error}</p>}
    </form>;
}
