// Imported only by the isolated SIGKILL fixtures. A system SQLite build may
// cache the entire 8 MiB insert, leaving no dirty pages to roll back on disk.
import { mock } from 'bun:test';
import * as sqlite from '../src/sqlite';

const connect = sqlite.connect;
mock.module('../src/sqlite', () => ({
    ...sqlite,
    connect(file: string, readonly: boolean) {
        const db = connect(file, readonly);
        if (readonly) return db;
        try {
            // Positive values count pages. Even at SQLite's 64 KiB maximum
            // page size the spill threshold stays well below the staged insert.
            db.exec('PRAGMA main.cache_size=16; PRAGMA cache_spill=ON; PRAGMA main.cache_spill=16');
            const cache = db.query<{ cache_size: number }, []>('PRAGMA main.cache_size').get();
            const spill = db.query<{ cache_spill: number }, []>('PRAGMA main.cache_spill').get();
            if (cache?.cache_size !== 16 || spill?.cache_spill !== 16) throw Error('page spill unavailable');
            return db;
        } catch (error) {
            db.close();
            throw error;
        }
    }
}));
