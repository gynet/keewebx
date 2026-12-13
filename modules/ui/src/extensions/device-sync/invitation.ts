import jsQR from 'jsqr';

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
export function detailRegion(preview: ImageData, width: number, height: number) {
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

export async function readInvitation(file: File, current: () => boolean) {
    if (!file.size) throw Error('file');
    if (file.size <= 256 && !file.type.startsWith('image/')) return file.text();
    if (file.size > 18 * 1024 * 1024) throw Error('size');
    if (!/^image\/(png|jpeg|webp|heif|heic)$/i.test(file.type) &&
        !((!file.type || file.type === 'application/octet-stream') && /\.(png|jpe?g|webp|heif|heic)$/i.test(file.name))) {
        throw Error('image');
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    const canvas = document.createElement('canvas');
    try {
        img.src = url;
        await img.decode();
        const regions = scanRegions(img.naturalWidth, img.naturalHeight);
        for (const region of regions) {
            if (region !== regions[0]) await new Promise(resolve => setTimeout(resolve, 0));
            if (!current()) throw Error('canceled');
            const { x, y, width, height, outputWidth, outputHeight } = region;
            canvas.width = outputWidth;
            canvas.height = outputHeight;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw Error('image');
            ctx.drawImage(img, x, y, width, height, 0, 0, outputWidth, outputHeight);
            const pixels = ctx.getImageData(0, 0, outputWidth, outputHeight);
            const result = jsQR(pixels.data, outputWidth, outputHeight, { inversionAttempts: 'attemptBoth' });
            if (result) return result.data;
            if (region === regions[0] && regions.length > 1) {
                const detail = detailRegion(pixels, width, height);
                if (detail) regions.push(detail);
            }
        }
        throw Error('qr');
    } finally {
        canvas.width = canvas.height = 0;
        img.removeAttribute('src');
        URL.revokeObjectURL(url);
    }
}
