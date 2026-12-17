import { defineExtension, themePair } from '@keewebx/sdk';

export default defineExtension({
    schemaVersion: 1,
    apiVersion: 1,
    id: 'example.tide',
    version: '1.0.0',
    name: 'Tide',
    author: 'Example Studio',
    license: 'MIT',
    contributes: [
        themePair({
            id: 'tide',
            name: 'Tide',
            dark: {
                bg: '#10212B', text: '#F1F8FA', muted: '#B3C6CE',
                accent: '#76DBCB', accentText: '#0D2524', error: '#FF9494'
            },
            light: {
                bg: '#F5FBFA', text: '#122F33', muted: '#465D65',
                accent: '#006A63', accentText: '#FFFFFF', error: '#A0202F'
            }
        })
    ]
});
