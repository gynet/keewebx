declare const __KEEWEBX_HOSTED_APP_UPDATES__: boolean;
declare const __KEEWEBX_TEST_APP_UPDATES__: boolean;

export function isAppUpdateOrigin(origin: string): boolean {
    if (typeof __KEEWEBX_HOSTED_APP_UPDATES__ !== 'undefined' &&
        __KEEWEBX_HOSTED_APP_UPDATES__ &&
        (origin === 'https://keewebx.app' || origin === 'https://beta.keewebx.app')) return true;

    // The native worker tests use disposable loopback HTTP and HTTPS servers.
    return typeof __KEEWEBX_TEST_APP_UPDATES__ !== 'undefined' && __KEEWEBX_TEST_APP_UPDATES__ &&
        /^https?:\/\/localhost(?::\d+)?$/.test(origin);
}
