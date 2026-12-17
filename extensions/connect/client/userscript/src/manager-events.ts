declare const GM: { info?: { scriptHandler?: string; script?: { filename?: string } } };

declare function GM_addValueChangeListener(key: string, callback: (key: string, old: unknown, next: unknown, remote: boolean) => void): string | number;
declare function GM_removeValueChangeListener(id: string | number): void;

type StorageListener = (changes: Record<string, unknown>, area: string) => void;
type StorageEvents = { addListener(listener: StorageListener): void; removeListener(listener: StorageListener): void };

/** Userscripts injects content code in its extension world. Notifications only
 * wake the existing GM reader; no event payload is trusted or read here. */
export function watchManagerStorage(keys: string[], changed: () => void, prefix = false): () => void {
    // In Violentmonkey a visible tab may receive a remote write without a
    // focus transition. Treat it only as a signal to read the manager again.
    if (!prefix && GM.info?.scriptHandler === 'Violentmonkey' &&
        typeof GM_addValueChangeListener === 'function' && typeof GM_removeValueChangeListener === 'function') {
        const ids: (string | number)[] = [];
        const remove = () => {
            for (const id of ids.splice(0)) try { GM_removeValueChangeListener(id); } catch {}
        };
        try {
            for (const key of keys) ids.push(GM_addValueChangeListener(key, (_key, _old, _next, remote) => {
                if (remote) changed();
            }));
            return remove;
        } catch { remove(); }
    }
    const filename = GM.info?.script?.filename;
    if (GM.info?.scriptHandler !== 'Userscripts' || !filename) return () => {};
    const environment = globalThis as typeof globalThis & {
        browser?: { storage?: { onChanged?: StorageEvents } };
        chrome?: { storage?: { onChanged?: StorageEvents } };
    };
    const events = environment.browser?.storage?.onChanged ?? environment.chrome?.storage?.onChanged;
    if (!events?.addListener || !events.removeListener) return () => {};
    // Match the manager's per-filename namespace, never another script's keys.
    const names = keys.map(key => `${filename}---${key}`);
    const listener: StorageListener = (changes, area) => {
        if (area === 'local' && Object.keys(changes).some(key => names.some(name => prefix ? key.startsWith(name) : key === name))) changed();
    };
    try { events.addListener(listener); } catch { return () => {}; }
    return () => { try { events.removeListener(listener); } catch {} };
}

/** Public change metadata may revoke a current grant, but can never grant one.
 * Revision matching prevents a late event from invalidating a newer publication. */
export function watchManagerGrant(key: string, current: () => { host: string; revision?: number }, revoke: () => void): () => void {
    const filename = GM.info?.script?.filename;
    if (GM.info?.scriptHandler !== 'Userscripts' || !filename) return () => {};
    const environment = globalThis as typeof globalThis & {
        browser?: { storage?: { onChanged?: StorageEvents } }; chrome?: { storage?: { onChanged?: StorageEvents } };
    };
    const events = environment.browser?.storage?.onChanged ?? environment.chrome?.storage?.onChanged;
    if (!events?.addListener || !events.removeListener) return () => {};
    const name = `${filename}---${key}`;
    const listener: StorageListener = (changes, area) => {
        const change = changes[name] as { oldValue?: { host?: string; authorizationRevision?: number }; newValue?: { host?: string } } | undefined;
        const selected = current();
        if (area === 'local' && selected.revision !== undefined && change?.oldValue?.host === selected.host &&
            change.oldValue.authorizationRevision === selected.revision && change.newValue?.host !== selected.host) revoke();
    };
    try { events.addListener(listener); } catch { return () => {}; }
    return () => { try { events.removeListener(listener); } catch {} };
}
