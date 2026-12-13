import { useLayoutEffect, useRef } from 'preact/hooks';
import { t } from './i18n';
import { WebDavSyncAlert, type WebDavSyncNotice } from './extensions/core/webdav/webdav-sync-alert';
import './session-recovery.css';

/** The workspace is already hidden and session access denied before this choice appears. */
export function LockDecision({ save, discard, cancel, notices }: {
    save(): void; discard(): void; cancel(): void; notices: readonly WebDavSyncNotice[];
}) {
    const root = useRef<HTMLElement>(null);
    useLayoutEffect(() => { root.current?.focus(); }, []);
    return <main ref={root} tabIndex={-1} class="session-recovery" aria-labelledby="lock-decision-title">
        <section class="session-recovery__panel">
            <header>
                <h1 id="lock-decision-title">{t('Save changes before locking?')}</h1>
                <p>{t('Access is suspended. Automatic saving on lock is off, and changes remain in memory.')}</p>
            </header>
            <WebDavSyncAlert notices={notices} />
            <p>{t('Save all changes, or verify your credentials to discard them or return to editing. Saved copies and recent records are kept. An unsaved new vault may be lost if you discard.')}</p>
            <div class="session-recovery__actions">
                <button type="button" class="pill pill--primary" onClick={save}>{t('Save and lock')}</button>
                <button type="button" class="pill" onClick={discard}>{t('Discard changes…')}</button>
                <button type="button" class="pill" onClick={cancel}>{t('Cancel lock')}</button>
            </div>
        </section>
    </main>;
}
