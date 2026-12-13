import { useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { authInvalid, browserAuth, cloudflareAccess, type BrowserAuth } from 'core-extensions/authentication';
import { webDavAddress } from 'comp/app/webdav-address';
import { t } from '../../i18n';
import './browser-auth.css';

const guide = 'https://github.com/gynet/keewebx/blob/master/docs/cloudflare-access.md';

export function savedAuth(path: string, config: unknown) {
    try { return browserAuth(new URL(path), config); }
    catch { return undefined; } // Never put an untrusted address in a link.
}

export function SignInLinks({ auth, retry = false }: { auth: BrowserAuth; retry?: boolean }) {
    const [opened, setOpened] = useState(false);
    return <div class="dav-session__links">
        <a class="link" href={auth.loginUrl} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(true)}>
            {t(retry ? 'Sign in again' : 'Sign in with Cloudflare')} <Icon name="external" size={14} />
        </a>
        <a class="link" href={guide} target="_blank" rel="noopener noreferrer">{t('Setup guide')} <Icon name="external" size={14} /></a>
        {opened && <p role="status">{t('Sign in on the new tab, then return here. If it didn’t open, open the sign-in link manually.')}</p>}
    </div>;
}

/** One set of fields for opening a remote vault and choosing a new save destination. */
export function useWebDavFields(initialUrl = '', initialAuth?: BrowserAuth, destination = false) {
    const [url, setUrl] = useState(initialUrl);
    const [user, setUser] = useState('');
    const [password, setPassword] = useState('');
    const [enabled, setEnabled] = useState(!!initialAuth);
    const [expanded, setExpanded] = useState(!!initialAuth);
    const [override, setOverride] = useState(initialAuth?.loginUrl ?? '');
    let addressError = '', loginError = '', defaultUrl = '';
    let auth: BrowserAuth | undefined;
    try {
        const resource = new URL(webDavAddress(url));
        if (enabled) {
            defaultUrl = resource.origin + '/';
            try {
                const loginUrl = cloudflareAccess.loginUrl(resource, override.trim() || undefined);
                auth = { type: cloudflareAccess.type, version: cloudflareAccess.version, loginUrl };
            } catch { loginError = t(authInvalid); }
        }
    } catch (error) { addressError = error instanceof Error ? error.message : 'Enter a valid WebDAV file address.'; }

    function changeAddress(value: string) {
        if (enabled && (user || password || override)) {
            let same = false;
            try { same = new URL(url).origin === new URL(value).origin; } catch { /* New or incomplete server. */ }
            if (!same) { setUser(''); setPassword(''); setOverride(''); }
        }
        setUrl(value);
    }
    const fields = <>
        <label class="field-label">
            {t(destination ? 'WebDAV address' : 'File address')}
            <input id="webdav-url" class="input" value={url} placeholder="https://cloud.example.com/vault.kdbx"
                onInput={event => changeAddress(event.currentTarget.value)} autoFocus={!destination} />
        </label>
        <label class="field-label">{t(destination ? 'WebDAV username' : 'Username')}
            <input id="webdav-user" class="input" autoComplete="off" value={user} onInput={event => setUser(event.currentTarget.value)} />
        </label>
        <label class="field-label">{t(destination ? 'WebDAV password' : 'Password')}
            <input id="webdav-pass" class="input" type="password" autoComplete="new-password"
                value={password} onInput={event => setPassword(event.currentTarget.value)} />
        </label>
        <details class="dav-session" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
            <summary>{t('Additional authentication')}{enabled && !expanded && ' · Cloudflare Access'}</summary>
            <label class="dav-session__choice">
                <input type="checkbox" checked={enabled} onInput={event => setEnabled(event.currentTarget.checked)} />
                {cloudflareAccess.name}
            </label>
            {enabled && <div class="dav-session__body">
                <p>{t('Use your browser session for this vault. Cross-site cookie restrictions can block access even after sign-in.')}</p>
                <label class="field-label">{t('Sign-in page')}
                    <input class="input" type="url" value={override} placeholder={defaultUrl || 'https://cloud.example.com/'}
                        onInput={event => setOverride(event.currentTarget.value)} autoComplete="off" />
                </label>
                {loginError && <p role="alert">{loginError}</p>}
                {auth ? <SignInLinks key={auth.loginUrl} auth={auth} /> :
                    <a class="link" href={guide} target="_blank" rel="noopener noreferrer">{t('Setup guide')} <Icon name="external" size={14} /></a>}
            </div>}
        </details>
        {url && addressError && <p role="alert">{t(addressError)}</p>}
    </>;
    return { fields, url: url.trim(), user, password, auth, valid: !addressError && !loginError };
}
