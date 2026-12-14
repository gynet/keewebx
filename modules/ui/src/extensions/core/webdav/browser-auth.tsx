import { useId, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { authInvalid, browserAuth, browserSession, type BrowserAuth } from 'vault/extensions/core/authentication';
import { webDavAddress } from 'comp/app/webdav-address';
import { t } from '../../../i18n';
import './browser-auth.css';

const guide = 'https://github.com/gynet/keewebx/blob/master/docs/webdav-browser-sign-in.md';

export function savedAuth(path: string, config: unknown) {
    try { return browserAuth(new URL(path), config); }
    catch { return undefined; } // Never put an untrusted address in a link.
}

export function SignInLinks({ auth, retry = false }: { auth: BrowserAuth; retry?: boolean }) {
    const [opened, setOpened] = useState(false);
    return <div class="dav-session__links">
        <a class={retry ? 'link' : 'pill pill--tinted'} href={auth.loginUrl} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(true)}>
            {!retry && <Icon name="user-lock" size={17} />}
            {t(retry ? 'Sign in again' : 'Open sign-in page')} <Icon name="external" size={14} />
        </a>
        <a class="link" href={guide} target="_blank" rel="noopener noreferrer">{t('Setup guide')} <Icon name="external" size={14} /></a>
        {opened && <p role="status">{t('Sign in on the new tab, then return here. If it didn’t open, open the sign-in link manually.')}</p>}
    </div>;
}

/** One set of fields for opening a remote vault and choosing a new save destination. */
export function useWebDavFields(initialUrl = '', initialAuth?: BrowserAuth, destination = false) {
    const hint = useId();
    const [url, setUrl] = useState(initialUrl);
    const [user, setUser] = useState('');
    const [password, setPassword] = useState('');
    const [enabled, setEnabled] = useState(!!initialAuth);
    const [override, setOverride] = useState(initialAuth?.loginUrl);
    let addressError = '', loginError = '', defaultUrl = '';
    let auth: BrowserAuth | undefined;
    try {
        const resource = new URL(webDavAddress(url));
        if (enabled) {
            defaultUrl = resource.origin + '/';
            try {
                const loginUrl = browserSession.loginUrl(resource, override?.trim() || undefined);
                auth = { type: browserSession.type, version: browserSession.version, loginUrl };
            } catch { loginError = t(authInvalid); }
        }
    } catch (error) { addressError = error instanceof Error ? error.message : 'Enter a valid WebDAV file address.'; }

    function changeAddress(value: string) {
        if (override !== undefined || (enabled && (user || password))) {
            let same = false;
            try { same = new URL(url).origin === new URL(value).origin; } catch { /* New or incomplete server. */ }
            if (!same) { setUser(''); setPassword(''); setOverride(undefined); }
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
        <div class="dav-session">
            <label class="dav-session__choice">
                <input type="checkbox" autoComplete="off" aria-describedby={hint} checked={enabled} onInput={event => setEnabled(event.currentTarget.checked)} />
                {t('Also sign in through your browser')}
            </label>
            <div class="dav-session__body">
                <p id={hint}>{t('Leave this off unless your server requires a separate sign-in page.')}</p>
                {enabled && <>
                    <label class="field-label">{t('Sign-in URL')}
                        <input class="input" type="url" value={override ?? defaultUrl} placeholder={defaultUrl || 'https://cloud.example.com/'}
                            onInput={event => setOverride(event.currentTarget.value)} autoComplete="off" />
                    </label>
                    {loginError && <p role="alert">{loginError}</p>}
                    {auth ? <SignInLinks key={auth.loginUrl} auth={auth} /> :
                        <a class="link" href={guide} target="_blank" rel="noopener noreferrer">{t('Setup guide')} <Icon name="external" size={14} /></a>}
                </>}
            </div>
        </div>
        {url && addressError && <p role="alert">{t(addressError)}</p>}
    </>;
    return { fields, url: url.trim(), user, password, auth, valid: !addressError && !loginError };
}
