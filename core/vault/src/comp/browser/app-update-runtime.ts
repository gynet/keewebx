// Runtime override of the build-time self-update policy

export interface AppUpdateRuntimeConfig {
    origins?: string[];
}

export function appUpdateRuntimeConfig(): AppUpdateRuntimeConfig {
    const injected = (globalThis as { __KEEWEBX_APP_UPDATE_RUNTIME__?: unknown }).__KEEWEBX_APP_UPDATE_RUNTIME__;
    return typeof injected === 'object' && injected !== null ? injected as AppUpdateRuntimeConfig : {};
}

export function runtimeAppUpdateOrigins(): string[] {
    const origins = appUpdateRuntimeConfig().origins;
    if (!Array.isArray(origins)) return [];
    return origins.map(origin => String(origin).trim()).filter(Boolean);
}
