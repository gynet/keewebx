import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { XmlUtils } from '../modules/db';

const url = 'https://keepass.info/help/download/KDBX_XML.xsd';
const sha256 = '4080746b49df6538d4d026f024bb1905be337ad11cecea81e897eeb7646d2028';

export function prepareSchema(dir: string): string {
    const bytes = process.env.KDBX_XML_SCHEMA
        ? readFileSync(process.env.KDBX_XML_SCHEMA)
        : execFileSync('curl', ['-fsSL', '--proto', '=https', '--retry', '3', '--max-time', '25', url]);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256,
        'Unexpected KeePass XML schema. Review the upstream changes before updating the pin.');
    // Older libxml2 rejects the Unicode escape in TColor. Spell the same '#' literally.
    const path = join(dir, 'KDBX_XML.xsd');
    writeFileSync(path, bytes.toString('utf8').replace('\\u0023', '#'));
    return path;
}

function validate(schema: string, xml: Document) {
    const result = spawnSync('xmllint', ['--nonet', '--noout', '--schema', schema, '-'], {
        input: XmlUtils.serialize(xml),
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, LC_ALL: 'C' }
    });
    if (result.error) throw result.error;
    return result;
}

// Use the XML retained when reopening the encrypted file. A fresh XML export
// rebuilds the document and can silently replace malformed values with defaults.
export function checkXml(schema: string, xml: Document, label: string) {
    const valid = validate(schema, xml);
    assert.equal(valid.status, 0, label + '\n' + valid.stderr);
    console.log('KeePass XSD verified', label);
}

// Isolate each regression in a copy of the same schema-valid document.
export function checkEmptyFields(schema: string, xml: Document) {
    for (const [tag, value] of [['EnableSearching', 'null'], ['UsageCount', '0']]) {
        const copy = xml.cloneNode(true) as Document;
        // The last group inherits search settings. Its entry has a history record.
        const nodes = copy.getElementsByTagName(tag);
        const node = nodes[nodes.length - 1];
        assert(node, 'Missing control field ' + tag);
        assert.equal(node.textContent, value, tag);
        node.textContent = '';
        const invalid = validate(schema, copy);
        assert.equal(invalid.status, 3, invalid.stderr);
        const errors = invalid.stderr.split('\n').filter(line => line.includes('Schemas validity error'));
        assert.equal(errors.length, 1, invalid.stderr);
        assert(errors[0].includes("Element '" + tag + "'"), invalid.stderr);
        console.log('KeePass XSD rejected empty', tag);
    }
}
