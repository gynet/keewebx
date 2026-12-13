import type { Page } from '@playwright/test';

export async function mockSavePicker(page: Page, name: string) {
    // Replace only the native dialog and permission decisions. Use real file
    // handles, structured-clone persistence and the browser's writable streams.
    await page.addInitScript(name => {
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true, value: async () => {
                if (sessionStorage.getItem('cancel-file-picker')) throw new DOMException('Canceled', 'AbortError');
                return (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
            }
        });
        Object.defineProperties(FileSystemFileHandle.prototype, {
            queryPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' },
            requestPermission: { configurable: true, value: async () => sessionStorage.getItem('linked-permission') || 'granted' }
        });
    }, name);
}
