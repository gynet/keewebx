import { ProtectedValue } from '../crypto/protected-value';
import * as XmlUtils from '../utils/xml-utils';
import { KdbxBinaryOrRef } from './kdbx-binaries';
import { KdbxContext } from './kdbx-context';
import { KdbxUuid } from './kdbx-uuid';

// Empty elements are not valid dates, booleans or UUIDs. Leave missing optional
// values absent so that readers can apply their own defaults.
export function writeOptionalDate(
    parent: Node,
    name: string,
    date: Date | undefined,
    ctx: KdbxContext
): void {
    if (date && Number.isFinite(date.getTime())) {
        ctx.setXmlDate(XmlUtils.addChildNode(parent, name), date);
    }
}

export function writeOptionalBoolean(
    parent: Node,
    name: string,
    value: boolean | null | undefined
): void {
    if (typeof value === 'boolean') {
        XmlUtils.setBoolean(XmlUtils.addChildNode(parent, name), value);
    }
}

export function writeOptionalUuid(parent: Node, name: string, uuid: KdbxUuid | undefined): void {
    if (uuid) {
        XmlUtils.setUuid(XmlUtils.addChildNode(parent, name), uuid);
    }
}

export function writeColor(parent: Node, name: string, color: string | undefined): void {
    const value = color && /^#[0-9a-f]{6}$/i.test(color) ? color.toUpperCase() : color;
    XmlUtils.setText(XmlUtils.addChildNode(parent, name), value);
}

export function writeBinary(node: Node, binary: KdbxBinaryOrRef, ctx: KdbxContext): void {
    if (ctx.exportXml && binary instanceof ProtectedValue) {
        // Plain XML attachments are Base64. The string export path decodes
        // arbitrary bytes as UTF-8 and adds the string-only ProtectInMemory flag.
        XmlUtils.setText(node, binary.toBase64());
    } else {
        XmlUtils.setProtectedBinary(node, binary);
    }
}
