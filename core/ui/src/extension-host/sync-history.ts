import { useEffect, useState } from 'preact/hooks';
import { Storage } from 'storage';
import type { AppModel } from 'models/app-model';

// Before unlock, only check whether this vault has sync history. Never load
// peer identities, pairing secrets or snapshots into the lock screen.
export async function hasSyncRecord(id: string): Promise<boolean> {
    const io = Storage.cache.io;
    if (!io) return false;
    await new Promise<void>((resolve, reject) => io.initDb(err => err ? reject(err) : resolve()));
    const db = io.db!;
    return new Promise((resolve, reject) => {
        const request = db.transaction('files').objectStore('files').getKey(['device-sync', id]);
        request.onsuccess = () => resolve(request.result !== undefined);
        request.onerror = () => reject(request.error);
    });
}

// A build without the provider must not silently reactivate old grants
// when a vault is linked, unlinked and later opened in the full build.
export function useReservedStorage(_model: AppModel, id?: string) {
    const [result, setResult] = useState<{ id: string; reserved: boolean | 'error' }>();
    useEffect(() => {
        if (!id) return;
        let current = true;
        const done = (reserved: boolean | 'error') => {
            if (current) setResult({ id, reserved });
        };
        void hasSyncRecord(id).then(done, () => done('error'));
        return () => { current = false; };
    }, [id]);
    return !id ? false : result?.id === id ? result.reserved : undefined;
}
