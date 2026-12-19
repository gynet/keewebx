export const storageErrorCodes = [
    'already-exists', 'missing', 'unsafe-path', 'invalid-config',
    'invalid-id', 'invalid-snapshot', 'access-denied', 'integrity',
    'busy', 'closed', 'recovery-required', 'store-changed', 'storage-full', 'io',
    'ambiguous', 'incomplete', 'receipt-unavailable'
] as const;

export type StorageErrorCode = typeof storageErrorCodes[number];

export class StorageError extends Error {
    constructor(readonly code: StorageErrorCode) {
        super(code);
        this.name = 'StorageError';
    }
}

/** Do not pass native errors containing paths, SQL or attacker-controlled input to the CLI. */
export function storageError(error: unknown): StorageError {
    if (error instanceof StorageError) return error;
    if (!error || typeof error !== 'object') return new StorageError('io');
    const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
    const sqlite = code.startsWith('SQLITE_') || ('name' in error && error.name === 'SQLiteError');
    // A read-only connection cannot roll back an interrupted transaction.
    if (code === 'SQLITE_READONLY_ROLLBACK' || (sqlite && 'errno' in error && error.errno === 776)) {
        return new StorageError('recovery-required');
    }
    // SQLite's primary result is the low byte. The same number can mean EIO on POSIX.
    if (sqlite && 'errno' in error && typeof error.errno === 'number') {
        switch (error.errno & 0xff) {
            case 5: case 6: return new StorageError('busy'); // SQLITE_BUSY, SQLITE_LOCKED
            case 13: return new StorageError('storage-full'); // SQLITE_FULL
            case 11: case 19: case 26: return new StorageError('integrity'); // CORRUPT, CONSTRAINT, NOTADB
        }
    }
    // Some native errors only supply a symbolic code.
    switch (sqlite ? code.split('_', 2).join('_') : code) {
        case 'EDQUOT': case 'ENOSPC': case 'SQLITE_FULL': return new StorageError('storage-full');
        case 'EEXIST': return new StorageError('already-exists');
        case 'ENOENT': return new StorageError('missing');
        case 'ELOOP': case 'ENOTDIR': case 'EACCES': return new StorageError('unsafe-path');
        case 'SQLITE_BUSY': case 'SQLITE_LOCKED': return new StorageError('busy');
        case 'SQLITE_CORRUPT': case 'SQLITE_CONSTRAINT': case 'SQLITE_NOTADB': return new StorageError('integrity');
    }
    return new StorageError('io');
}
