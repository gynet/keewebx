import { expect, test } from 'bun:test';
import { defineCoreExtensions, type CoreExtension } from '../src/core-extensions/registry';

const theme = { id: 'core.theme.example', kind: 'theme', name: 'Example' } as const;

test('Core extension declarations keep their type and cannot be replaced', () => {
    const extensions = defineCoreExtensions([{ ...theme, pair: 'example' }]);
    expect(extensions[0].pair).toBe('example');
    expect(Object.isFrozen(extensions)).toBe(true);
    expect(Object.isFrozen(extensions[0])).toBe(true);
});

test('rejects invalid and duplicate IDs across contribution types', () => {
    expect(() => defineCoreExtensions([{ ...theme, id: 'core.__proto__' }])).toThrow('Invalid Core extension ID');
    const connect: CoreExtension<'connect'> = { ...theme, kind: 'connect' };
    expect(() => defineCoreExtensions([theme, connect])).toThrow('Duplicate Core extension');
});
