import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { webDavMoveRejected, webDavWriteNeedsEtag, webDavWriteUnverified } from 'storage/webdav-errors';
import { hasPendingDrafts } from '../../pending-drafts';
import { t } from '../../i18n';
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
            moveRejected: file.syncError?.includes(webDavMoveRejected),
            needsEtag: file.syncError?.includes(webDavWriteNeedsEtag),
            unverified: file.syncError?.includes(webDavWriteUnverified) };
    });
}

export function WebDavSyncAlert({ notices }: { notices: readonly WebDavSyncNotice[] }) {
    if (!notices.length) return null;
    const title = t(notices.every(notice => notice.timedOut) ? 'WebDAV sync timed out' : 'Could not sync with WebDAV');
    return <section class="webdav-sync-alert" role="alert" aria-label={title}>
        <strong>{title}</strong>
        <ul>
            {notices.map(notice => <li key={notice.id}>
                <span class="webdav-sync-alert__vault">{notice.name}</span>
                {notice.address && <code dir="ltr">{notice.address}</code>}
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
