import { Icon } from 'ui-kit/mark';
import { useState } from 'preact/hooks';
import { ProtectedValue } from 'kdbxweb';
import { GeneratorPresetEditor } from './generator-preset-editor';
import { validateGeneratorOptions } from './generator-preset-settings';
import { GeneratorPresets } from 'comp/app/generator-presets';
import { PasswordGenerator } from 'util/generators/password-generator';
import { inputTypes } from './input-type';
import { t } from './i18n';
import './password-generator.css';

type Options = Parameters<typeof PasswordGenerator.generate>[0];

const PRESET_LABELS: Record<string, string> = {
    Default: 'Default', Pronounceable: 'Pronounceable', Med: 'All characters', Long: 'Long',
    Pin4: '4-digit PIN', Mac: 'MAC address', Hash128: '128-bit hex', Hash256: '256-bit hex'
};
const COMMON_CHARACTER_SETS = [
    ['upper', 'Uppercase letters'], ['lower', 'Lowercase letters'], ['digits', 'Digits'],
    ['special', 'Symbols']
] as const;
const ADVANCED_CHARACTER_SETS = [
    ['brackets', 'Brackets'], ['high', 'Extended characters'],
    ['ambiguous', 'Ambiguous characters']
] as const;

function generate(options: Options): { password: string; error: string } {
    try {
        validateGeneratorOptions(options);
        const password = PasswordGenerator.generate(options);
        return { password, error: password ? '' : t('Could not generate a password with these options.') };
    } catch (error) {
        return { password: '', error: t(error instanceof Error ? error.message : 'Could not generate a password. Try again.') };
    }
}

export function PasswordGeneratorPanel({ onUse, onClose, actionLabel, sourcePassword, inDialog = false }: {
    actionLabel?: string;
    sourcePassword?: string;
    inDialog?: boolean;
    onUse: (password: string) => void;
    onClose: () => void;
}) {
    const [presets, setPresets] = useState(() => GeneratorPresets.enabled);
    const [deriveSource, setDeriveSource] = useState('');
    const [options, setOptions] = useState<Options>(() => ({
        ...(presets.find((preset) => preset.default) ?? presets[0])
    }));
    const [result, setResult] = useState(() => generate(options));
    const [reveal, setReveal] = useState(false);
    const select = (next: Options) => { setOptions({ ...next }); setResult(generate(next)); };
    const derive = (password: string) => {
        const next = { ...PasswordGenerator.deriveOpts(ProtectedValue.fromString(password)), name: 'Derived' };
        setDeriveSource(''); select(next);
    };
    const change = (changes: Partial<Options>) => {
        const next = { ...options, ...changes, name: 'Custom' };
        setOptions(next);
        setResult(generate(next));
    };

    return (
        <section class={inDialog ? 'password-generator password-generator--dialog' : 'password-generator'} aria-label={t('Password generator')}>
            {!inDialog && <div class="password-generator__head">
                <h2 class="section-title">{t('Password generator')}</h2>
                <button class="link" type="button" onClick={onClose}>{t('Close generator')}</button>
            </div>}
            <div class="password-generator__preview">
                <label class="field-label" for="generated-password-result">{t('Generated password')}</label>
                <div class="password-generator__output">
                    <input id="generated-password-result" class="input password-generator__result" {...inputTypes[reveal ? 'text' : 'password']}
                        value={result.password} readOnly autoComplete="off" spellcheck={false} />
                    <button class="icon-btn password-generator__reveal" type="button" aria-controls="generated-password-result"
                        aria-label={t(reveal ? 'Hide generated password' : 'Show generated password')} aria-pressed={reveal}
                        title={t(reveal ? 'Hide generated password' : 'Show generated password')} onClick={() => setReveal(!reveal)}>
                        <Icon name="eye" size={18} />
                    </button>
                </div>
            </div>
            {result.error && <p class="error" role="alert">{result.error}</p>}
            <div class="password-generator__options">
                <label class="field-label">
                    <span>{t('Preset')}</span>
                    <select class="input" aria-label={t('Preset')} value={options.name} onChange={(event) => {
                        const preset = presets.find((item) => item.name === event.currentTarget.value);
                        if (preset) {
                            const next = { ...preset };
                            setOptions(next);
                            setResult(generate(next));
                        }
                    }}>
                        {presets.map((preset) => (
                            <option key={preset.name} value={preset.name}>{t(PRESET_LABELS[preset.name] ?? preset.title ?? preset.name)}</option>
                        ))}
                        <option value="Custom" disabled>{t('Custom')}</option>
                        {options.name === 'Derived' && <option value="Derived">{t('Derived')}</option>}
                    </select>
                </label>
                <label class="field-label">
                    <span>{t('Length')}</span>
                    <input class="input" type="number" min="1" max="128" step="1" value={options.length}
                        onInput={(event) => change({ length: Number(event.currentTarget.value) })} />
                </label>
            </div>
            <fieldset class="password-generator__sets">
                <legend>{t('Character sets')}</legend>
                {COMMON_CHARACTER_SETS.map(([key, label]) => (
                    <label key={key}>
                        <input type="checkbox" checked={!!options[key]}
                            onChange={(event) => change({ [key]: event.currentTarget.checked })} />
                        {t(label)}
                    </label>
                ))}
            </fieldset>
            <details class="password-generator__advanced">
                <summary>{t('Advanced')}<Icon name="chevron" /></summary>
                <div class="password-generator__advanced-options">
                    <fieldset class="password-generator__sets">
                        <legend>{t('Character sets')}</legend>
                        {ADVANCED_CHARACTER_SETS.map(([key, label]) => (
                            <label key={key}>
                                <input type="checkbox" checked={!!options[key]}
                                    onChange={(event) => change({ [key]: event.currentTarget.checked })} />
                                {t(label)}
                            </label>
                        ))}
                    </fieldset>
                    <label class="field-label">
                        <span>{t('Additional characters')}</span>
                        <input class="input" value={options.include ?? ''} autoComplete="off" spellcheck={false}
                            onInput={(event) => change({ include: event.currentTarget.value })} />
                    </label>
                    <label class="field-label"><span>{t('Pattern')}</span>
                        <input class="input" value={options.pattern ?? ''} maxLength={128} autoComplete="off" spellcheck={false}
                            onInput={event => change({ pattern: event.currentTarget.value })} />
                    </label>
                    <details><summary>{t('Pattern help')}<Icon name="chevron" /></summary>
                        <p>{t('The pattern repeats to fill Length. X uses selected character sets; A uppercase, a lowercase, 1 digits, * symbols, [ brackets, Ä extended characters, 0 ambiguous characters, I additional characters. Other characters are literal separators. Example: XX- repeats pairs separated by a dash.')}</p>
                    </details>
                    <details><summary>{t('Derive options from a password')}<Icon name="chevron" /></summary>
                        <p>{t('Only length and character classes are used. The source password is not saved or copied into a preset.')}</p>
                        {sourcePassword !== undefined && <button type="button" class="pill" disabled={!sourcePassword} onClick={() => derive(sourcePassword)}>{t('Use current password options')}</button>}
                        <label class="field-label">{t('Source password')}<input class="input" type="password" value={deriveSource} autoComplete="off"
                            onInput={event => setDeriveSource(event.currentTarget.value)} /></label>
                        <button type="button" class="pill" disabled={!deriveSource} onClick={() => derive(deriveSource)}>{t('Derive options')}</button>
                    </details>
                    <GeneratorPresetEditor options={options} select={preset => select({ ...preset })} changed={() => setPresets(GeneratorPresets.enabled)} />
                </div>
            </details>
            <div class="password-generator__actions">
                <button class="pill" type="button" onClick={() => setResult(generate(options))}>{t('Generate again')}</button>
                <button class="pill pill--primary" type="button" disabled={!result.password || !!result.error}
                    onClick={() => onUse(result.password)}>{actionLabel ?? t('Use this password')}</button>
            </div>
        </section>
    );
}
