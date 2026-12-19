import { expect, test } from 'bun:test';
import jsQR from 'jsqr';
import qr from 'qrcode-generator';
import { decodeInvitation, invitationImage, invitationTerminal } from '@keewebx/p2p/qr';

// Synthetic, expired fixture with the size and shape of a pairing invitation.
const fixture = JSON.stringify(['kwx2', 1000000000000, '0123'.repeat(16), 'abcd'.repeat(16)]);

// Rasterize the actual terminal output independently of the generator's matrix.
function terminalPixels(output: string) {
    const rows = output.split('\n').flatMap(line => {
        const cells = /^\x1b\[30;107m([ ▀▄█]+)\x1b\[0m$/.exec(line)?.[1];
        if (!cells) throw Error('Unexpected terminal colors or glyphs');
        return [cells.replace(/▄/g, ' ').replace(/▀/g, '█'), cells.replace(/▀/g, ' ').replace(/▄/g, '█')];
    });
    const side = rows[0].length;
    expect(side).toBeLessThanOrEqual(80);
    expect(rows).toHaveLength(side + 1); // Odd QR height leaves one extra white half-cell.
    for (const [y, row] of rows.entries()) {
        expect(row).toHaveLength(side);
        if (y < 4 || y >= side - 4) expect(row.trim()).toBe('');
        else expect(row).toMatch(/^ {4}.* {4}$/);
    }
    const scale = 5, width = side * scale, height = rows.length * scale;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < height; y++) {
        const row = rows[Math.floor(y / scale)];
        for (let x = 0; x < width; x++) {
            if (row[Math.floor(x / scale)] === ' ') continue;
            const offset = (y * width + x) * 4;
            data.fill(0, offset, offset + 3);
        }
    }
    return { width, height, data };
}

test('terminal invitations fit 80 columns and scan as the original bytes without inversion', () => {
    for (const text of [fixture, fixture.padEnd(255), '测试 📱']) {
        const pixels = terminalPixels(invitationTerminal(text));
        expect(decodeInvitation(pixels, true)).toBe(text);
        const code = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
        expect(code?.binaryData).toEqual([...new TextEncoder().encode(text)]);
    }
});

test('empty invitations emit nothing and the existing image format is unchanged', () => {
    expect(invitationImage('')).toBe('');
    expect(invitationTerminal('')).toBe('');
    const image = qr(0, 'M');
    image.addData(fixture);
    image.make();
    expect(invitationImage(fixture)).toBe(image.createDataURL(7));
});
