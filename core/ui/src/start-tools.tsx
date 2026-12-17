import { Icon } from 'ui-kit/mark';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { getSessionAccess } from 'comp/app/session-access';
import { VaultApi } from 'comp/app/vault-api';
import { PasswordGeneratorPanel } from './password-generator';
import { PromptDialog } from './prompt-dialog';
import { t } from './i18n';
import { commandKey, editingText } from './keyboard';
import { shortcutKeys } from './keyboard-shortcuts';

export function StartTools({ model, beforeOpen, disabled, onSettings, onExtensions }: {
    model: AppModel; beforeOpen(): void; disabled: boolean; onSettings?(): void; onExtensions?(trigger: HTMLButtonElement): void;
}) {
    const root = useRef<HTMLDivElement>(null);
    const [generating, setGenerating] = useState(false);
    const [message, setMessage] = useState('');
    const access = getSessionAccess(model);
    const generate = () => {
        if (disabled || access.state !== 'open' || model.files.hasOpenFiles()
            || !model.settings.canOpenGenerator) return;
        beforeOpen(); setMessage(''); setGenerating(true);
    };
    useLayoutEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat || disabled
                || !commandKey(event) || event.shiftKey || event.altKey || editingText(event.target)
                || access.state !== 'open' || model.files.hasOpenFiles() || document.querySelector('dialog[open]')
                || !root.current?.closest('.start')?.getClientRects().length || root.current.closest('[hidden], [inert]')) return;
            if (event.key.toLowerCase() === shortcutKeys.generator && model.settings.canOpenGenerator) {
                event.preventDefault(); generate();
            } else if (event.key === shortcutKeys.settings && onSettings && model.settings.canOpenSettings) {
                event.preventDefault(); beforeOpen(); onSettings();
            }
        };
        window.addEventListener('keydown', keydown);
        return () => window.removeEventListener('keydown', keydown);
    });
    const copy = async (password: string) => {
        const epoch = access.epoch;
        try {
            access.assertOpen(epoch);
            if (!model.settings.canOpenGenerator || model.files.hasOpenFiles()) return;
            await navigator.clipboard.writeText(password);
            VaultApi.copied({ text: password, password: false, sessionEpoch: epoch });
            access.assertOpen(epoch); setMessage(t('Copied'));
        } catch { setMessage(t('Could not copy. Reveal the password and copy it manually.')); }
    };
    return <div ref={root} class="start__utilities">
        {model.settings.canOpenGenerator &&
            <button type="button" disabled={disabled} onClick={generate} aria-label={t('Password generator')} title={t('Password generator')}>
                <Icon name="key" size={20} /><span>{t('Generator')}</span>
            </button>}
        {onExtensions && model.settings.canOpenSettings &&
            <button type="button" id="open-extensions" disabled={disabled} onClick={event => onExtensions(event.currentTarget)}
                aria-label={t('Extensions')} title={t('Extensions')}>
                <Icon name="puzzle-piece" size={20} /><span>{t('Extensions')}</span>
            </button>}
        {onSettings && model.settings.canOpenSettings &&
            <button type="button" disabled={disabled} onClick={() => {
                if (model.settings.canOpenSettings) { beforeOpen(); onSettings(); }
            }} aria-label={t('Settings')} title={t('Settings')}>
                <Icon name="gear" size={20} /><span>{t('Settings')}</span>
            </button>}
        {generating && model.settings.canOpenGenerator && <PromptDialog title={t('Generate password')} icon="key" focusHeading closeLabel={t('Close generator')} cancel={() => setGenerating(false)}>
            <PasswordGeneratorPanel inDialog actionLabel={t('Copy password')} onUse={password => void copy(password)} onClose={() => setGenerating(false)} />
            {message && <p role="status">{message}</p>}
        </PromptDialog>}
    </div>;
}
