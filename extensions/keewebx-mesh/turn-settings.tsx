import { useCallback, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { turnExpiry, type TurnGrant, type TurnInput, type TurnKind } from '@keewebx/p2p/transport';
import type { SessionAccess } from 'comp/app/session-access';
import { currentLocale, t } from 'app/i18n';
import { EncryptionHelp } from './encryption-help';
import { useConnectionStatus } from './network-diagnostics';

interface TurnControls {
    grant: Pick<TurnGrant, 'kind' | 'signal' | 'expiresAt'> | undefined;
    session: Pick<SessionAccess, 'subscribeInvalidation'>;
    allow(input: TurnInput): void;
    stop(): void;
}

export function ConnectionStatus({ grant, stop }: Pick<TurnControls, 'grant' | 'stop'>) {
    const { path, status } = useConnectionStatus();
    if (!grant) return status.route === 'idle' ? null : <small role="status">{path}</small>;
    const expiry = new Date(grant.expiresAt).toLocaleString(currentLocale());
    return <div class="device-sync__turn-status">
        <small role="status">
            <strong>{path}</strong>
            {t('Custom TURN allowed until {}', expiry)}
        </small>
        <button type="button" class="link" onClick={stop}>{t('Stop TURN')}</button>
    </div>;
}

interface DraftProps extends Pick<TurnControls, 'session' | 'allow'> {
    kind: TurnKind;
    signal?: AbortSignal;
    dismiss(): void;
}

function wipe(fields: (HTMLInputElement | null)[]) {
    for (const field of fields) if (field) field.value = '';
}

// Keep the address and credentials in the inputs only, separate from saved discovery settings.
function TurnFields({ session, signal, kind, allow, dismiss }: DraftProps) {
    const url = useRef<HTMLInputElement>(null);
    const username = useRef<HTMLInputElement>(null);
    const password = useRef<HTMLInputElement>(null);
    const [error, setError] = useState(false);
    const [expiry, setExpiry] = useState<number>();
    const id = useId();
    useLayoutEffect(() => {
        // Capture the elements before unmount detaches the refs.
        const fields = [url.current, username.current, password.current];
        const clear = () => { wipe(fields); dismiss(); };
        const unsubscribe = session.subscribeInvalidation(clear);
        window.addEventListener('pagehide', clear);
        signal?.addEventListener('abort', clear);
        return () => {
            wipe(fields);
            unsubscribe();
            window.removeEventListener('pagehide', clear);
            signal?.removeEventListener('abort', clear);
        };
    }, [session, signal, dismiss]);
    function apply() {
        const address = url.current, user = username.current, secret = password.current;
        if (!address || !user || !secret) return;
        try {
            allow({ kind, url: address.value.trim(), username: user.value.trim(), credential: secret.value.trim() });
        } catch {
            setError(true);
            address.focus();
            return;
        } finally {
            wipe([address, user, secret]);
            setExpiry(undefined);
        }
        dismiss();
    }
    return <div class="device-sync__turn-fields" onInput={() => setError(false)}>
        <small class="device-sync__turn-notice" id={id}>
            <EncryptionHelp />
            {t('The operator can see IP addresses, connection times and traffic volume. It cannot read your vault.')}
            <strong>{kind === 'third-party'
                ? t('Traffic counts toward your TURN provider’s quota. Charges may apply.')
                : t('You cover the bandwidth costs for your TURN server.')}</strong>
        </small>
        <small>{t('Choose the same TURN type and URL on both devices. You specify the type. KeeWebX cannot verify the operator.')}</small>
        <label>{t('TURN URL')}
            <input ref={url} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellcheck={false}
                aria-describedby={id + '-url'} required />
        </label>
        <small class="muted" id={id + '-url'}>{t('TLS example')} · <code>turns:turn.example.com:443?transport=tcp</code></small>
        <label>{t('TURN username')}
            <input ref={username} type="text" autoComplete="off" autoCapitalize="none" spellcheck={false}
                onInput={e => setExpiry(turnExpiry(e.currentTarget.value.trim()))}
                aria-describedby={id + '-expiry'} required />
        </label>
        <small class="muted" id={id + '-expiry'}>
            {expiry ? t('Expires {}', new Date(expiry).toLocaleString(currentLocale())) :
                t('Use a coturn expiry time in Unix seconds, optionally followed by :id. It must expire within 24 hours.')}
        </small>
        <label>{t('Temporary TURN password')}
            <input ref={password} type="password" autoComplete="new-password" aria-describedby={id + '-secret'} required />
        </label>
        <small class="muted" id={id + '-secret'}>{t('Use the generated password. Never enter your master password or the server’s shared secret.')}</small>
        <small id={id + '-scope'}>{t('This applies to all device connections in this tab. KeeWebX does not save the TURN URL or credentials.')}</small>
        <small>{t('Stopping TURN only stops this tab. Copied credentials can still work until the server revokes them or they expire.')}</small>
        {signal && <small>{t('Your current permission stays active until you apply changes, stop TURN or it expires.')}</small>}
        <button type="button" class="pill pill--primary" aria-describedby={id + ' ' + id + '-scope'} onClick={apply}>
            {t('Apply and allow TURN in this tab')}
        </button>
        {error && <small role="alert">{t('Check the TURN URL, expiry and temporary password. Re-enter all three values.')}</small>}
    </div>;
}

export function TurnSettings({ grant, session, allow, stop }: TurnControls) {
    const name = useId();
    const [draft, setDraft] = useState<TurnKind>();
    const custom = !!draft || !!grant;
    const dismiss = useCallback(() => setDraft(undefined), []);
    function direct() {
        dismiss();
        if (grant) stop();
    }
    return <fieldset class="device-sync__turn">
        <legend>{t('Connection mode for this tab')}</legend>
        <div class="device-sync__turn-options">
            <label><input type="radio" name={name} value="direct" autoComplete="off" checked={!custom}
                onChange={direct} />{t('Direct only')}</label>
            <label><input type="radio" name={name} value="custom" autoComplete="off" checked={custom}
                onChange={() => setDraft('self-hosted')} />{t('Custom TURN')}</label>
        </div>
        {draft ? <>
            <label>{t('TURN provider')}
                <select value={draft} onChange={e => setDraft(e.currentTarget.value === 'self-hosted' ? 'self-hosted' : 'third-party')}>
                    <option value="self-hosted">{t('Self-hosted')}</option>
                    <option value="third-party">{t('Third-party provider')}</option>
                </select>
            </label>
            <TurnFields key={draft} session={session} signal={grant?.signal} kind={draft} allow={allow} dismiss={dismiss} />
        </> : grant && <button type="button" class="link" onClick={() => { if (grant.kind !== 'keewebx') setDraft(grant.kind); }}>{t('Change TURN settings')}</button>}
    </fieldset>;
}
