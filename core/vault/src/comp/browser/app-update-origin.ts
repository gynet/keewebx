declare const __KEEWEBX_HOSTED_APP_UPDATES__: boolean;
declare const __KEEWEBX_TEST_APP_UPDATES__: boolean;
declare const __KEEWEBX_APP_UPDATE_ORIGINS__: string;
import { runtimeAppUpdateOrigins } from './app-update-runtime';

// Remove trailing slash
function normalizeOrigin(origin: string): string {
    return origin.trim().replace(/\/+$/, '').toLowerCase();
}

function isConfiguredOrigin(origin: string, configured: string): boolean {
    // Comma separated exact scheme://host[:port] matches, or '*' for any origin.
    const target = normalizeOrigin(origin);
    return configured.split(',').some(entry => {
        const allowed = normalizeOrigin(entry);
        return allowed && (allowed === '*' || allowed === target);
    });
}

export function isAppUpdateOrigin(origin: string): boolean {
    if (typeof __KEEWEBX_HOSTED_APP_UPDATES__ !== 'undefined' &&
        __KEEWEBX_HOSTED_APP_UPDATES__ &&
        (origin === 'https://keewebx.app' || origin === 'https://beta.keewebx.app')) return true;

    // The native worker tests use disposable loopback HTTP and HTTPS servers.
    if (typeof __KEEWEBX_TEST_APP_UPDATES__ !== 'undefined' && 
        __KEEWEBX_TEST_APP_UPDATES__ &&
        /^https?:\/\/localhost(?::\d+)?$/.test(origin)) return true

    // Origins allowed to self-update
    // runtime list injected in runtime-config.js as an array
    const runtimeOrigins = runtimeAppUpdateOrigins();
    if (runtimeOrigins.length) return isConfiguredOrigin(origin, runtimeOrigins.join(','));

    // or else the list baked at build time.
    const buildConfigUpdateOrigins = typeof __KEEWEBX_APP_UPDATE_ORIGINS__ === 'string' ? __KEEWEBX_APP_UPDATE_ORIGINS__ : '';
    if (buildConfigUpdateOrigins.trim()) return isConfiguredOrigin(origin, buildConfigUpdateOrigins);

    return false

}
