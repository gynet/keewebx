import { normalizeDeviceName } from '@keewebx/p2p/session';
import { storageKey } from 'comp/settings/storage-namespace';

const key = storageKey('deviceSync.localName.v1');

export function browserKind(): 'desktop' | 'mobile' {
    const browser = globalThis.navigator;
    const mobile = browser && (/Android|iPhone|iPad|Mobile/i.test(browser.userAgent) ||
        (browser.platform === 'MacIntel' && browser.maxTouchPoints > 1));
    return mobile ? 'mobile' : 'desktop';
}

// Only a name chosen in this browser is persisted. The editor can show a
// localized placeholder without turning the default into a permanent name.
export function storedName(): string {
    try {
        const value = localStorage.getItem(key);
        return value ? normalizeDeviceName(value) : '';
    } catch { return ''; }
}

function defaultName() {
    return browserKind() === 'mobile' ? 'Mobile browser' : 'Desktop browser';
}

export function selfName(fallback?: string): string {
    return storedName() || fallback || defaultName();
}

export function saveSelfName(value: string): string {
    const next = /^\p{Zs}*$/u.test(value) ? '' : normalizeDeviceName(value);
    const previous = localStorage.getItem(key);
    if (next && next !== previous) localStorage.setItem(key, next);
    else if (!next && previous !== null) localStorage.removeItem(key);
    return next || defaultName();
}
