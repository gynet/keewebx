// Spread a complete discriminator so Preact can check each input's allowed ARIA roles.
export const inputTypes = {
    text: { type: 'text' },
    password: { type: 'password' },
    number: { type: 'number' },
    url: { type: 'url' }
} as const;

export function providerInputType(type: string | undefined) {
    return type === 'password' || type === 'url' || type === 'number' ? inputTypes[type] : inputTypes.text;
}
