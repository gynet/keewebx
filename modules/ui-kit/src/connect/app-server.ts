// Shared by the App settings view and the isolated Userscripts adapter.
export const CONNECT_SETTINGS_ID = 'keewebx-connect-userscript-settings';
export const OFFICIAL_ORIGIN = 'https://keewebx.app';
export const BETA_ORIGIN = 'https://beta.keewebx.app';

export function connectInstallerUrl(origin: string, version: string): string {
    const server = origin === BETA_ORIGIN ? BETA_ORIGIN : OFFICIAL_ORIGIN;
    return `${server}/connect-port/keewebx-connect.user.js?v=${encodeURIComponent(version)}`;
}
