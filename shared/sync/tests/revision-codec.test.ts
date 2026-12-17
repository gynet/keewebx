import { expect, test } from 'bun:test';
import { generateIdentity, identity } from '@keewebx/crypto';
import { signRevision, type VaultRevision } from '../src/revision';
import { decodeRevision, encodeRevision } from '../src/revision-codec';

const utf8 = (text: string) => new TextEncoder().encode(text).buffer;
const json = (value: unknown) => utf8(JSON.stringify(value));
const vaultId = 'a'.repeat(64);

// Independently signed using Node's P-256/SHA-256 and IEEE P1363 signatures.
// The synthetic snapshot is 00 ff 07 80. Only its digest belongs in this frame.
const vector: VaultRevision = {
    version: 1,
    vaultId,
    parents: ['1'.repeat(64), '2'.repeat(64)],
    contentHash: 'd9a7ace546280ba53c4bcfb76d32a7fb49d96230e3d1bc2d24fda70caa636d0b',
    deviceId: '044385d1acfd50301f7685cefd25d1d76cc63f5e3ef5c8cc1027a73fa33207c727' +
        'd96903a06bf3730eec3cbfc9aa69e08cef75ddb8d1fbcaee4d0a19a3c22a0741',
    timestamp: 1700000000123,
    revisionId: '1d6be08ab20ada3aec87cabc84ca6cb3102e995064f2ff3f0589e88b02677ceb',
    signature: '3fd8f6bd129b5f71e134e2257ebc72b4cd830d564042d63f2b5ecb22514239cc' +
        '61f2c94680634055b9ef46d69ca2f5577820c66ff9f45427a5f355eb26443d7c'
};
const tuple = [1, vaultId, vector.parents, vector.contentHash, vector.deviceId,
    vector.timestamp, vector.revisionId, vector.signature];

function changedField(position: number, value: unknown) {
    const fields: unknown[] = [...tuple];
    fields[position] = value;
    return json(fields);
}

test('v1 is an exact UTF-8 tuple independent of property order, extra fields and serialization hooks', async () => {
    const unexpected = () => { throw Error('Unexpected serialization'); };
    const { signature, ...fields } = vector;
    const input = {
        signature, ...fields, parents: Object.assign([...vector.parents], { toJSON: unexpected }),
        toJSON: unexpected, get bytes() { return unexpected(); }
    };
    const encoded = encodeRevision(input);
    expect(encoded).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(encoded)).toEqual(new Uint8Array(json(tuple)));
    const verified = await decodeRevision(vaultId, json(tuple));
    expect(verified).toStrictEqual(vector);
    expect(Object.isFrozen(verified)).toBe(true);
    expect(Object.isFrozen(verified.parents)).toBe(true);
});

test('empty and maximum parent sets round trip with exact byte limits and detached input', async () => {
    const author = await identity(await generateIdentity());
    const bytes = Uint8Array.of(0, 255, 7, 128).buffer;
    const parents = Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(64, '0'));
    const root = await signRevision(author, { vaultId, parents: [], timestamp: 0 }, bytes);
    const merge = await signRevision(author, { vaultId, parents, timestamp: Number.MAX_SAFE_INTEGER }, bytes);
    expect(encodeRevision(root).byteLength).toBe(473);
    expect(encodeRevision(merge).byteLength).toBe(4775);
    const negativeZero = new TextDecoder().decode(encodeRevision(root)).replace(',0,', ',-0,');
    await expect(decodeRevision(vaultId, utf8(negativeZero))).rejects.toThrow('non-canonical revision metadata');
    for (const revision of [root, merge]) {
        const encoded = encodeRevision(revision);
        const pending = decodeRevision(vaultId, encoded);
        new Uint8Array(encoded).fill(0);
        const result = await pending;
        expect(result).toStrictEqual(revision);
        expect(new Uint8Array(encodeRevision(result))).toEqual(new Uint8Array(encodeRevision(revision)));
    }
    const tooMany = [...parents, 'f'.repeat(64)];
    expect(() => encodeRevision({ ...merge, parents: tooMany })).toThrow('revision parents');
    expect(() => encodeRevision({ ...merge, parents: new Array<string>(1) })).toThrow('revision parents');
    await expect(decodeRevision(vaultId, changedField(2, tooMany))).rejects.toThrow('revision metadata size');
    await expect(decodeRevision(vaultId, new ArrayBuffer(4776))).rejects.toThrow('revision metadata size');
    await expect(decodeRevision(vaultId, new ArrayBuffer(0))).rejects.toThrow('revision metadata size');
});

test('the expected vault, ordered ancestry, revision ID and signature are authenticated', async () => {
    await expect(decodeRevision('b'.repeat(64), json(tuple))).rejects.toThrow('revision header');
    await expect(decodeRevision('invalid', json(tuple))).rejects.toThrow('vault id');
    const changes: [number, unknown, string][] = [
        [1, 'b'.repeat(64), 'revision header'],
        [2, [...vector.parents].reverse(), 'revision order'],
        [2, [vector.parents[0], vector.parents[0]], 'revision parents'],
        [2, [], 'revision id'],
        [3, 'f'.repeat(64), 'revision id'],
        [4, '04' + '0'.repeat(128), 'revision id'],
        [5, vector.timestamp + 1, 'revision id'],
        [6, '0'.repeat(64), 'revision id'],
        [7, '0'.repeat(128), 'signature'],
        [7, vector.signature.toUpperCase(), 'encoding']
    ];
    for (const [position, value, reason] of changes) {
        await expect(decodeRevision(vaultId, changedField(position, value))).rejects.toThrow(reason);
    }
});

test('unknown versions, wrong shapes, extra fields and invalid numbers are rejected', async () => {
    for (const value of [null, vector, [tuple], tuple.slice(0, -1), [...tuple, null], [...tuple, { bytes: [1] }]]) {
        await expect(decodeRevision(vaultId, json(value))).rejects.toThrow('revision tuple');
    }
    for (const parents of [{}, [vector.parents], [vector.parents[0], 'bad']]) {
        await expect(decodeRevision(vaultId, changedField(2, parents))).rejects.toThrow('revision parents');
    }
    const changes: [number, unknown][] = [
        [0, 2], [0, '1'], [1, null],
        [3, vector.contentHash.toUpperCase()], [4, '02' + '0'.repeat(128)],
        [5, '0'], [5, -1], [5, 1.5], [5, Number.MAX_SAFE_INTEGER + 1],
        [6, []], [7, vector.signature.slice(1)], [7, { length: 128 }]
    ];
    for (const [position, value] of changes) {
        await expect(decodeRevision(vaultId, changedField(position, value))).rejects.toThrow('revision fields');
    }
});

test('alternative spellings of otherwise valid signed fields cannot change the wire bytes', async () => {
    const text = JSON.stringify(tuple);
    for (const changed of [
        ' ' + text, text + '\n', text.replace('[1,', '[1.0,'),
        text.replace(vaultId, '\\u0061' + vaultId.slice(1)),
        text.replace(String(vector.timestamp), String(vector.timestamp) + 'e0')
    ]) {
        expect(JSON.parse(changed)).toEqual(tuple);
        await expect(decodeRevision(vaultId, utf8(changed))).rejects.toThrow('non-canonical revision metadata');
    }
});

test('invalid UTF-8, BOM, truncation and trailing data fail without echoing the frame', async () => {
    const valid = json(tuple);
    const malformed = new Uint8Array(valid.slice(0));
    malformed[4] = 0xff;
    for (const bytes of [
        malformed.buffer, utf8('\ufeff' + JSON.stringify(tuple)), valid.slice(0, -1),
        utf8(JSON.stringify(tuple) + '\0'), utf8('{"unexpected": sensitive}')
    ]) {
        await expect(decodeRevision(vaultId, bytes)).rejects.toThrow(/^revision metadata encoding$/);
    }
    expect(await decodeRevision(vaultId, valid)).toStrictEqual(vector);
});
