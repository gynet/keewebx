import { useState } from 'preact/hooks';
import type { ThemePair } from 'extension-contract/theme-pack';
import { Icon } from 'ui-kit/mark';
import { t } from '../../../i18n';
import { communityThemeStyle } from './theme-runtime';

export function ThemePreview({ pair }: { pair: ThemePair }) {
    const [mode, setMode] = useState<'light' | 'dark'>(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    return <div class="theme-preview">
        <div class="theme-preview__header">
            <span>{t('Preview')}</span>
            <div class="extension-segments" aria-label={t('Preview appearance')} role="group">
                <button type="button" aria-pressed={mode === 'light'} onClick={() => setMode('light')}>{t('Light')}</button>
                <button type="button" aria-pressed={mode === 'dark'} onClick={() => setMode('dark')}>{t('Dark')}</button>
            </div>
        </div>
        <div class="theme-preview__sample" style={communityThemeStyle(pair, mode)} aria-label={t('Example vault')} role="region">
            <div class="theme-preview__side">
                <Icon name="file-lock" size={16} />
                <span>{t('Example vault')}</span>
            </div>
            <div class="theme-preview__entry">
                <span class="theme-preview__entry-name">{t('Example account')}</span>
                <span class="muted">example.com</span>
                <span class="theme-preview__action">{t('Save entry')}</span>
            </div>
        </div>
    </div>;
}
