import { decodeInvitation, detailRegion, scanRegions } from '@keewebx/p2p/qr';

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
            const result = decodeInvitation(pixels);
            if (result) return result;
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
