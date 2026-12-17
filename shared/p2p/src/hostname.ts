import { check } from '@keewebx/crypto';

// The URL parser accepts abbreviated, octal and hexadecimal IPv4 addresses.
// Do not silently authorize a different destination from the one displayed.
export function networkHost(value: string): string {
    check(/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/i.test(value), 'host');
    const host = value.toLowerCase();
    const normalized = new URL('https://' + host).hostname;
    if (!host.startsWith('[')) {
        check(normalized === host && host.length <= 253 && host.split('.').every(label =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'host');
    }
    return normalized;
}
