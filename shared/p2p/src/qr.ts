import jsQR from 'jsqr';
import qr from 'qrcode-generator';

interface Pixels {
    width: number;
    height: number;
    data: Uint8ClampedArray;
}

export function decodeInvitation(pixels: Pixels, fromVideo = false) {
    return jsQR(pixels.data, pixels.width, pixels.height, {
        inversionAttempts: fromVideo ? 'dontInvert' : 'attemptBoth'
    })?.data;
}

function invitationCode(invite: string) {
    const image = qr(0, 'M');
    // The generator's byte mode takes one byte per character.
    image.addData(String.fromCharCode(...new TextEncoder().encode(invite)));
    image.make();
    return image;
}

export function invitationImage(invite: string) {
    return invite ? invitationCode(invite).createDataURL(7) : '';
}

/** Two square modules per terminal cell, with a four-module quiet zone. */
export function invitationTerminal(invite: string): string {
    if (!invite) return '';
    const image = invitationCode(invite);
    const size = image.getModuleCount();
    const margin = 4;
    const dark = (row: number, col: number) =>
        row >= 0 && row < size && col >= 0 && col < size && image.isDark(row, col);
    const lines: string[] = [];
    for (let row = -margin; row < size + margin; row += 2) {
        let line = '';
        for (let col = -margin; col < size + margin; col++) {
            const upper = dark(row, col), lower = dark(row + 1, col);
            line += upper ? (lower ? '█' : '▀') : (lower ? '▄' : ' ');
        }
        // Force dark modules on a light background on either terminal theme.
        lines.push(`\x1b[30;107m${line}\x1b[0m`);
    }
    return lines.join('\n');
}

const maxSide = 1600;
const detailSide = 960;

export function scanRegions(width: number, height: number) {
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const regions = [{ x: 0, y: 0, width, height,
        outputWidth: Math.round(width * scale), outputHeight: Math.round(height * scale) }];
    if (scale < 1) {
        // A code on a laptop can occupy only a small part of a portrait photo.
        // Read directly from the original, without a full camera-sized canvas.
        const side = Math.min(width, height, detailSide);
        regions.push({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2),
            width: side, height: side, outputWidth: side, outputHeight: side });
    }
    return regions;
}

// A tilted phone photo may place a small code entirely outside the center crop.
// Find one promising tile in the preview. A QR contains many sharp transitions
// in both directions. Only the QR decoder and invitation checks accept a code.
export function detailRegion(preview: Pixels, width: number, height: number) {
    const { data, width: w, height: h } = preview;
    const tile = 48;
    let best = 0, centerX = 0, centerY = 0;
    for (let y = 0; y + tile <= h; y += tile) {
        for (let x = 0; x + tile <= w; x += tile) {
            let horizontal = 0, vertical = 0;
            for (let row = y; row < y + tile - 1; row++) {
                let i = (row * w + x) * 4 + 1;
                for (let col = 0; col < tile - 1; col++, i += 4) {
                    if (Math.abs(data[i] - data[i + 4]) > 64) horizontal++;
                    if (Math.abs(data[i] - data[i + 4 * w]) > 64) vertical++;
                }
            }
            const score = Math.min(horizontal, vertical);
            if (score > best) {
                best = score;
                centerX = (x + tile / 2) * width / w;
                centerY = (y + tile / 2) * height / h;
            }
        }
    }
    const side = Math.min(width, height, detailSide);
    if (!best || Math.max(Math.abs(centerX - width / 2), Math.abs(centerY - height / 2)) < side / 4) return;
    const offset = (center: number, length: number) => Math.max(0, Math.min(length - side, Math.round(center - side / 2)));
    return { x: offset(centerX, width), y: offset(centerY, height),
        width: side, height: side, outputWidth: side, outputHeight: side };
}
