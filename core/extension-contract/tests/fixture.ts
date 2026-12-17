import type { ThemePack } from '../src/theme-pack';

export function fixturePack(overrides: Partial<ThemePack> = {}): ThemePack {
    return {
        schemaVersion: 1, apiVersion: 1, id: 'sample.harbor', version: '1.0.0', name: 'Harbor', author: 'Sample Studio',
        license: 'MIT', contributes: [{
            kind: 'theme.pair', id: 'harbor', name: 'Harbor',
            dark: { bg: '#10212B', text: '#F1F8FA', muted: '#B3C6CE', accent: '#76DBCB', accentText: '#0D2524', error: '#FF9494' },
            light: { bg: '#F5FBFA', text: '#122F33', muted: '#465D65', accent: '#006A63', accentText: '#FFFFFF', error: '#A0202F' }
        }],
        ...overrides
    };
}
