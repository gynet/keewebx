export function check(value: unknown, message: string): asserts value {
    if (!value) throw Error(message);
}
export const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
export function decode(value: string, length: number) {
    check(value.length === length * 2 && /^[0-9a-f]+$/.test(value), 'encoding');
    return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
}
