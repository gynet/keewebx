import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { authFailure, type BrowserAuth } from 'vault/extensions/core/authentication';
import { getSessionAccess } from 'comp/app/session-access';
import { saveVault } from 'comp/app/vault-files';
import { Storage } from 'storage';
import { canOpenProvider } from 'comp/app/vault-policy';
import { savedAuth, SignInLinks } from './browser-auth';
import { webDavError } from './webdav-error';
import { webDavMoveRejected, webDavWriteNeedsEtag, webDavWriteUnverified } from 'storage/webdav-errors';
import { hasPendingDrafts } from '../../../pending-drafts';
import { t } from '../../../i18n';
import './webdav-sync-alert.css';

export interface WebDavSyncNotice {
    id: string;
    name: string;
    address: string;
    copy: 'memory' | 'cached' | 'unknown';
    timedOut: boolean;
    moveRejected?: boolean;
    needsEtag?: boolean;
    unverified?: boolean;
    auth?: BrowserAuth;
    reason?: string;
}

export function webDavSyncFailed(file: FileModel): boolean {
    return file.storage === 'webdav' && file.syncRemoteError;
}

function publicAddress(path: string): string {
    try {
        const url = new URL(path);
        if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin + url.pathname;
    } catch { /* An invalid destination does not have a displayable address. */ }
    return '';
}

export function webDavSyncNotices(model: AppModel, includeTimedOut = false): WebDavSyncNotice[] {
    return model.files.filter(file => file.active && file.storage === 'webdav' &&
        (webDavSyncFailed(file) || (includeTimedOut && file.syncing))).map(file => {
        const info = model.getFileInfo(file);
        const pending = file.dirty || hasPendingDrafts(file.id);
        const cached = !!info && !info.cacheInvalid && (!model.settings.disableOfflineStorage || file.modified);
        return { id: file.id, name: file.name, address: publicAddress(file.path),
            copy: pending ? 'memory' : cached ? 'cached' : 'unknown', timedOut: !webDavSyncFailed(file),
            auth: savedAuth(file.path, file.opts?.auth),
            reason: authFailure(file.syncError) || /HTTP status 40[134]\b/.test(file.syncError ?? '') ? file.syncError ?? undefined : undefined,
            moveRejected: file.syncError?.includes(webDavMoveRejected),
            needsEtag: file.syncError?.includes(webDavWriteNeedsEtag),
            unverified: file.syncError?.includes(webDavWriteUnverified) };
    });
}

function RecoverSession({ model, id }: { model: AppModel; id: string }) {
    const pending = useRef<AbortController>(undefined);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    useLayoutEffect(() => () => pending.current?.abort(), []);
    const retry = async () => {
        const file = model.files.get(id);
        if (pending.current || !file?.active || file.syncing || !file.path || !file.opts?.auth) return;
        const { opts, path, db } = file;
        const session = getSessionAccess(model), epoch = session.epoch;
        const current = () => session.state === 'open' && session.isCurrent(epoch) && canOpenProvider('webdav') &&
            model.files.get(id) === file && file.active && file.db === db && file.path === path && file.opts === opts;
        if (!current()) return;
        const request = new AbortController();
        pending.current = request;
        setBusy(true);
        setError('');
        const off = session.subscribeInvalidation(() => request.abort());
        try {
            await Storage.webdav.testConnection(path, opts, request.signal);
            if (!request.signal.aborted && current()) {
                // The regular writer checks the revision again and merges any intervening edits.
                await saveVault(model, file, {
                    resumeWebDav: true,
                    canContinue: () => session.isCurrent(epoch) && canOpenProvider('webdav') &&
                        file.path === path && file.opts === opts
                });
            }
        } catch (failure) {
            if (!request.signal.aborted && current()) setError(webDavError(String(failure), true));
        } finally {
            off();
            pending.current = undefined;
            if (!request.signal.aborted) setBusy(false);
        }
    };
    return <>
        <button type="button" class="pill" disabled={busy || model.files.get(id)?.syncing} onClick={() => void retry()}>
            {t(busy ? 'Testing connection…' : 'Check and resume sync')}
        </button>
        {error && <p role="status">{error}</p>}
    </>;
}

export function WebDavSyncAlert({ notices, model }: { notices: readonly WebDavSyncNotice[]; model?: AppModel }) {
    if (!notices.length) return null;
    const title = t(notices.every(notice => notice.timedOut) ? 'WebDAV sync timed out' : 'Could not sync with WebDAV');
    return <section class="webdav-sync-alert" role="alert" aria-label={title}>
        <strong>{title}</strong>
        <ul>
            {notices.map(notice => <li key={notice.id}>
                <span class="webdav-sync-alert__vault">{notice.name}</span>
                {notice.address && <code dir="ltr">{notice.address}</code>}
                {notice.reason && <p>{webDavError(notice.reason, !!notice.auth)}</p>}
                {notice.auth && notice.reason && <>
                    <SignInLinks auth={notice.auth} retry />
                    {model && <RecoverSession model={model} id={notice.id} />}
                </>}
                {notice.moveRejected && <p>{t('The server rejected the conditional move while the vault version was unchanged. Check support for conditional WebDAV moves before retrying.')}</p>}
                {notice.needsEtag && <p>{t('Expose a strong ETag from WebDAV. For cross-origin access, add ETag to Access-Control-Expose-Headers.')}</p>}
                {notice.unverified && <p>{t('WebDAV returned a different copy after saving. Check the remote file before retrying.')}</p>}
                <p>{notice.copy === 'memory'
                    ? t('The latest changes are only in this tab. Keep it open until you save or back up the vault.')
                    : notice.copy === 'cached'
                        ? t('The current vault is saved in this browser as an encrypted copy.')
                        : t('A current copy in this browser could not be confirmed.')}</p>
            </li>)}
        </ul>
        <p>{t('Check the WebDAV address, sign-in, and network connection. If sync is still unavailable, use Download KDBX in Database settings to make an encrypted backup.')}</p>
    </section>;
}
