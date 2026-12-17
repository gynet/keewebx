import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

interface SchemaSource {
    sha256: string;
    localPath?: string;
    cachePath?: string;
    download: () => Buffer;
}

/** Only cache the original bytes. Every source, including the CI cache, must match the pin. */
export function loadPinnedSchema({ sha256, localPath, cachePath, download }: SchemaSource): Buffer {
    const matches = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex') === sha256;
    const path = localPath || (cachePath && existsSync(cachePath) ? cachePath : undefined);
    if (path) {
        const bytes = readFileSync(path);
        if (!matches(bytes)) throw new Error('Local KeePass XML schema does not match the pinned SHA-256.');
        return bytes;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
        const bytes = download();
        if (matches(bytes)) {
            if (cachePath) writeFileSync(cachePath, bytes);
            return bytes;
        }
        // Some mirrors return an HTML error page with HTTP 200. Never treat an
        // actual change to the XML schema as a transient error.
        if (!/^\s*(?:<!doctype html\b|<html\b)/i.test(bytes.toString('utf8', 0, 512))) {
            throw new Error('Unexpected KeePass XML schema. Review the upstream changes before updating the pin.');
        }
    }
    throw new Error('The KeePass download returned HTML instead of a schema. Retry or set KDBX_XML_SCHEMA.');
}
