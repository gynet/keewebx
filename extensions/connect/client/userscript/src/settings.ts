import { BETA_ORIGIN, OFFICIAL_ORIGIN } from '../../../../../core/ui-kit/src/connect/app-server';
import { watchManagerStorage } from './manager-events';

export const DEFAULT_ENDPOINT = OFFICIAL_ORIGIN + '/app';
export const WINDOW_NAME = 'KeeWebXUserscriptConnect';
declare const GM: { getValue(key: string): Promise<any>; setValue(key: string, value: any): Promise<void> };
const KEY = 'keewebx-userscript-connect-settings-v1';
export function endpoint(value: string): URL {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Enter a valid HTTPS address for KeeWebX.');
    url.hash = '';
    return url;
}
// Recognizing an official App only makes the authorization controls available.
// A visit must never retarget login sites or trust another deployment's grant.
export function resolveAppEndpoint(page: URL, saved: URL): URL | undefined {
    if (page.protocol !== 'https:' || page.username || page.password) return;
    const path = page.pathname.replace(/\/$/, '');
    const appPath = path === '/app' || page.pathname === '/next.html' || page.pathname === '/index.html';
    if (page.origin === saved.origin && (path === saved.pathname.replace(/\/$/, '') ||
        (saved.pathname === '/app' && appPath))) return saved;
    if (appPath && (page.origin === OFFICIAL_ORIGIN || page.origin === BETA_ORIGIN)) {
        return new URL('/app', page.origin);
    }
}

export function watchEndpoint(changed: () => void): () => void {
    return watchManagerStorage([KEY], changed);
}

export async function loadEndpoint(): Promise<URL> {
    const stored = await GM.getValue(KEY);
    return endpoint(typeof stored?.endpoint === 'string' ? stored.endpoint : DEFAULT_ENDPOINT);
}
export async function saveEndpoint(value: string): Promise<URL> {
    const url = endpoint(value);
    await GM.setValue(KEY, { endpoint: url.href });
    return url;
}

/** Call synchronously in a trusted tap. Navigate only a newly created blank window. */
export function findOrOpenApp(url: URL, known?: Window): Window {
    if (known && !known.closed) { known.focus(); return known; }
    // Different websites must never inherit another website's helper/opener.
    const target = window.open('', `${WINDOW_NAME}:${location.origin}`);
    if (!target) throw new Error('Safari blocked the window. Allow pop-ups and try again.');
    try {
        if (target.location.href === 'about:blank') {
            const setup = new URL('connect.html', url);
            setup.searchParams.set('kwx-connect-relay', '1');
            target.location.href = setup.href;
        }
    } catch {
        // Cross-origin access failing means an existing named app was found.
        // Preserve that document and its in-memory unlock state.
    }
    target.focus();
    return target;
}
