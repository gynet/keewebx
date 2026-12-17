import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPinnedSchema } from '../load-pinned-schema';

const original = Buffer.from('<?xml version="1.0"?>\r\n<xs:schema/>\r\n');
const sha256 = createHash('sha256').update(original).digest('hex');
const html = Buffer.from('<!DOCTYPE html><html>unavailable</html>');
const offline = (): never => { throw new Error('Unexpected network request'); };

function withCache(run: (cachePath: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'keewebx-schema-'));
    try {
        run(join(dir, 'download.xsd'));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('a transient HTML response is retried and only verified raw bytes are cached', () => {
    withCache(cachePath => {
        let attempts = 0;
        const download = () => ++attempts === 1 ? html : original;
        expect(loadPinnedSchema({ sha256, cachePath, download })).toEqual(original);
        expect(attempts).toBe(2);
        expect(readFileSync(cachePath)).toEqual(original);
        expect(loadPinnedSchema({ sha256, cachePath, download: offline })).toEqual(original);
        writeFileSync(cachePath, 'corrupt');
        expect(() => loadPinnedSchema({ sha256, cachePath, download: offline })).toThrow('SHA-256');
    });
});

test('an explicit local schema takes precedence and cannot fall back to a valid cache', () => {
    withCache(cachePath => {
        const localPath = cachePath + '.local';
        const options = { sha256, cachePath, localPath, download: offline };
        writeFileSync(cachePath, original);
        writeFileSync(localPath, 'changed');
        expect(() => loadPinnedSchema(options)).toThrow('SHA-256');
        writeFileSync(localPath, original);
        expect(loadPinnedSchema(options)).toEqual(original);
    });
});

test('a different schema fails immediately without populating the cache', () => {
    withCache(cachePath => {
        let attempts = 0;
        const download = () => ++attempts === 1 ? Buffer.from('<xs:schema id="changed"/>') : original;
        expect(() => loadPinnedSchema({ sha256, cachePath, download })).toThrow('upstream');
        expect(attempts).toBe(1);
        expect(existsSync(cachePath)).toBe(false);
    });
});

test('persistent HTML responses fail after bounded retries and never populate the cache', () => {
    withCache(cachePath => {
        let attempts = 0;
        const download = () => { attempts++; return html; };
        expect(() => loadPinnedSchema({ sha256, cachePath, download })).toThrow('HTML');
        expect(attempts).toBe(3);
        expect(existsSync(cachePath)).toBe(false);
    });
});
