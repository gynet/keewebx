import type { Page } from '@playwright/test';

export function interruptRecentWrites(page: Page, ids: string[], failures: number) {
    return page.evaluateHandle(({ ids, failures }) => {
        const calls = { primary: [] as string[], list: 0 };
        const remove = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function (key) {
            if (this.transaction.db.name.endsWith('FilesCache') && typeof key === 'string' && ids.includes(key)) {
                calls.primary.push(key);
            }
            return remove.call(this, key);
        };
        Object.defineProperty(window, 'localStorage', { configurable: true, value: new Proxy(localStorage, {
            get(target, property) {
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
            },
            set(target, property, value) {
                if (property === 'fileInfo' && ++calls.list <= failures) {
                    throw new DOMException('Storage full', 'QuotaExceededError');
                }
                return Reflect.set(target, property, value);
            }
        }) });
        return calls;
    }, { ids, failures });
}
