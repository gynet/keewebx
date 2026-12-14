import { t } from '../../../i18n';
import { authChallenge, authDenied, authInvalid } from 'vault/extensions/core/authentication';

/** Browsers intentionally cannot distinguish CORS, TLS and network failures. */
export function webDavError(message: string, protectedServer = false): string {
    if (message.includes(authInvalid)) return t(authInvalid);
    if (message.includes(authChallenge)) return t('The server returned a sign-in page. Sign in through your browser and try again.');
    if (message.includes(authDenied)) return t('Access denied. Sign in again, then check file permissions and cross-site cookies.');
    if (/HTTP status 401\b/i.test(message)) return t('WebDAV sign-in failed. Check your username and password, then edit the connection and retry.');
    if (/HTTP status 403\b/i.test(message)) return t('The WebDAV server denied access. Check this account’s permission for the file.');
    if (/HTTP status 404\b|Not found/i.test(message)) return t('The WebDAV file was not found. Check its address and edit the connection to retry.');
    if (/HTTP status 5\d\d\b/i.test(message)) return t('The WebDAV server is unavailable. Retry later; your cached copies are retained.');
    if (/FileCorrupt|InvalidSig|InvalidVersion|Unsupported|RangeError/i.test(message)) return t('This WebDAV file is not a supported or readable KDBX database. Check the file address or choose another file.');
    if (protectedServer) return t('Could not connect with browser sign-in enabled. If you only use a WebDAV username and password, turn off “Also sign in through your browser”. Otherwise, check your sign-in, CORS and cross-site cookies.');
    return t('Could not reach or read the WebDAV file. Check the network, HTTPS certificate and server CORS settings, then retry or edit the connection. Your cached copies are retained.');
}
