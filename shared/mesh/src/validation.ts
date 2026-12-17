import { check } from '@keewebx/crypto';

export const maxMembers = 64;
export const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
export const validSignature = (value: string) => typeof value === 'string' && /^[0-9a-f]{128}$/.test(value);
export const validEpoch = (epoch: number) => Number.isSafeInteger(epoch) && epoch > 0;

function dataField(value: object, key: string | number) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && 'value' in field;
}

export function fields(value: unknown, names: readonly string[]) {
    check(typeof value === 'object' && value !== null && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === names.length && names.every(name => dataField(value, name)),
        'membership fields');
}

export function items<T>(input: readonly T[], limit: number): T[] {
    check(Array.isArray(input) && input.length <= limit, 'membership size');
    const count = input.length;
    check(Reflect.ownKeys(input).length === count + 1, 'membership array');
    const copy: T[] = [];
    for (let i = 0; i < count; i++) {
        check(dataField(input, i), 'membership item');
        copy.push(input[i]);
    }
    return copy;
}
