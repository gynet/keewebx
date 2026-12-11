export class ExtensionDataError extends Error {
    constructor(readonly code: 'size' | 'json' | 'schema' | 'version' | 'contrast', message: string) {
        super(message);
        this.name = 'ExtensionDataError';
    }
}

export function parseExtensionJson(text: string, limit: number): unknown {
    if (text.length > limit || new TextEncoder().encode(text).length > limit) {
        throw new ExtensionDataError('size', 'The file exceeds the size limit.');
    }
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        throw new ExtensionDataError('json', 'The file must contain valid JSON.');
    }
    // JSON.parse validates the syntax but silently replaces duplicate keys.
    const stack: ({ keys: Set<string>; expectingKey: boolean } | null)[] = [];
    for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],]/g)) {
        const object = stack[stack.length - 1];
        if (token === '{' || token === '[') {
            if (stack.length >= 12) throw new ExtensionDataError('json', 'The JSON is nested too deeply.');
            stack.push(token === '{' ? { keys: new Set(), expectingKey: true } : null);
        } else if (token === '}' || token === ']') {
            stack.pop();
        } else if (object) {
            if (token === ',') object.expectingKey = true;
            else if (object.expectingKey) {
                const key: string = JSON.parse(token);
                if (object.keys.has(key)) throw new ExtensionDataError('json', 'The JSON contains a duplicate key.');
                object.keys.add(key);
                object.expectingKey = false;
            }
        }
    }
    return value;
}

export function objectFields(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
        throw new ExtensionDataError('schema', 'Expected a JSON object.');
    }
    const fields = Object.keys(value);
    if (required.some(key => !fields.includes(key)) || fields.some(key => !required.includes(key) && !optional.includes(key))) {
        throw new ExtensionDataError('schema', 'The object has missing or unsupported fields.');
    }
    return value as Record<string, unknown>;
}
