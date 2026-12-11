/** The host starts all storage adapters after loading the persisted settings. */
export interface StorageAdapter {
    readonly name: string | null;
    enabled: boolean;
    init(): void;
}

export type StorageFactory = () => StorageAdapter;

export function createStorageRegistry<const BuiltIns extends Record<string, StorageAdapter>>(builtIns: BuiltIns) {
    const storage = Object.assign(Object.create(null) as Record<string, StorageAdapter | undefined>, builtIns);
    const writable: Record<string, StorageAdapter | undefined> = storage;
    const installed = new Map<string, StorageFactory>();
    const pendingInit = new Set<StorageAdapter>(Object.values(builtIns));

    return {
        storage: storage as Readonly<typeof storage>,

        registerFactories(factories: ReadonlyMap<string, StorageFactory>): void {
            const additions = [...factories].filter(([name, factory]) => installed.get(name) !== factory);
            for (const [name] of additions) {
                if (Object.prototype.hasOwnProperty.call(storage, name)) {
                    throw new Error(`Storage ID already registered: ${name}`);
                }
            }
            const adapters = additions.map(([name, factory]) => {
                const adapter = factory();
                if (adapter?.name !== name || typeof adapter.init !== 'function') {
                    throw new Error(`Invalid storage adapter: ${name}`);
                }
                return { name, factory, adapter };
            });
            for (const { name, factory, adapter } of adapters) {
                writable[name] = adapter;
                installed.set(name, factory);
                pendingInit.add(adapter);
            }
        },

        init(): void {
            for (const adapter of pendingInit) {
                adapter.init();
                pendingInit.delete(adapter);
            }
        }
    };
}
