export const SESSION_TTL = 120000;
export const uuid = () => crypto.randomUUID();
export const object = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
export const isId = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

// Violentmonkey wraps the userscript global. For a listener attached to
// window, currentTarget is the native receiving window even in that sandbox.
export const fromThisWindow = (event: MessageEvent): boolean =>
    !!event.source && (event.source === window || event.source === event.currentTarget);
