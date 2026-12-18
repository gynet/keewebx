// Preload in an isolated CLI process only. Limit actual SQLite growth on
// its writable connection without filling the test machine's filesystem.
import { mock } from 'bun:test';
import * as sqlite from '../src/sqlite';

const connect = sqlite.connect;
mock.module('../src/sqlite', () => ({
    ...sqlite,
    connect(file: string, readonly: boolean) {
        const db = connect(file, readonly);
        if (readonly) return db;
        try {
            const row = db.query<{ page_count: number }, []>('PRAGMA page_count').get();
            if (!row) throw Error('missing page count');
            // Allow a small ancestor to commit before the large child fails.
            const limit = row.page_count + 4;
            const cap = db.query<{ max_page_count: number }, []>(`PRAGMA max_page_count=${limit}`).get();
            if (cap?.max_page_count !== limit) throw Error('page limit unavailable');
            return db;
        } catch (error) {
            db.close();
            throw error;
        }
    }
}));
