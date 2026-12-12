import { useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { ThemePack } from 'extension-contract/theme-pack';
import { t } from '../../i18n';
import { ThemePreview } from './theme-preview';

export function ThemePackDetails({ pack, publisher, withdrawn, defaultPair, activePair, paused, incoming, update, onCancel, onInstall, onApply, onDisable, onRemove }: {
    pack: ThemePack;
    publisher?: string;
    withdrawn?: boolean;
    defaultPair?: string;
    activePair?: string;
    paused: boolean;
    incoming: boolean;
    update: boolean;
    onCancel(): void;
    onInstall(pairId?: string): void;
    onApply(pairId: string): void;
    onDisable(): void;
    onRemove(): void;
}) {
    const [pairId, setPairId] = useState(defaultPair);
    const pair = pack.contributes.find(theme => theme.id === pairId) ?? pack.contributes[0];
    return <>
        <div class="extensions__detail-heading">
            <div class="extensions__detail-icon"><Icon name="sun" size={23} /></div>
            <div>
                <h2 id="theme-pack-heading">{pack.name}</h2>
                <p class="muted">{pack.author} · {pack.version}</p>
            </div>
            <span class="extension-label">{t(publisher ? 'Verified directory' : 'Local file')}</span>
        </div>
        {pack.contributes.length > 1 && <label class="theme-preview__picker">{t('Palette')}
            <select class="plain-select" value={pair.id} onChange={event => setPairId(event.currentTarget.value)}>
                {pack.contributes.map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}
            </select>
        </label>}
        <ThemePreview pair={pair} />
        <dl class="extensions__metadata">
            <div><dt>{t('Permissions')}</dt><dd>{t('Workspace colors')}</dd></div>
            {publisher && <div><dt>{t('Publisher')}</dt><dd>{publisher}</dd></div>}
            <div><dt>{t('License')}</dt><dd>{pack.license}</dd></div>
        </dl>
        {withdrawn && <p role="status" class="extension-error">{t('This theme was withdrawn from the directory.')}</p>}
        <div class="extensions__actions">
            {incoming ? <>
                {!paused && !withdrawn && <button type="button" class="pill pill--primary" onClick={() => onInstall(pair.id)}>
                    {update ? t('Update and apply') : t('Install and apply')}
                </button>}
                {!withdrawn && <button type="button" class={'pill' + (paused ? ' pill--primary' : '')} onClick={() => onInstall()}>
                    {update ? t('Install update') : t('Install theme')}
                </button>}
                <button type="button" class="pill" onClick={onCancel}>{t('Cancel')}</button>
            </> : <>
                {!withdrawn && (activePair === pair.id
                    ? <button type="button" class="pill" onClick={onDisable}>{t('Use built-in theme')}</button>
                    : <button type="button" class="pill pill--primary" disabled={paused} onClick={() => onApply(pair.id)}>{t('Apply theme')}</button>)}
                <button type="button" class="pill pill--danger" onClick={onRemove}>{t('Remove')}</button>
            </>}
        </div>
    </>;
}
