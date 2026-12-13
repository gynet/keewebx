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
        for (const region of scanRegions(img.naturalWidth, img.naturalHeight)) {
            if (!current()) throw Error('canceled');
            const { x, y, width, height, outputWidth, outputHeight } = region;
            canvas.width = outputWidth;
            canvas.height = outputHeight;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw Error('image');
            ctx.drawImage(img, x, y, width, height, 0, 0, outputWidth, outputHeight);
            const pixels = ctx.getImageData(0, 0, outputWidth, outputHeight);
            const result = jsQR(pixels.data, outputWidth, outputHeight);
            if (result) return result.data;
        }
        throw Error('qr');
    } finally {
        canvas.width = canvas.height = 0;
        img.removeAttribute('src');
        URL.revokeObjectURL(url);
    }
}
