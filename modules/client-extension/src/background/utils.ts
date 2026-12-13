export function activateTab(tabId: number): Promise<boolean> {
    return new Promise((resolve) => {
        chrome.tabs.update(tabId, { active: true }, () => {
            const success = !chrome.runtime.lastError;
            resolve(success);
        });
    });
}

export function openTab(url: string): Promise<chrome.tabs.Tab> {
    return new Promise((resolve) => {
        chrome.tabs.query({ url }, async ([tab]) => {
            if (tab?.id) {
                await activateTab(tab.id);
                resolve(tab);
            } else {
                chrome.tabs.create({ url, active: true }, (tab) => {
                    resolve(tab);
                });
            }
        });
    });
}

export function toBase64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes));
}

export function fromBase64(str: string): Uint8Array {
    return Uint8Array.from(atob(str), (ch) => ch.charCodeAt(0));
}

// Userscript managers can expose a TextEncoder from a different window.
// TweetNaCl checks instanceof against this realm's Uint8Array constructor.
export function utf8Bytes(text: string): Uint8Array {
    const bytes = new TextEncoder().encode(text);
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

export function randomBytes(byteLength: number): Uint8Array {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return bytes;
}

export function randomBase64(byteLength: number): string {
    return toBase64(randomBytes(byteLength));
}
